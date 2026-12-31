// 有網路時一律用最新版；斷網時用快取，讓 App 仍可開啟並錄影。
const CACHE = 'app-v1';
const FILES = ['./', 'style.css', 'config.js', 'manifest.webmanifest', 'js/app.js', 'js/core.js', 'js/db.js', 'js/graph.js',
  'js/scanner-worker.js', 'vendor/msal-browser.min.js', 'vendor/zxing-reader.js', 'vendor/zxing_reader.wasm', 'icons/icon-192.png'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // 登入回來的網址帶有參數，不寫入快取
  const key = url.origin + url.pathname;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(key, copy)));
    }
    return res;
  }).catch(async (err) => {
    const hit = await caches.match(key);
    if (hit) return hit;
    throw err;
  }));
});
