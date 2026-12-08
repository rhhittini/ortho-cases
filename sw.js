/* My Ortho Cases — offline shell. App files: network first (so updates show up at once),
   falling back to the saved copy when there is no signal. Patient data is never stored here;
   pictures are kept by drive.js in the phone's own cache. */
const SHELL = 'moc-shell-v2';
// GitHub Pages lets browsers reuse files for 10 minutes; app code is always re-checked instead
// (a quick "not modified" answer when nothing changed). Pictures and fonts may use the browser cache.
const CODE = /(\/|\.html|\.js|\.css|\.json|\.webmanifest)$/;
const FILES = ['./', 'index.html', 'app.css', 'phone.css', 'config.js', 'vocab.js', 'drive.js', 'app.js', 'manifest.webmanifest',
  'img/logo-mark.png', 'img/logo-mark-white.png', 'img/logo-horizontal-white.png', 'img/hero.jpg', 'img/favicon.png',
  'fonts/IBMPlexSansArabic-Regular.ttf', 'fonts/IBMPlexSansArabic-Medium.ttf', 'fonts/IBMPlexSansArabic-SemiBold.ttf', 'fonts/IBMPlexSansArabic-Bold.ttf'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('moc-shell-') && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin || u.pathname.includes('/__moc_media/')) return;
  const get = e.request.mode === 'navigate' ? fetch(u.href, { cache: 'no-cache' })
    : CODE.test(u.pathname) ? fetch(e.request, { cache: 'no-cache' }) : fetch(e.request);
  e.respondWith(get.then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
});
