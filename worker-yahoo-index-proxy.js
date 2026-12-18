export default {
  async fetch(request, env, ctx) {
    // 處理 CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        }
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health') {
      return jsonResponse({ status: 'ok', timestamp: Date.now() });
    }

    if (path === '/indices') {
      const symbolsParam = url.searchParams.get('symbols');
      if (!symbolsParam) return jsonResponse({ error: 'Missing symbols' }, 400);

      const symbols = symbolsParam.split(',').map(s => s.trim()).filter(Boolean);
      if (symbols.length === 0) return jsonResponse({ error: 'No valid symbols' }, 400);
      const debug = url.searchParams.get('debug') === '1'; // 加上 &debug=1 可看到「昨收」是怎麼選出來的

      try {
        const results = [];
        const needTaifex = symbols.some(s => s === 'TX' || s === 'MTX');
        let taifexData = {};

        if (needTaifex) {
          try {
            // ✅ 改用「期交所每日行情表」網頁（這個網頁通常不會關閉）
            const url = 'https://www.taifex.com.tw/cht/3/futDailyQuote';
            const resp = await fetch(url, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              },
              cf: { cacheTtl: 5 }
            });
            
            if (resp.ok) {
              const html = await resp.text();
              
              // 解析 TX (台指期) 行情
              // 搜尋代號為 TX 的那一行資料
              const txRegex = /<tr[^>]*>[\s\S]*?<td[^>]*>TX<\/td>[\s\S]*?<td[^>]*>[\s\S]*?<\/td>[\s\S]*?<td[^>]*>([\d,]+)<\/td>[\s\S]*?<td[^>]*>([\d,]+)<\/td>/i;
              const txMatch = html.match(txRegex);
              if (txMatch) {
                const price = parseFloat(txMatch[1].replace(/,/g, ''));
                const change = parseFloat(txMatch[2].replace(/,/g, ''));
                const prevClose = price - change;
                const changePercent = prevClose !== 0 ? (change / prevClose) * 100 : 0;
                taifexData['TX'] = { price, change, changePercent };
              }

              // 解析 MTX (小台指) 行情
              const mtxRegex = /<tr[^>]*>[\s\S]*?<td[^>]*>MTX<\/td>[\s\S]*?<td[^>]*>[\s\S]*?<\/td>[\s\S]*?<td[^>]*>([\d,]+)<\/td>[\s\S]*?<td[^>]*>([\d,]+)<\/td>/i;
              const mtxMatch = html.match(mtxRegex);
              if (mtxMatch) {
                const price = parseFloat(mtxMatch[1].replace(/,/g, ''));
                const change = parseFloat(mtxMatch[2].replace(/,/g, ''));
                const prevClose = price - change;
                const changePercent = prevClose !== 0 ? (change / prevClose) * 100 : 0;
                taifexData['MTX'] = { price, change, changePercent };
              }
            }
          } catch (e) {
            console.log(`[TAIFEX HTML Error] ${e.message}`);
          }
        }

        // 組合最終回傳結果
        for (const symbol of symbols) {
          if (symbol === 'TX' || symbol === 'MTX') {
            const data = taifexData[symbol];
            if (data) {
              results.push({
                symbol: symbol,
                name: symbol === 'TX' ? '台指期近月' : '小台指近月',
                price: data.price,
                change: data.change,
                changePercent: data.changePercent,
                currency: 'TWD',
                source: 'TAIFEX',
                timestamp: Date.now()
              });
            }
            continue;
          }

          // 其他指數從 Yahoo 抓取
          try {
            // 用 5 天日 K 自己算「昨收」。meta.chartPreviousClose 是「查詢區間起點之前」的收盤，
            // 某些指數（例如道瓊）會差一天，所以不再直接採用它。
            const chartUrl = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
            const chartResp = await fetch(chartUrl, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'application/json',
              },
              cf: { cacheTtl: 5 }
            });

            if (!chartResp.ok) continue;
            const data = await chartResp.json();
            const result = data.chart?.result?.[0];
            if (!result) continue;

            const meta = result.meta;
            let price = meta.regularMarketPrice;
            if (price === null || price === undefined || price === 0) price = meta.previousClose;
            const cands = prevCandidates(result, meta, price);
            // 最後備援才用 chartPreviousClose
            const prevClose = pickPrevClose(cands) ?? meta.chartPreviousClose ?? meta.previousClose;
            let change = 0, changePercent = 0;
            if (price && prevClose && price !== 0 && prevClose !== 0) {
              change = price - prevClose;
              changePercent = (change / prevClose) * 100;
            }

            const item = {
              symbol: symbol,
              name: meta.shortName || meta.longName || meta.symbol || symbol,
              price: price !== null && price !== undefined ? price : 0,
              change: change,
              changePercent: changePercent,
              currency: meta.currency || 'USD',
              source: 'Yahoo',
              timestamp: Date.now()
            };
            if (debug) item.debug = { prevClose, candidates: cands, chartPreviousClose: meta.chartPreviousClose ?? null };
            results.push(item);
          } catch (e) {}
        }

        return jsonResponse({
          indices: results,
          count: results.length,
          requested: symbols.length,
          timestamp: Date.now()
        }, 200, {
          'Cache-Control': 'public, max-age=8',
          'X-Proxy-By': 'CF-Worker-TAIFEX-HTML'
        });

      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 新增：即時走勢（1 分鐘資料，國外指數／個股皆可）=====
    // 例：/intraday?symbol=^DJI → { rows: [[時間戳(秒), 價格], ...], prev, off, frame: [開始, 結束] }
    if (path === '/intraday') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        const got = await yahooChart(symbol, '1d', '1m', '', 30);
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const { res } = got, q = res.indicators?.quote?.[0] || {}, m = res.meta || {}, rows = [];
        res.timestamp.forEach((t, i) => { const p = q.close?.[i]; if (typeof p === 'number' && isFinite(p)) rows.push([t, p]); });
        const rg = m.currentTradingPeriod?.regular;
        return jsonResponse({
          symbol, count: rows.length, rows,
          prev: m.chartPreviousClose ?? m.previousClose ?? null,
          off: m.gmtoffset || 0,
          frame: rg && rg.start && rg.end ? [rg.start, rg.end] : null
        }, 200, { 'Cache-Control': 'public, max-age=20' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 新增：個股歷史 K 線（日／週／月）=====
    // 例：/hist?symbol=0050&tf=D
    if (path === '/hist') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      const tf = (url.searchParams.get('tf') || 'D').toUpperCase();
      if (!symbol || !HIST_RANGE[tf]) return jsonResponse({ error: 'Bad params' }, 400);
      try {
        const [range, interval] = HIST_RANGE[tf];
        const got = await yahooChart(symbol, range, interval, '');
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const { res, sfx } = got;
        const q = res.indicators?.quote?.[0] || {};
        const rows = [];
        res.timestamp.forEach((t, i) => {
          const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
          if ([o, h, l, c].every(v => typeof v === 'number' && isFinite(v))) {
            rows.push([taipeiDate(t), o, h, l, c, q.volume?.[i] || 0]);
          }
        });
        return jsonResponse({ symbol, suffix: sfx, tf, count: rows.length, rows }, 200, { 'Cache-Control': 'public, max-age=300' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 新增：歷史配息 =====
    // 例：/div?symbol=0050
    if (path === '/div') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        const got = await yahooChart(symbol, '10y', '1mo', '&events=div');
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const divs = Object.values(got.res.events?.dividends || {})
          .filter(d => typeof d.amount === 'number' && typeof d.date === 'number')
          .map(d => ({ date: taipeiDate(d.date), amount: d.amount }))
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        return jsonResponse({ symbol, suffix: got.sfx, count: divs.length, dividends: divs }, 200, { 'Cache-Control': 'public, max-age=3600' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 新增：ETF 持股明細（抓 MoneyDJ 公開網頁，網頁改版可能失效）=====
    // 例：/holdings?symbol=0050
    if (path === '/holdings') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        for (const id of [`${symbol}.tw`, `${symbol}.TW`, symbol]) {
          const resp = await fetch(`https://www.moneydj.com/etf/x/basic/basic0007.xdjhtm?etfid=${encodeURIComponent(id)}`, {
            headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW,zh;q=0.9' },
            cf: { cacheTtl: 3600, cacheEverything: true }
          });
          if (!resp.ok) continue;
          const parsed = parseHoldings(await resp.text());
          if (parsed.rows.length) {
            return jsonResponse({ symbol, source: 'MoneyDJ', date: parsed.date, count: parsed.rows.length, holdings: parsed.rows.slice(0, 30) }, 200, { 'Cache-Control': 'public, max-age=1800' });
          }
        }
        return jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 新增：ETF 配息公告（除息日／發放日／每單位金額，含已公告但尚未除息的）=====
    // 例：/divinfo?symbol=0056
    if (path === '/divinfo') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        for (const id of [`${symbol}.tw`, `${symbol}.TW`, symbol]) {
          const resp = await fetch(`https://www.moneydj.com/etf/x/basic/basic0005.xdjhtm?etfid=${encodeURIComponent(id)}`, {
            headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW,zh;q=0.9' },
            cf: { cacheTtl: 900, cacheEverything: true }
          });
          if (!resp.ok) continue;
          const list = parseDivTable(await resp.text());
          if (list.length) {
            return jsonResponse({ symbol, source: 'MoneyDJ', count: list.length, dividends: list.slice(0, 40) }, 200, { 'Cache-Control': 'public, max-age=900' });
          }
        }
        return jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }


    // ===== 新增：三大法人買賣超 + 融資融券 =====
    // 例：/chips?symbol=2330&days=10
    if (path === '/chips') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      const days = Math.min(20, Math.max(1, parseInt(url.searchParams.get('days')) || 10));
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        const rows = [];
        // 上市：逐日抓 T86（整市場檔，邊緣快取 1 天），往回找最近 days 個交易日
        for (let back = 0; back < 30 && rows.length < days; back++) {
          const d = new Date(Date.now() + 8 * 3600e3 - back * 864e5);
          if ([0, 6].includes(d.getUTCDay())) continue;
          const ds = d.toISOString().slice(0, 10).replace(/-/g, '');
          const j = await fetchJsonCached(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${ds}&selectType=ALLBUT0999&response=json`, 86400);
          if (!j || j.stat !== 'OK' || !Array.isArray(j.data)) continue;
          const r = j.data.find(x => String(x[0]).trim() === symbol);
          if (r) rows.push({ date: ds, foreign: pNum(r[4]) + pNum(r[7]), trust: pNum(r[10]), dealer: pNum(r[11]), total: pNum(r[18]) });
        }
        let market = 'TWSE';
        if (!rows.length) { // 上櫃：TPEx 只有最新一日
          const j = await fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_3insti_daily_trading', 3600);
          const r = Array.isArray(j) && j.find(x => x.SecuritiesCompanyCode === symbol);
          if (r) {
            market = 'TPEx';
            const g = k => pNum(r[Object.keys(r).find(x => x.includes(k))]);
            rows.push({ date: rocToAd(r.Date), foreign: g('Foreign Investors include Mainland Area Investors (Foreign Dealers excluded)-Difference'),
              trust: g('Securities Investment Trust Companies-Difference'), dealer: g('Dealers-Difference'), total: g('Total Difference') });
          }
        }
        // 融資融券（最新一日）
        let margin = null;
        const m1 = await fetchJsonCached('https://openapi.twse.com.tw/v1/exchangeReport/MI_MARGN', 3600);
        const mr = Array.isArray(m1) && m1.find(x => x['股票代號'] === symbol);
        if (mr) margin = { marginBal: pNum(mr['融資今日餘額']), marginPrev: pNum(mr['融資前日餘額']),
          shortBal: pNum(mr['融券今日餘額']), shortPrev: pNum(mr['融券前日餘額']) };
        else {
          const m2 = await fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_margin_balance', 3600);
          const r2 = Array.isArray(m2) && m2.find(x => x.SecuritiesCompanyCode === symbol);
          if (r2) margin = { marginBal: pNum(r2.MarginPurchaseBalance), marginPrev: pNum(r2.MarginPurchaseBalancePreviousDay),
            shortBal: pNum(r2.ShortSaleBalance), shortPrev: pNum(r2.ShortSaleBalancePreviousDay) };
        }
        if (!rows.length && !margin) return jsonResponse({ error: 'not_found' }, 404);
        return jsonResponse({ symbol, market, rows, margin }, 200, { 'Cache-Control': 'public, max-age=1800' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // ===== 新增：基本面（本益比/殖利率/淨值比、月營收、EPS、產業、注意/處置）=====
    // 例：/fund?symbol=2330
    if (path === '/fund') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        const [bw, tp, revL, revO, epsL, epsO, notice, punish] = await Promise.all([
          fetchJsonCached('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL', 3600),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis', 3600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/opendata/t187ap05_L', 21600),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O', 21600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/opendata/t187ap14_L', 21600),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O', 21600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/announcement/notice', 3600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/announcement/punish', 3600),
        ]);
        const find = (arr, key) => Array.isArray(arr) ? arr.find(x => String(x[key] ?? '').trim() === symbol) : null;
        let valuation = null;
        const b = find(bw, 'Code');
        if (b) valuation = { date: rocToAd(b.Date), pe: pNum(b.PEratio), yield: pNum(b.DividendYield), pb: pNum(b.PBratio) };
        else { const t = find(tp, 'SecuritiesCompanyCode');
          if (t) valuation = { date: rocToAd(t.Date), pe: pNum(t.PriceEarningRatio), yield: pNum(t.YieldRatio), pb: pNum(t.PriceBookRatio) }; }
        const rev = find(revL, '公司代號') || find(revO, '公司代號');
        const revenue = rev ? { month: rev['資料年月'], industry: rev['產業別'],
          amount: pNum(rev['營業收入-當月營收']), mom: pNum(rev['營業收入-上月比較增減(%)']),
          yoy: pNum(rev['營業收入-去年同月增減(%)']), cumYoy: pNum(rev['累計營業收入-前期比較增減(%)']) } : null;
        const e = find(epsL, '公司代號') || find(epsO, 'SecuritiesCompanyCode');
        const eps = e ? { year: e['年度'] || e.Year, quarter: e['季別'], eps: pNum(e['基本每股盈餘(元)'] ?? e['基本每股盈餘']),
          revenue: pNum(e['營業收入']), opIncome: pNum(e['營業利益']), netIncome: pNum(e['稅後淨利']) } : null;
        const nt = Array.isArray(notice) ? notice.find(x => x.Code === symbol) : null;
        const pu = Array.isArray(punish) ? punish.find(x => x.Code === symbol) : null;
        if (!valuation && !revenue && !eps) return jsonResponse({ error: 'not_found' }, 404);
        return jsonResponse({ symbol, valuation, revenue, eps,
          notice: nt && nt.Code ? { info: nt.TradingInfoForAttention, date: rocToAd(nt.Date) } : null,
          punish: pu ? { period: pu.DispositionPeriod, measures: pu.DispositionMeasures, reason: pu.ReasonsOfDisposition } : null },
          200, { 'Cache-Control': 'public, max-age=1800' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // ===== 新增：ETF 預估淨值與折溢價 =====
    // 例：/etfnav?symbol=0050
    if (path === '/etfnav') {
      const symbol = (url.searchParams.get('symbol') || '').trim();
      if (!symbol) return jsonResponse({ error: 'Missing symbol' }, 400);
      try {
        const j = await fetchJsonCached('https://mis.twse.com.tw/stock/data/all_etf.txt', 60);
        let hit = null;
        for (const g of (j && j.a1) || []) for (const m of g.msgArray || []) if (m.a === symbol) hit = m;
        if (!hit) return jsonResponse({ error: 'not_found' }, 404);
        return jsonResponse({ symbol, name: hit.b, price: pNum(hit.e), estNav: pNum(hit.f),
          premium: pNum(hit.g), prevNav: pNum(hit.h), date: hit.i, time: hit.j },
          200, { 'Cache-Control': 'public, max-age=60' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    return jsonResponse({
      message: 'TAIFEX HTML + Yahoo Proxy Worker v11',
      endpoints: {
        '/indices?symbols=TX,MTX,^DJI,^IXIC': 'Get indices',
        '/hist?symbol=0050&tf=D|W|M': 'Stock / index history candles',
        '/intraday?symbol=^DJI': '1-minute intraday line (foreign indices, stocks)',
        '/div?symbol=0050': 'Dividend history',
        '/holdings?symbol=0050': 'ETF top holdings',
        '/divinfo?symbol=0056': 'ETF dividend announcements (ex-date / pay-date / amount)',
        '/chips?symbol=2330&days=10': 'Institutional buy/sell + margin',
        '/fund?symbol=2330': 'PE/PB/yield, monthly revenue, EPS, notice/punish',
        '/etfnav?symbol=0050': 'ETF estimated NAV and premium/discount',
        '/health': 'Health check'
      }
    });
  }
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const HIST_RANGE = { D: ['2y', '1d'], W: ['5y', '1wk'], M: ['10y', '1mo'] };


// 整市場公開資料檔：邊緣快取，避免每次請求都抓 MB 級檔案
async function fetchJsonCached(url, ttl) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' },
      cf: { cacheTtl: ttl, cacheEverything: true } });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
const pNum = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return isFinite(n) ? n : null; };
const rocToAd = v => { const s = String(v ?? '').trim(); return /^\d{7}$/.test(s) ? String(+s.slice(0, 3) + 1911) + s.slice(3) : s; };

// 以台北時間（UTC+8）換算日期字串 YYYY-MM-DD
function taipeiDate(sec) {
  return new Date(sec * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 收集「昨收」的候選值（依可靠度排序：日K → meta 整日漲跌 → meta.previousClose）
function prevCandidates(res, meta, price) {
  const c = {};
  const ok = v => typeof v === 'number' && isFinite(v) && v > 0;
  // 1) 日 K：交易所當地日期「早於今天」的最近一根、且有收盤價的日 K
  const ts = res.timestamp || [], cl = res.indicators?.quote?.[0]?.close || [];
  const off = meta.gmtoffset || 0, dayOf = t => Math.floor((t + off) / 86400);
  if (meta.regularMarketTime) {
    const today = dayOf(meta.regularMarketTime);
    for (let i = ts.length - 1; i >= 0; i--) {
      if (dayOf(ts[i]) >= today) continue;
      if (ok(cl[i])) { c.bars = cl[i]; break; }
    }
  }
  // 2) meta 的整日漲跌：昨收 = 現價 − 漲跌
  if (typeof meta.fulldayChange === 'number' && isFinite(meta.fulldayChange)) {
    const base = ok(meta.fulldayPrice) ? meta.fulldayPrice : price;
    if (ok(base)) c.fullday = base - meta.fulldayChange;
  }
  // 3) meta.previousClose
  if (ok(meta.previousClose)) c.previousClose = meta.previousClose;
  return c;
}

// 至少兩個來源一致就採用；不一致時優先用 fullday 反推值。
// 日韓指數盤中 Yahoo 日 K 會慢一天（最新完成 K 棒停在前天），bars 會變成前天收盤，
// 而 fullday（現價 − 整日漲跌）才是正確昨收；美股兩者一致，不受影響。
function pickPrevClose(c) {
  const vals = Object.values(c).filter(v => typeof v === 'number' && isFinite(v) && v > 0);
  for (const v of vals) {
    if (vals.filter(x => Math.abs(x - v) < 0.02).length >= 2) return v;
  }
  if (typeof c.fullday === 'number' && isFinite(c.fullday) && c.fullday > 0) return c.fullday;
  return vals.length ? vals[0] : null;
}

// 台股代號（數字開頭）先試上市 .TW，再試上櫃 .TWO；其他代號直接查
// ttl：邊緣快取秒數（K 線預設 300 秒，即時走勢傳 30 秒）
async function yahooChart(sym, range, interval, extra, ttl = 300) {
  const sfxList = /^\d/.test(sym) && !sym.includes('.') ? ['.TW', '.TWO'] : [''];
  for (const sfx of sfxList) {
    for (const host of ['query2', 'query1']) {
      try {
        const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym + sfx)}?interval=${interval}&range=${range}${extra}`, {
          headers: { 'User-Agent': UA, 'Accept': 'application/json' },
          cf: { cacheTtl: ttl, cacheEverything: true }
        });
        if (r.status === 404) break; // 這個後綴查無此代號，換下一個後綴
        if (!r.ok) continue;         // 被限流等：換另一個主機再試
        const j = await r.json();
        const res = j.chart?.result?.[0];
        if (res && res.timestamp) return { res, sfx };
        break;
      } catch (e) {}
    }
  }
  return null;
}

// 解析 MoneyDJ 持股表：個股名稱 | 投資比例(%) | 持有股數
function parseHoldings(html) {
  const text = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const rows = [];
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => text(x[1]));
    if (tds.length < 3 || !tds[0] || !/^-?[\d,]+(\.\d+)?$/.test(tds[1])) continue;
    const weight = parseFloat(tds[1].replace(/,/g, ''));
    const shares = parseFloat(tds[2].replace(/,/g, ''));
    if (!isFinite(weight)) continue;
    const m = tds[0].match(/^(.*?)\s*\(([\w.\-]+)\)\s*$/); // 例：台積電(2330.TW)
    rows.push({ name: m ? m[1] : tds[0], symbol: m ? m[2] : '', weight, shares: isFinite(shares) ? shares : null });
  }
  const d = html.match(/資料日期[:：]\s*(\d{4}\/\d{1,2}\/\d{1,2})/);
  return { date: d ? d[1] : null, rows };
}

// 解析 MoneyDJ「ETF 配息狀況」表：配息基準日 | 除息日 | 發放日 | 幣別 | … | 配息金額
function parseDivTable(html) {
  const text = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const dateRe = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/;
  const iso = t => { const m = (t || '').match(dateRe); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null; };
  const out = []; let cols = null;
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => text(x[1]));
    if (!tds.length) continue;
    if (tds.some(t => t.includes('除息日'))) {
      cols = {
        base: tds.findIndex(t => t.includes('配息基準日')), ex: tds.findIndex(t => t.includes('除息日')), pay: tds.findIndex(t => t.includes('發放日')),
        amt: tds.findIndex(t => /金額|總額|息值/.test(t)), yld: tds.findIndex(t => t.includes('年化'))
      };
      continue;
    }
    if (!cols || cols.ex < 0) continue;
    const ex = iso(tds[cols.ex]); if (!ex) continue;
    let amount = cols.amt >= 0 ? parseFloat((tds[cols.amt] || '').replace(/,/g, '')) : NaN;
    if (!isFinite(amount)) { // 找不到欄位名稱時，取幣別之後第一個數字
      const nums = tds.slice(Math.max(cols.pay, cols.ex) + 2).map(t => parseFloat(t.replace(/,/g, ''))).filter(v => isFinite(v) && v > 0);
      amount = nums.length ? nums[nums.length - 1] : null;
    }
    const y = cols.yld >= 0 ? parseFloat((tds[cols.yld] || '').replace(/,/g, '')) : NaN;
    out.push({ base: cols.base >= 0 ? iso(tds[cols.base]) : null, ex, pay: cols.pay >= 0 ? iso(tds[cols.pay]) : null, amount: isFinite(amount) ? amount : null, yield: isFinite(y) ? y : null });
  }
  return out.sort((a, b) => (a.ex < b.ex ? 1 : -1));
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...extraHeaders
  };
  return new Response(JSON.stringify(data, null, 2), { status, headers });
}