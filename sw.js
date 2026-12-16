const CACHE = 'flouze-v5';
const ASSETS = ['./', './index.html', './style.css', './app.js', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== 'budget-meta').map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // OCR (CDN) passe par le réseau
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});

/* ---------- Rappel du salaire (Periodic Background Sync, Chrome Android, appli installée) ---------- */
const pad2 = n => String(n).padStart(2, '0');
const ym = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
const mIdx = s => { const [y, m] = s.split('-').map(Number); return y * 12 + m - 1; };
function reminderTarget(d) {
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  if (d.getDate() >= last - 2) return ym(new Date(d.getFullYear(), d.getMonth() + 1, 1));
  if (d.getDate() <= 5) return ym(d);
  return null;
}
function missing(meta, month) {
  return (meta.vars || []).filter(v => { const k = mIdx(month) - mIdx(v.start); return k >= 0 && k % v.every === 0 && !v.months.includes(month); });
}
async function checkReminder(now = new Date()) {
  const c = await caches.open('budget-meta');
  const res = await c.match('./__reminder.json'); if (!res) return;
  const target = reminderTarget(now); if (!target) return;
  const miss = missing(await res.json(), target); if (!miss.length) return;
  const today = now.toDateString(), last = await c.match('./__notified');
  if (last && (await last.text()) === today) return;          // une notification par jour au plus
  await c.put('./__notified', new Response(today));
  const name = new Intl.DateTimeFormat('fr-FR', { month: 'long' }).format(new Date(...target.split('-').map((v, i) => i ? v - 1 : +v), 1));
  await self.registration.showNotification('Flouze : ton salaire du mois prochain', {
    body: `Quel sera ton salaire en ${name} ? Touche pour le saisir.`,
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'rappel-salaire', data: { url: './index.html?salaire=1' },
  });
}
self.addEventListener('periodicsync', e => { if (e.tag === 'rappel-salaire') e.waitUntil(checkReminder()); });
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(ws => {
    const url = new URL(e.notification.data.url, self.registration.scope).href;
    for (const w of ws) if ('navigate' in w) return w.navigate(url).then(w => w && w.focus());
    return clients.openWindow(url);
  }));
});
if (typeof module !== 'undefined') module.exports = { reminderTarget, missing };
