/* Astra 工作台最小 service worker：让 Chrome/Edge 可以把工作台“安装为应用”（PWA），
   只缓存静态壳文件，不缓存 /api 接口与对话数据。 */
const CACHE = 'astra-shell-v48';
const SHELL = ['/', '/index.html', '/style.css', '/task-context.js', '/model-router.js', '/runtime-monitor.js', '/perf-metrics.js', '/workflow-miner.js', '/app.js', '/skydive-duplex.js', '/skydive.js', '/onboard.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});