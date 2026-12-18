// 股票庫存 PWA 代理 Worker v12.3
// v12.3：新增唯讀 /news?source=<id>（TaiPress 全部 31 個新聞來源，RSS 優先、Google 新聞備援，10 分鐘快取）；既有端點行為不變。
// v12 重點：/indices 平行抓取＋上限、TX/MTX 棄用(410)、近期整市場檔短 TTL 防快取毒化、
// /hist /div 依交易所時區、/fund 上櫃 EPS/注意/處置、/chips 上櫃先判市場＋marginDate、
// MoneyDJ 身分驗證與金額防呆、錯誤回應不快取、未知路徑 404、參數長度上限。
// 相容原則：只加欄位、不刪不改名既有欄位。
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
    if (request.method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);

    const url = new URL(request.url);
    const path = url.pathname;
    // 公開代理防濫用：查詢字串長度上限（正常請求遠小於此）
    if (url.search.length > 2048) return jsonResponse({ error: 'query_too_long' }, 414);

    if (path === '/health') {
      return jsonResponse({ status: 'ok', version: 'v12.3', timestamp: Date.now() }, 200, { 'Cache-Control': 'no-store' });
    }

    if (path === '/indices') {
      const symbolsParam = url.searchParams.get('symbols');
      if (!symbolsParam) return jsonResponse({ error: 'Missing symbols' }, 400);
      if (symbolsParam.length > 1024) return jsonResponse({ error: 'symbols_too_long' }, 400);

      const allSymbols = symbolsParam.split(',').map(s => s.trim()).filter(Boolean);
      if (allSymbols.length === 0) return jsonResponse({ error: 'No valid symbols' }, 400);
      if (allSymbols.some(s => s.length > 24)) return jsonResponse({ error: 'symbol_too_long' }, 400);
      // 上限 30 檔：超過截斷（不整批 400，避免使用者自選超過 30 檔時全部失效；正常預設 10 檔不受影響）
      const symbols = allSymbols.slice(0, 30);
      const truncated = allSymbols.length > symbols.length;
      const debug = url.searchParams.get('debug') === '1'; // 加上 &debug=1 可看到「昨收」是怎麼選出來的

      // TX/MTX 已棄用：舊版用正則抓期交所 HTML，欄位對應未經驗證（很可能抓到開盤/最高價而非成交/漲跌），
      // App 也不用此路徑。寧可明確回 410，也不要回傳可能錯誤的價格。
      const deprecated = symbols.filter(s => s === 'TX' || s === 'MTX');
      const active = symbols.filter(s => s !== 'TX' && s !== 'MTX');
      if (active.length === 0) {
        return jsonResponse({ error: 'deprecated', message: 'TX/MTX 已棄用，請改用其他來源', deprecated }, 410);
      }

      try {
        // 平行抓取，Promise.all 保序；價格 0/無效的檔位直接省略（App 以 symbol 對應，省略最相容）
        const fetched = await Promise.all(active.map(symbol => fetchIndexSymbol(symbol, debug)));
        const results = fetched.filter(Boolean);
        const body = {
          indices: results,
          count: results.length,
          requested: allSymbols.length,
          truncated,
          timestamp: Date.now()
        };
        if (deprecated.length) body.deprecated = deprecated;
        return jsonResponse(body, 200, {
          'Cache-Control': 'public, max-age=8',
          'X-Proxy-By': 'CF-Worker-Yahoo'
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 即時走勢（1 分鐘資料，國外指數／個股皆可）=====
    // 例：/intraday?symbol=^DJI → { rows: [[時間戳(秒), 價格], ...], prev, off, frame: [開始, 結束] }
    if (path === '/intraday') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        const got = await yahooChart(symbol, '1d', '1m', '', 30);
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const { res } = got, q = res.indicators?.quote?.[0] || {}, m = res.meta || {}, rows = [];
        (res.timestamp || []).forEach((t, i) => { const p = q.close?.[i]; if (typeof p === 'number' && isFinite(p) && p > 0) rows.push([t, p]); });
        if (!rows.length) return jsonResponse({ error: 'not_found' }, 404);
        // 昨收與 /indices 同邏輯：fullday 反推優先於 chartPreviousClose
        // （1 分鐘 K 沒有「昨日日 K」候選，prevCandidates 只會給 fullday / previousClose）
        const price = validPrice(m.regularMarketPrice) ?? rows[rows.length - 1][1];
        const prev = pickPrevClose(prevCandidates(res, m, price))
          ?? validPrice(m.chartPreviousClose) ?? validPrice(m.previousClose) ?? null;
        const rg = m.currentTradingPeriod?.regular;
        return jsonResponse({
          symbol, count: rows.length, rows, prev,
          off: typeof m.gmtoffset === 'number' && isFinite(m.gmtoffset) ? m.gmtoffset : 0,
          frame: rg && rg.start && rg.end ? [rg.start, rg.end] : null
        }, 200, { 'Cache-Control': 'public, max-age=20' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 個股歷史 K 線（日／週／月）=====
    // 例：/hist?symbol=0050&tf=D
    if (path === '/hist') {
      const symbol = getSymbol(url);
      const tf = (url.searchParams.get('tf') || 'D').toUpperCase();
      if (!symbol || !HIST_RANGE[tf]) return jsonResponse({ error: 'Bad params' }, 400);
      try {
        const [range, interval] = HIST_RANGE[tf];
        const got = await yahooChart(symbol, range, interval, '');
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const { res, sfx } = got;
        const meta = res.meta || {};
        const fmtDate = exchangeDateFormatter(meta); // 依交易所時區；台股 meta 為 Asia/Taipei
        const q = res.indicators?.quote?.[0] || {};
        const rows = [];
        (res.timestamp || []).forEach((t, i) => {
          const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
          if ([o, h, l, c].every(v => typeof v === 'number' && isFinite(v) && v > 0)) {
            const row = [fmtDate(t), o, h, l, c, q.volume?.[i] || 0];
            // 同一交易所日期重複時保留最後一根，避免時區換算造成重複日期
            if (rows.length && rows[rows.length - 1][0] === row[0]) rows[rows.length - 1] = row;
            else rows.push(row);
          }
        });
        if (!rows.length) return jsonResponse({ error: 'not_found' }, 404);
        // 日韓指數盤中 Yahoo 日 K 會缺「前一交易日」那根（從前天直接跳今天），
        // 造成 K 線跳空、指標少算一天。偵測：最後一根是交易所今天、且真實昨收
        // （fullday 反推優先）與倒數第二根收盤不一致 → 用昨收補一根平棒（量 0，
        // 開高低為近似值，收盤正確）。昨根存在時兩值一致，不補；週末/假日同理。
        let filledPrevBar = false;
        if (tf === 'D' && rows.length >= 2 && meta.regularMarketTime) {
          const todayStr = fmtDate(meta.regularMarketTime);
          const price = validPrice(meta.regularMarketPrice) ?? rows[rows.length - 1][4];
          const prevClose = pickPrevClose(prevCandidates(res, meta, price));
          const secondLast = rows[rows.length - 2];
          if (rows[rows.length - 1][0] === todayStr && prevClose
              && Math.abs(secondLast[4] - prevClose) > 0.02 && secondLast[0] < todayStr) {
            const d = new Date(todayStr + 'T00:00:00Z');
            do { d.setUTCDate(d.getUTCDate() - 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
            const fillDate = d.toISOString().slice(0, 10);
            if (fillDate > secondLast[0]) {
              rows.splice(rows.length - 1, 0, [fillDate, prevClose, prevClose, prevClose, prevClose, 0]);
              filledPrevBar = true;
            }
          }
        }
        return jsonResponse({ symbol, suffix: sfx, tf, timezone: meta.exchangeTimezoneName || null, count: rows.length, filledPrevBar, rows },
          200, { 'Cache-Control': 'public, max-age=300' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 歷史配息 =====
    // 例：/div?symbol=0050
    if (path === '/div') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        const got = await yahooChart(symbol, '10y', '1mo', '&events=div');
        if (!got) return jsonResponse({ error: 'not_found' }, 404);
        const meta = got.res.meta || {};
        const fmtDate = exchangeDateFormatter(meta);
        const divs = Object.values(got.res.events?.dividends || {})
          .filter(d => typeof d.amount === 'number' && isFinite(d.amount) && typeof d.date === 'number')
          // Yahoo 除息日常以「UTC 午夜」編碼純日期，此時 UTC 日期就是除息日，
          // 若再套交易所時區（美股 UTC-4/-5）會退一天；非 UTC 午夜才用交易所時區換算。
          .map(d => ({ date: d.date % 86400 === 0 ? new Date(d.date * 1000).toISOString().slice(0, 10) : fmtDate(d.date), amount: d.amount }))
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        return jsonResponse({ symbol, suffix: got.sfx, timezone: meta.exchangeTimezoneName || null, count: divs.length, dividends: divs },
          200, { 'Cache-Control': 'public, max-age=3600' });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== ETF 持股明細（抓 MoneyDJ 公開網頁，網頁改版可能失效）=====
    // 例：/holdings?symbol=0050
    if (path === '/holdings') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        for (const id of [`${symbol}.tw`, `${symbol}.TW`, symbol]) {
          const html = await fetchTextCached(
            `https://www.moneydj.com/etf/x/basic/basic0007.xdjhtm?etfid=${encodeURIComponent(id)}`, 900);
          if (!html) continue;
          // 身分驗證：查無此檔時 MoneyDJ 可能回預設/別檔頁面，寧可 404 不要回別檔持股
          if (!moneyDjMatches(html, symbol)) continue;
          const parsed = parseHoldings(html);
          if (parsed.rows.length) {
            return jsonResponse({ symbol, source: 'MoneyDJ', date: parsed.date, count: parsed.rows.length, holdings: parsed.rows.slice(0, 30) },
              200, { 'Cache-Control': 'public, max-age=900' });
          }
        }
        return jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== ETF 配息公告（除息日／發放日／每單位金額，含已公告但尚未除息的）=====
    // 例：/divinfo?symbol=0056
    if (path === '/divinfo') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        for (const id of [`${symbol}.tw`, `${symbol}.TW`, symbol]) {
          const html = await fetchTextCached(
            `https://www.moneydj.com/etf/x/basic/basic0005.xdjhtm?etfid=${encodeURIComponent(id)}`, 600);
          if (!html) continue;
          if (!moneyDjMatches(html, symbol)) continue;
          const list = parseDivTable(html);
          if (list.length) {
            return jsonResponse({ symbol, source: 'MoneyDJ', count: list.length, dividends: list.slice(0, 40) },
              200, { 'Cache-Control': 'public, max-age=600' });
          }
        }
        return jsonResponse({ error: 'not_found' }, 404);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ===== 三大法人買賣超 + 融資融券 =====
    // 例：/chips?symbol=2330&days=10
    if (path === '/chips') {
      const symbol = getSymbol(url);
      const days = Math.min(20, Math.max(1, parseInt(url.searchParams.get('days')) || 10));
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        // 先查上櫃最新一日：代號在上市/上櫃不重複，查到就是上櫃，
        // 直接跳過上市 T86 的逐日整市場檔（舊版上櫃股會先白跑 30 天 T86）。
        const tpexJ = await fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_3insti_daily_trading', 600);
        const tpexRow = Array.isArray(tpexJ)
          ? tpexJ.find(x => String(x.SecuritiesCompanyCode ?? '').trim() === symbol) : null;

        let rows = [], market = 'TWSE', margin = null;
        if (tpexRow) {
          market = 'TPEx';
          const g = k => {
            const key = (k in tpexRow) ? k : Object.keys(tpexRow).find(x => x.includes(k));
            return key ? pNum(tpexRow[key]) : null;
          };
          rows.push({ date: rocToAd(tpexRow.Date),
            foreign: g('Foreign Investors include Mainland Area Investors (Foreign Dealers excluded)-Difference'),
            trust: g('Securities Investment Trust Companies-Difference'),
            dealer: g('Dealers-Difference'), total: g('Total Difference') });
          margin = await fetchMargin('TPEx', symbol);
        } else {
          // 上市融資融券與 T86 逐日抓取並行
          const marginPromise = fetchMargin('TWSE', symbol);
          for (let back = 0; back < 30 && rows.length < days; back++) {
            const d = new Date(Date.now() + 8 * 3600e3 - back * 864e5);
            if ([0, 6].includes(d.getUTCDay())) continue;
            const ds = d.toISOString().slice(0, 10).replace(/-/g, '');
            // 近期檔短 TTL：今天 T86 未發布時 stat!=='OK'，若長快取會毒化一整天。
            // workers.dev 上 Cache API 無作用，無法「驗證 stat 後才快取」，故用年齡分級 TTL（見 t86Ttl）。
            const j = await fetchJsonCached(
              `https://www.twse.com.tw/rwd/zh/fund/T86?date=${ds}&selectType=ALLBUT0999&response=json`, t86Ttl(back));
            if (!j || j.stat !== 'OK' || !Array.isArray(j.data)) continue;
            const r = j.data.find(x => Array.isArray(x) && String(x[0]).trim() === symbol);
            if (r && r.length >= 19) {
              rows.push({ date: ds, foreign: addNums(pNum(r[4]), pNum(r[7])),
                trust: pNum(r[10]), dealer: pNum(r[11]), total: pNum(r[18]) });
            }
          }
          margin = await marginPromise;
          if (!rows.length && !margin) {
            // 上櫃三大法人檔查不到（例如剛上櫃/來源延遲）時，再以上櫃融資融券確認市場
            margin = await fetchMargin('TPEx', symbol);
            if (margin) market = 'TPEx';
          }
        }
        if (!rows.length && !margin) return jsonResponse({ error: 'not_found' }, 404);
        // marginDate：融資融券資料日期 YYYYMMDD（margin 物件內與頂層各一份，App 任一處取用）
        return jsonResponse({ symbol, market, rows, margin, marginDate: margin ? margin.marginDate : null },
          200, { 'Cache-Control': 'public, max-age=300' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // ===== 基本面（本益比/殖利率/淨值比、月營收、EPS、產業、注意/處置）=====
    // 例：/fund?symbol=2330
    if (path === '/fund') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        // 整市場檔 TTL 縮短：更新前抓到的舊檔最多毒化 10 分鐘（評價/注意/處置）或 30 分鐘（月營收/EPS），
        // 不再是舊版的 1 小時 / 6 小時。無法由內容可靠判斷「是否已更新」（假日舊日期是正常的），故以短 TTL 處理。
        const [bw, tp, revL, revO, epsL, epsO, notice, punish, noticeO, punishO] = await Promise.all([
          fetchJsonCached('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL', 600),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis', 600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/opendata/t187ap05_L', 1800),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O', 1800),
          fetchJsonCached('https://openapi.twse.com.tw/v1/opendata/t187ap14_L', 1800),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O', 1800),
          fetchJsonCached('https://openapi.twse.com.tw/v1/announcement/notice', 600),
          fetchJsonCached('https://openapi.twse.com.tw/v1/announcement/punish', 600),
          // 上櫃注意/處置（櫃買 OpenAPI，欄位經其 swagger 確認）
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_information', 600),
          fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_disposal_information', 600),
        ]);
        const findBy = (arr, keys) => Array.isArray(arr)
          ? arr.find(x => keys.some(k => String(x[k] ?? '').trim() === symbol)) || null : null;

        let valuation = null;
        const b = findBy(bw, ['Code']);
        if (b) valuation = { date: rocToAd(b.Date) || null, pe: pNum(b.PEratio), yield: pNum(b.DividendYield), pb: pNum(b.PBratio) };
        else {
          const t = findBy(tp, ['SecuritiesCompanyCode']);
          if (t) valuation = { date: rocToAd(t.Date) || null, pe: pNum(t.PriceEarningRatio), yield: pNum(t.YieldRatio), pb: pNum(t.PriceBookRatio) };
        }

        const rev = findBy(revL, ['公司代號']) || findBy(revO, ['公司代號', 'SecuritiesCompanyCode']);
        const revenue = rev ? {
          month: pick(rev, ['資料年月', 'DataYearMonth', 'YearMonth', 'Month']),
          industry: pick(rev, ['產業別', 'Industry']),
          amount: pNum(pick(rev, ['營業收入-當月營收', 'OperatingRevenue', 'MonthlyRevenue', 'Revenue'])),
          mom: pNum(pick(rev, ['營業收入-上月比較增減(%)', 'MoM', 'MonthOverMonthChange'])),
          yoy: pNum(pick(rev, ['營業收入-去年同月增減(%)', 'YoY', 'YearOverYearChange'])),
          cumYoy: pNum(pick(rev, ['累計營業收入-前期比較增減(%)', 'CumulativeYoY']))
        } : null;

        // EPS：上市中文欄位、上櫃中英混雜（Year/SecuritiesCompanyCode + 季別/基本每股盈餘），
        // 另加英文欄位 fallback（Quarter/Season、BasicEarningsPerShare/EPS 等），缺值一律 null 不回 undefined。
        const e = findBy(epsL, ['公司代號']) || findBy(epsO, ['SecuritiesCompanyCode', '公司代號']);
        const eps = e ? {
          year: pick(e, ['年度', 'Year', 'FiscalYear']),
          quarter: pick(e, ['季別', 'Quarter', 'Season', 'FiscalQuarter']),
          eps: pNum(pick(e, ['基本每股盈餘(元)', '基本每股盈餘', 'BasicEarningsPerShare', 'EarningsPerShare', 'BasicEPS', 'EPS'])
            ?? pickPattern(e, /basic.*(eps|earnings)/i)),
          revenue: pNum(pick(e, ['營業收入', 'OperatingRevenue', 'Revenue'])),
          opIncome: pNum(pick(e, ['營業利益', 'OperatingIncome', 'OperatingProfit'])),
          netIncome: pNum(pick(e, ['稅後淨利', 'NetIncome', 'ProfitAfterTax', 'NetProfit']))
        } : null;

        // 注意/處置：上市 + 上櫃，欄位正規化，缺值 null
        const nt = findBy(notice, ['Code']);
        const ntO = nt ? null : findBy(noticeO, ['SecuritiesCompanyCode']);
        const noticeOut = nt
          ? { info: nt.TradingInfoForAttention ?? null, date: rocToAd(nt.Date) || null, market: 'TWSE' }
          : ntO
            ? { info: ntO.TradingInformation ?? null, date: rocToAd(ntO.Date) || null, market: 'TPEx' }
            : null;
        const pu = findBy(punish, ['Code']);
        const puO = pu ? null : findBy(punishO, ['SecuritiesCompanyCode']);
        const punishOut = pu
          ? { period: pu.DispositionPeriod ?? null, measures: pu.DispositionMeasures ?? null, reason: pu.ReasonsOfDisposition ?? null, market: 'TWSE' }
          : puO
            ? { period: puO.DispositionPeriod ?? null, measures: puO.DisposalCondition ?? null, reason: puO.DispositionReasons ?? null, market: 'TPEx' }
            : null;

        if (!valuation && !revenue && !eps && !noticeOut && !punishOut) {
          return jsonResponse({ error: 'not_found' }, 404);
        }
        return jsonResponse({ symbol, valuation, revenue, eps, notice: noticeOut, punish: punishOut },
          200, { 'Cache-Control': 'public, max-age=600' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // ===== ETF 預估淨值與折溢價 =====
    // 例：/etfnav?symbol=0050
    if (path === '/etfnav') {
      const symbol = getSymbol(url);
      if (!symbol) return jsonResponse({ error: 'Missing or invalid symbol' }, 400);
      try {
        const j = await fetchJsonCached('https://mis.twse.com.tw/stock/data/all_etf.txt', 30);
        let hit = null;
        for (const g of (j && j.a1) || []) for (const m of g.msgArray || []) if (m.a === symbol) hit = m;
        if (!hit) return jsonResponse({ error: 'not_found' }, 404);
        return jsonResponse({ symbol, name: hit.b ?? null, price: pNum(hit.e), estNav: pNum(hit.f),
          premium: pNum(hit.g), prevNav: pNum(hit.h), date: hit.i ?? null, time: hit.j ?? null },
          200, { 'Cache-Control': 'public, max-age=30' });
      } catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // ===== TaiPress 新聞來源（唯讀新增，既有端點不變）=====
    // 例：/news?source=ettoday ；來源清單固定白名單，不接受任意 URL（防 SSRF）
    if (path === '/news') {
      const sid = (url.searchParams.get('source') || '').trim();
      const src = NEWS_SOURCES[sid];
      if (!src) return jsonResponse({ error: 'unknown_source' }, 400);
      try {
        const items = await fetchNewsSource(src);
        if (!items.length) return jsonResponse({ error: 'no_news', source: sid }, 502);
        return jsonResponse({ source: sid, name: src.name, items },
          200, { 'Cache-Control': 'public, max-age=600' });
      } catch (err) { return jsonResponse({ error: err.message }, 502); }
    }

    if (path === '/') {
      return jsonResponse({
        message: 'Yahoo + TWSE/TPEx Proxy Worker v12.3',
        endpoints: {
          '/indices?symbols=^DJI,^IXIC,^N225': 'Get indices (max 30, TX/MTX deprecated 410)',
          '/hist?symbol=0050&tf=D|W|M': 'Stock / index history candles (exchange timezone dates)',
          '/intraday?symbol=^DJI': '1-minute intraday line (foreign indices, stocks)',
          '/div?symbol=0050': 'Dividend history',
          '/holdings?symbol=0050': 'ETF top holdings',
          '/divinfo?symbol=0056': 'ETF dividend announcements (ex-date / pay-date / amount)',
          '/chips?symbol=2330&days=10': 'Institutional buy/sell + margin (marginDate included)',
          '/fund?symbol=2330': 'PE/PB/yield, monthly revenue, EPS, notice/punish (TWSE+TPEx)',
          '/etfnav?symbol=0050': 'ETF estimated NAV and premium/discount',
          '/news?source=ettoday': 'TaiPress news source headlines (31 sources, RSS + Google News fallback)',
          '/health': 'Health check'
        }
      }, 200, { 'Cache-Control': 'no-store' });
    }

    return jsonResponse({ error: 'not_found' }, 404);
  }
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const HIST_RANGE = { D: ['2y', '1d'], W: ['5y', '1wk'], M: ['10y', '1mo'] };

// symbol 參數：去空白、長度上限 24（正常代號遠小於此）；無效回 null
function getSymbol(url) {
  const s = (url.searchParams.get('symbol') || '').trim();
  return s && s.length <= 24 ? s : null;
}

const validPrice = v => (typeof v === 'number' && isFinite(v) && v > 0) ? v : null;
// 嚴格數字解析：'12abc'、'--'、'' 一律 null，不用 parseFloat 硬湊
const pNum = v => {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const s = String(v ?? '').trim().replace(/,/g, '').replace(/%$/, '');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
};
const addNums = (a, b) => (a === null || b === null) ? null : a + b;
// 依候選欄位名依序取值，缺值/空字串回 null（不回 undefined）
function pick(row, keys) {
  for (const k of keys) {
    const v = row ? row[k] : undefined;
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return null;
}
function pickPattern(row, re) {
  if (!row) return null;
  const k = Object.keys(row).find(x => re.test(x));
  return k ? row[k] : null;
}
const rocToAd = v => {
  const s = String(v ?? '').trim();
  return /^\d{7}$/.test(s) ? String(+s.slice(0, 3) + 1911) + s.slice(3) : s;
};
// 日期正規化為 YYYYMMDD（民國 7 碼轉西元、含斜線去除）；無法判斷回 null
function normalizeDate8(v) {
  const digits = String(v ?? '').replace(/\D/g, '');
  if (/^\d{7}$/.test(digits)) return String(+digits.slice(0, 3) + 1911) + digits.slice(3);
  if (/^\d{8}$/.test(digits)) return digits;
  return null;
}

// T86 快取 TTL 依日期新舊分級：今天未發布的 stat!=='OK' 只毒化 60 秒，
// 昨天/前天給 10 分鐘/1 小時（防發布延遲），更舊的歷史檔（或假日無資料，內容已定案）才長快取 1 天。
function t86Ttl(back) {
  if (back === 0) return 60;
  if (back === 1) return 600;
  if (back === 2) return 3600;
  return 86400;
}

// 邊緣快取只快取成功回應：2xx 快取 ttl 秒，3xx-5xx 不快取（-1 = 不快取）。
// 注意：workers.dev 上 Cache API 無作用，無法先驗證內容再決定快取，
// 故整市場檔改以短 TTL 防毒化（見 /chips t86Ttl、/fund TTL）。
const cfCache = ttl => ({
  cacheEverything: true,
  cacheTtlByStatus: { '200-299': ttl, '300-599': -1 }
});

// 整市場公開資料檔：邊緣快取，避免每次請求都抓 MB 級檔案
async function fetchJsonCached(url, ttl) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' }, cf: cfCache(ttl) });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
async function fetchTextCached(url, ttl, ua) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': ua || UA, 'Accept-Language': 'zh-TW,zh;q=0.9' }, cf: cfCache(ttl)
    });
    if (!r.ok) return null;
    return await r.text();
  } catch (e) { return null; }
}

// 融資融券（最新一日）；四個餘額欄位缺一就整組回 null，避免 App 對 null 做 toLocaleString 當掉
async function fetchMargin(market, symbol) {
  if (market === 'TWSE') {
    // OpenAPI MI_MARGN 每列沒有日期欄位，改用帶日期參數的 rwd 端點逐日往回找
    // 最近一個已發布的交易日，餘額與日期同源才不會對不上。未發布時 stat!=='OK'。
    // tables[1] 欄位：代號|名稱|融資買進|賣出|現金償還|前日餘額|今日餘額|限額|
    //                融券買進|賣出|現券償還|前日餘額|今日餘額|限額|資券互抵|註記
    for (let back = 0; back < 10; back++) {
      const d = new Date(Date.now() + 8 * 3600e3 - back * 864e5);
      if ([0, 6].includes(d.getUTCDay())) continue;
      const ds = d.toISOString().slice(0, 10).replace(/-/g, '');
      const j = await fetchJsonCached(
        `https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${ds}&selectType=ALL&response=json`, t86Ttl(back));
      if (!j || j.stat !== 'OK' || !Array.isArray(j.tables)) continue;
      const tbl = j.tables.find(t => Array.isArray(t.data) && t.data.some(r => Array.isArray(r) && String(r[0]).trim() === symbol));
      const r = tbl ? tbl.data.find(x => Array.isArray(x) && String(x[0]).trim() === symbol) : null;
      if (!r || r.length < 13) continue;
      const margin = {
        marginDate: normalizeDate8(j.date) || ds,
        marginBal: pNum(r[6]), marginPrev: pNum(r[5]),
        shortBal: pNum(r[12]), shortPrev: pNum(r[11])
      };
      return [margin.marginBal, margin.marginPrev, margin.shortBal, margin.shortPrev].every(v => v !== null) ? margin : null;
    }
    return null;
  }
  const j = await fetchJsonCached('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_margin_balance', 600);
  const r = Array.isArray(j) ? j.find(x => String(x.SecuritiesCompanyCode ?? '').trim() === symbol) : null;
  if (!r) return null;
  const margin = {
    marginDate: normalizeDate8(r.Date),
    marginBal: pNum(r.MarginPurchaseBalance), marginPrev: pNum(r.MarginPurchaseBalancePreviousDay),
    shortBal: pNum(r.ShortSaleBalance), shortPrev: pNum(r.ShortSaleBalancePreviousDay)
  };
  return [margin.marginBal, margin.marginPrev, margin.shortBal, margin.shortPrev].every(v => v !== null) ? margin : null;
}

// 單一指數抓取（/indices 平行呼叫）；無效價格回 null 由呼叫端省略
async function fetchIndexSymbol(symbol, debug) {
  try {
    // 用 5 天日 K 自己算「昨收」。meta.chartPreviousClose 是「查詢區間起點之前」的收盤，
    // 某些指數（例如道瓊）會差一天，所以不再直接採用它。
    const chartUrl = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
    const chartResp = await fetch(chartUrl, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
      cf: cfCache(5)
    });
    if (!chartResp.ok) return null;
    const data = await chartResp.json();
    const result = data.chart?.result?.[0];
    if (!result) return null;
    const meta = result.meta || {};
    const price = validPrice(meta.regularMarketPrice) ?? validPrice(meta.previousClose);
    if (!price) return null; // 0/無效價格不回傳，避免 App 顯示 0 元指數
    const cands = prevCandidates(result, meta, price);
    // 最後備援才用 chartPreviousClose
    const prevClose = pickPrevClose(cands) ?? validPrice(meta.chartPreviousClose) ?? validPrice(meta.previousClose);
    let change = 0, changePercent = 0;
    if (prevClose) {
      change = price - prevClose;
      changePercent = (change / prevClose) * 100;
    }
    const item = {
      symbol,
      name: meta.shortName || meta.longName || meta.symbol || symbol,
      price, change, changePercent,
      currency: meta.currency || 'USD',
      source: 'Yahoo',
      timestamp: Date.now()
    };
    if (debug) item.debug = { prevClose, candidates: cands, chartPreviousClose: meta.chartPreviousClose ?? null };
    return item;
  } catch (e) { return null; }
}

// 依交易所時區把 epoch 秒換成 YYYY-MM-DD。
// 優先 exchangeTimezoneName（Intl，含夏令時間），其次 gmtoffset；
// meta 兩者皆缺時退回台北時間（台股 meta 本來就是 Asia/Taipei，不受影響）。
function exchangeDateFormatter(meta = {}) {
  const tz = meta.exchangeTimezoneName;
  if (typeof tz === 'string' && tz) {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
      f.format(new Date(0)); // 先驗證時區名可用，失敗走 gmtoffset
      return sec => {
        const p = {};
        for (const part of f.formatToParts(new Date(sec * 1000))) p[part.type] = part.value;
        return `${p.year}-${p.month}-${p.day}`;
      };
    } catch (e) { /* 落到 gmtoffset */ }
  }
  const off = (typeof meta.gmtoffset === 'number' && isFinite(meta.gmtoffset)) ? meta.gmtoffset : 8 * 3600;
  return sec => new Date(sec * 1000 + off * 1000).toISOString().slice(0, 10);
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
    if (ok(base) && base - meta.fulldayChange > 0) c.fullday = base - meta.fulldayChange;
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
// ttl：邊緣快取秒數（K 線預設 300 秒，即時走勢傳 30 秒）；只快取成功回應，錯誤不進邊緣快取
async function yahooChart(sym, range, interval, extra, ttl = 300) {
  const sfxList = /^\d/.test(sym) && !sym.includes('.') ? ['.TW', '.TWO'] : [''];
  for (const sfx of sfxList) {
    for (const host of ['query2', 'query1']) {
      try {
        const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym + sfx)}?interval=${interval}&range=${range}${extra}`, {
          headers: { 'User-Agent': UA, 'Accept': 'application/json' },
          cf: cfCache(ttl)
        });
        if (r.status === 404) break; // 這個後綴查無此代號，換下一個後綴
        if (!r.ok) continue;         // 被限流等：換另一個主機再試
        const j = await r.json();
        const res = j.chart?.result?.[0];
        if (res && res.timestamp) return { res, sfx };
        // 200 但無結果（可能是限流訊息）：換另一個主機再試，不要直接放棄
      } catch (e) {}
    }
  }
  return null;
}

// MoneyDJ 頁面身分驗證：頁面必須出現「本檔」代號的強特徵，否則視為查無/別檔。
// 強特徵：etfid=0050(.tw)、(0050)、0050.TW、或 <title> 內含代號 token。
function moneyDjMatches(html, symbol) {
  if (!html || !symbol) return false;
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strong = new RegExp(
    `etfid\\s*[:=]\\s*['"]?${esc}(\\.tw)?(?![0-9A-Za-z])|\\(\\s*${esc}(\\.tw)?\\s*\\)|(?<![0-9A-Za-z])${esc}\\.tw(?![0-9A-Za-z])|>\\s*${esc}\\s*<`, 'i');
  if (strong.test(html)) return true;
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title && new RegExp(`(?<![0-9A-Za-z])${esc}(?![0-9A-Za-z])`, 'i').test(title[1])) return true;
  return false;
}

// 解析 MoneyDJ 持股表：個股名稱 | 投資比例(%) | 持有股數
// 只取「持股明細」表本身：以表頭定位欄位，遇到下一個表頭（如頁尾 ETF 熱門點閱排行
// 的「ETF代碼 | 市價 | 一日報酬%」）就停，避免把其他表格的列當持股。
function parseHoldings(html) {
  const text = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const rows = []; let cols = null;
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => text(x[1]));
    if (tds.length < 3) continue;
    const nameIdx = tds.findIndex(t => t.includes('個股名稱'));
    const weightIdx = tds.findIndex(t => t.includes('投資比例'));
    const sharesIdx = tds.findIndex(t => t.includes('持有股數'));
    if (nameIdx >= 0 && weightIdx >= 0 && sharesIdx >= 0) {
      cols = { name: nameIdx, weight: weightIdx, shares: sharesIdx };
      continue;
    }
    if (!cols) continue;
    // 持股表結束：後續出現其他表格表頭（熱門排行/相關 ETF 等）就停止
    if (tds.some(t => t.includes('ETF代碼') || t.includes('一日報酬') || t === '市價')) break;
    const rawName = tds[cols.name] || '';
    if (!rawName || /^(合計|總計|小計)$/.test(rawName)) continue; // 合計列不是持股
    if (!/^-?[\d,]+(\.\d+)?$/.test(tds[cols.weight] || '')) continue;
    const weight = parseFloat(tds[cols.weight].replace(/,/g, ''));
    const shares = parseFloat(String(tds[cols.shares] || '').replace(/,/g, ''));
    if (!isFinite(weight) || weight <= 0 || weight > 100) continue;
    const m = rawName.match(/^(.*?)\s*\(([\w.\-]+)\)\s*$/); // 例：台積電(2330.TW)
    rows.push({ name: m ? m[1] : rawName, symbol: m ? m[2] : '', weight,
      shares: isFinite(shares) && shares >= 0 ? shares : null });
  }
  // 資料日期取「持股明細」區段的那個（頁面上區域/產業分佈也有各自的資料日期，較舊）
  const seg = html.slice(Math.max(0, html.indexOf('持股明細')));
  const d = seg.match(/資料日期[:：]\s*(\d{4}\/\d{1,2}\/\d{1,2})/)
    || html.match(/資料日期[:：]\s*(\d{4}\/\d{1,2}\/\d{1,2})/);
  return { date: d ? d[1] : null, rows };
}

// 解析 MoneyDJ「ETF 配息狀況」表：配息基準日 | 除息日 | 登記日 | 發放日 | 幣別 | 配息總額 | 年化配息率(%)
// 注意欄名「配息總額」在 MoneyDJ 實際是每單位配息金額（0056 為 1.72、0050 為 0.60，
// 頁面說明年化配息率公式也以每單位配息金額計算），不是整檔基金總額。
// 金額欄位找不到或解析失敗一律 null，絕不亂抓年化配息率當金額。
function parseDivTable(html) {
  const text = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const dateRe = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/;
  const iso = t => { const m = (t || '').match(dateRe); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null; };
  const out = []; let cols = null;
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => text(x[1]));
    if (!tds.length) continue;
    if (tds.some(t => t.includes('除息日'))) {
      // 金額欄優先序：每單位金額 > 配息金額 > 配息總額（MoneyDJ 每單位金額的欄名）> 息值 > 一般「金額」
      let amt = tds.findIndex(t => t.includes('每單位'));
      if (amt < 0) amt = tds.findIndex(t => t.includes('配息金額'));
      if (amt < 0) amt = tds.findIndex(t => t.includes('配息總額'));
      if (amt < 0) amt = tds.findIndex(t => t.includes('息值'));
      if (amt < 0) amt = tds.findIndex(t => t.includes('金額'));
      cols = {
        base: tds.findIndex(t => t.includes('配息基準日')), ex: tds.findIndex(t => t.includes('除息日')),
        pay: tds.findIndex(t => t.includes('發放日')), amt,
        yld: tds.findIndex(t => t.includes('年化'))
      };
      continue;
    }
    if (!cols || cols.ex < 0) continue;
    const ex = iso(tds[cols.ex]); if (!ex) continue;
    let amount = cols.amt >= 0 ? pNum(tds[cols.amt]) : null;
    if (amount !== null && (amount < 0 || amount > 1000)) amount = null; // 每單位金額不可能上千，防欄位對錯抓到總額
    const y = cols.yld >= 0 ? pNum(tds[cols.yld]) : null;
    out.push({ base: cols.base >= 0 ? iso(tds[cols.base]) : null, ex,
      pay: cols.pay >= 0 ? iso(tds[cols.pay]) : null, amount, yield: y });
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
  // 錯誤回應不進任何快取（瀏覽器/邊緣），避免 404/500 被長快取
  if (status >= 400 && !headers['Cache-Control']) headers['Cache-Control'] = 'no-store';
  return new Response(JSON.stringify(data, null, 2), { status, headers });
}

// ===== /news：TaiPress 新聞來源（與 TaiPress NewsSources.kt 同步，31 個）=====
const NEWS_SOURCES = {"nownews": {"name": "NOWnews", "feeds": [], "domain": "nownews.com"}, "yahoo": {"name": "Yahoo 新聞", "feeds": [], "domain": "tw.news.yahoo.com"}, "ettoday": {"name": "ETtoday", "feeds": ["https://feeds.feedburner.com/ettoday/realtime", "https://feeds.feedburner.com/ettoday/news"], "domain": "ettoday.net"}, "tvbs": {"name": "TVBS", "feeds": [], "domain": "tvbs.com.tw"}, "cnyes": {"name": "鉅亨網", "feeds": ["https://news.cnyes.com/rss/v1/news/category/headline"], "domain": "news.cnyes.com"}, "ebc": {"name": "東森新聞", "feeds": [], "domain": "news.ebc.net.tw"}, "udn": {"name": "聯合新聞網", "feeds": ["https://udn.com/rssfeed/news/2/6638?ch=news", "https://udn.com/rssfeed/news/2/6639?ch=news"], "domain": "udn.com"}, "chinatimes": {"name": "中時新聞網", "feeds": ["https://www.chinatimes.com/rss/realtimenews.xml", "https://www.chinatimes.com/rss/focus.xml"], "domain": "chinatimes.com"}, "ltn": {"name": "自由時報", "feeds": ["https://news.ltn.com.tw/rss/all.xml", "https://news.ltn.com.tw/rss/politics.xml", "https://news.ltn.com.tw/rss/society.xml"], "domain": "ltn.com.tw"}, "setn": {"name": "三立新聞", "feeds": [], "domain": "setn.com"}, "ftv": {"name": "民視新聞", "feeds": [], "domain": "ftvnews.com.tw"}, "pts": {"name": "公視新聞", "feeds": ["https://news.pts.org.tw/xml/newsfeed.xml"], "domain": "news.pts.org.tw"}, "money": {"name": "經濟日報", "feeds": [], "domain": "money.udn.com"}, "ctee": {"name": "工商時報", "feeds": [], "domain": "ctee.com.tw"}, "yahoostock": {"name": "Yahoo 股市", "feeds": ["https://tw.stock.yahoo.com/rss?category=tw-market", "https://tw.stock.yahoo.com/rss?category=intl-markets"], "domain": "tw.stock.yahoo.com"}, "cna": {"name": "中央社", "feeds": ["https://feeds.feedburner.com/rsscna/headline", "https://feeds.feedburner.com/rsscna/politics", "https://feeds.feedburner.com/rsscna/social"], "domain": "cna.com.tw"}, "mirror": {"name": "鏡新聞", "feeds": [], "domain": "mnews.tw"}, "storm": {"name": "風傳媒", "feeds": [], "domain": "storm.mg"}, "newtalk": {"name": "新頭殼", "feeds": ["https://newtalk.tw/rss/all"], "domain": "newtalk.tw"}, "twreporter": {"name": "報導者", "feeds": ["https://www.twreporter.org/a/rss2.xml"], "domain": "twreporter.org"}, "upmedia": {"name": "上報", "feeds": [], "domain": "upmedia.mg"}, "technews": {"name": "科技新報", "feeds": ["https://technews.tw/feed/"], "domain": "technews.tw"}, "ithome": {"name": "iThome", "feeds": ["https://www.ithome.com.tw/rss"], "domain": "ithome.com.tw"}, "bnext": {"name": "數位時代", "feeds": ["https://www.bnext.com.tw/rss"], "domain": "bnext.com.tw"}, "pansci": {"name": "泛科學", "feeds": ["https://pansci.asia/feed"], "domain": "pansci.asia"}, "inside": {"name": "INSIDE", "feeds": ["https://www.inside.com.tw/feed/rss"], "domain": "inside.com.tw"}, "techbang": {"name": "T客邦", "feeds": ["https://feeds.feedburner.com/techbang"], "domain": "techbang.com"}, "koc": {"name": "電腦王阿達", "feeds": [], "domain": "kocpc.com.tw"}, "businesstoday": {"name": "今周刊", "feeds": [], "domain": "businesstoday.com.tw"}, "foodnext": {"name": "食力", "feeds": [], "domain": "foodnext.net"}, "gvm": {"name": "遠見", "feeds": [], "domain": "gvm.com.tw"}};

// 照 TaiPress NewsRepository 邏輯：先抓 RSS feeds，全部沒內容才用 Google 新聞 site:domain 備援
async function fetchNewsSource(src) {
  let items = [];
  if (src.feeds.length) {
    const texts = await Promise.all(src.feeds.map(u => fetchTextCached(u, 600)));
    for (const t of texts) if (t) items.push(...parseRssItems(t, false));
  }
  if (!items.length && src.domain) {
    const g = 'https://news.google.com/rss/search?q=site:' + src.domain + '+when:2d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant';
    // Google 新聞對機房 IP 偶爾擋下，換 TaiPress 的手機 UA 重試幾次
    for (let attempt = 0; attempt < 3 && !items.length; attempt++) {
      const t = await fetchTextCached(g, 600,
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36 TaiPress/1.0');
      if (t) items = parseRssItems(t, true);
    }
  }
  const seen = new Set();
  return items
    .filter(i => i.title && /^https?:\/\//i.test(i.link) && !seen.has(i.link) && seen.add(i.link))
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, 60)
    .map(i => ({ title: i.title, link: i.link, source: src.name, ts: i.ts || null }));
}

function decodeXmlText(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

function parseRssItems(xml, googleMode) {
  const out = [];
  const blocks = String(xml).match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/g) || [];
  for (const b of blocks) {
    const tag = name => {
      const m = b.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>'));
      return m ? decodeXmlText(m[1]) : '';
    };
    let title = tag('title');
    if (googleMode) { const i = title.lastIndexOf(' - '); if (i > 4) title = title.slice(0, i).trim(); }
    let link = tag('link');
    if (!link) {
      const m = b.match(/<link[^>]*href="([^"]+)"/);
      if (m) link = decodeXmlText(m[1]);
    }
    const dateStr = tag('pubDate') || tag('published') || tag('updated') || tag('dc:date');
    let ts = dateStr ? Date.parse(dateStr) : NaN;
    if (isNaN(ts) && dateStr) ts = Date.parse(dateStr.replace(' ', 'T') + '+08:00'); // 無時區當台北時間
    if (title && link) out.push({ title, link, ts: isNaN(ts) ? null : ts });
  }
  return out;
}
