// Service Worker：快取 app shell（index/styles/app），API 一律不快取。
// 推播顯示：收到 Web Push 時顯示通知，點通知開啟首頁。
const CACHE = 'ordering-master-v18';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.json'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' }))))).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return; // 跨網域（API/CDN）不攔截、不快取
  if (url.pathname.startsWith('/api/')) return;
  // stale-while-revalidate：先回快取（快），背景抓新版更新快取；
  // 只快取同源 200 回應，離線 fallback 僅限頁面導覽。
  e.respondWith(caches.match(e.request).then((hit) => {
    const network = fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => hit || (e.request.mode === 'navigate' ? caches.match('/index.html') : Response.error()));
    return hit || network;
  }));
});
self.addEventListener('push', (e) => {
  let data = { title: '訂餐通通知', body: '' };
  try { data = e.data ? e.data.json() : data; } catch { data.body = e.data ? e.data.text() : ''; }
  e.waitUntil(self.registration.showNotification(data.title || '訂餐通通知', { body: data.body || '', icon: '/icons/icon-192.png' }));
});
self.addEventListener('notificationclick', (e) => { e.notification.close(); e.waitUntil(clients.openWindow('/')); });
