/* Service Worker：網路優先（一般 3 秒、頁面導覽 1.2 秒逾時退回快取）+ 離線退回 App Shell
   只攔截同來源 GET 請求：API 屬跨網域且為即時資料，直接放行可少一層開銷並避免污染快取
   版本號由 index.html 以 sw.js?v=版本 傳入；app.js/style.css 也帶相同版本參數，避免新舊混搭。
   快取名含 scope 路徑，正式版與 V2（同網域不同路徑）互不刪對方快取。 */
const VER = new URL(self.location.href).searchParams.get('v') || 'dev';
const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/[^\w-]/g, '_');
const CACHE_NAME = 'stock-app-' + SCOPE_PATH + '-' + VER;
const APP_SHELL = ['./', './index.html', './style.css?v=' + VER, './app.js?v=' + VER, './manifest.json', './icon-192.png', './icon-512.png'];
const SAME_ORIGIN_PREFIX = self.location.origin + '/';
const NETWORK_TIMEOUT = 3000;
const NAV_TIMEOUT = 1200; // 開啟 App（頁面導覽）時縮短等待，網路慢就先用快取秒開，背景仍會更新快取

let cachePromise = null;
const getCache = () => cachePromise || (cachePromise = caches.open(CACHE_NAME)); // 同一個 DB 只開一次

self.addEventListener('install', event => {
  self.skipWaiting();
  // 逐一快取：單一檔案（例如缺少圖示）失敗，不會讓整批快取一起失敗
  event.waitUntil(
    getCache().then(cache =>
      Promise.allSettled(APP_SHELL.map(url => cache.add(new Request(url, { cache: 'reload' }))))
    ).catch(() => {})
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      // 只刪自己 scope 的舊版快取，不碰其他 App／正式版與 V2 彼此的快取
      .then(names => Promise.allSettled(names
        .filter(n => n.startsWith('stock-app-' + SCOPE_PATH + '-') && n !== CACHE_NAME)
        .map(n => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || !req.url.startsWith(SAME_ORIGIN_PREFIX)) return;
  if (!new URL(req.url).pathname.startsWith(new URL(self.registration.scope).pathname)) return; // 只攔自己 scope
  event.respondWith(networkFirst(req, event));
});

async function networkFirst(req, event) {
  const cache = await getCache();
  const network = fetch(req).then(res => {
    // 帶時間戳（_=）的即時請求不寫入快取，避免快取無限增長
    if (res && res.ok && res.type === 'basic' && !new URL(req.url).searchParams.has('_')) event.waitUntil(cache.put(req, res.clone()).catch(() => {}));
    return res;
  });
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(reject, req.mode === 'navigate' ? NAV_TIMEOUT : NETWORK_TIMEOUT, new Error('timeout')); });
  try {
    return await Promise.race([network, timeout]);
  } catch (err) {
    // 逾時或離線：有快取就先回快取（網路請求在背景繼續，成功後會更新快取）
    const cached = (await cache.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? await cache.match('./index.html', { ignoreSearch: true }) : undefined);
    if (cached) { event.waitUntil(network.catch(() => {})); return cached; }
    return network; // 沒有快取就繼續等網路（失敗則照常報錯）
  } finally {
    clearTimeout(timer);
  }
}
