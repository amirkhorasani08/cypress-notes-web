// Cypress Notes service worker: keeps the app usable offline and makes sure a new release
// replaces the old one instead of being stuck behind a cached copy.
// tool/web_postbuild.py fills in the version and the list of files after `flutter build web`.
const VERSION = "0.8.10+32-c1ecfed34a29"; // app version + build + content hash: one cache per release
const PRECACHE = [
"./",
"assets/AssetManifest.bin",
"assets/AssetManifest.bin.json",
"assets/FontManifest.json",
"assets/NOTICES",
"assets/assets/fonts/Gandom-FD.ttf",
"assets/assets/fonts/Lalezar-Regular.ttf",
"assets/assets/fonts/Vazirmatn-Black.ttf",
"assets/assets/fonts/Vazirmatn-Bold.ttf",
"assets/assets/fonts/Vazirmatn-FD-Black.ttf",
"assets/assets/fonts/Vazirmatn-FD-Bold.ttf",
"assets/assets/fonts/Vazirmatn-FD-Medium.ttf",
"assets/assets/fonts/Vazirmatn-FD-Regular.ttf",
"assets/assets/fonts/Vazirmatn-Medium.ttf",
"assets/assets/fonts/Vazirmatn-Regular.ttf",
"assets/assets/images/logo.png",
"assets/fonts/MaterialIcons-Regular.fe83e216e1.otf",
"assets/fonts/fallback/Roboto-Regular.ttf",
"assets/packages/flutter_map/lib/assets/flutter_map_logo.png",
"assets/packages/flutter_map/lib/assets/fonts/icons/AttributionLayerInfoIcons.ttf",
"assets/packages/record_web/assets/js/record.worklet.js",
"assets/shaders/ink_sparkle.frag",
"assets/shaders/stretch_effect.frag",
"canvaskit/canvaskit.js",
"canvaskit/canvaskit.wasm",
"canvaskit/chromium/canvaskit.js",
"canvaskit/chromium/canvaskit.wasm",
"favicon.png",
"flutter.js",
"flutter_bootstrap.js",
"icons/Icon-192.png",
"icons/Icon-512.png",
"icons/Icon-maskable-192.png",
"icons/Icon-maskable-512.png",
"icons/apple-touch-icon.png",
"index.html",
"main.dart.js",
"manifest.json"
];
const APP_CACHE = 'cypress-notes-app-' + VERSION;
const FONT_CACHE = 'cypress-notes-fonts';

// Files that decide which version runs. They are always asked from the network first
// (revalidated past the HTTP cache, so an unchanged file is a cheap 304) and the copy in this
// release's cache is used only offline or when the network is too slow.
const ENTRY = new Set([
  '', 'index.html', 'version.json', 'sw.js', 'flutter_bootstrap.js', 'flutter.js', 'main.dart.js',
  'manifest.json', 'assets/AssetManifest.bin', 'assets/AssetManifest.bin.json',
  'assets/AssetManifest.json', 'assets/FontManifest.json',
]);
const NETWORK_WAIT_MS = 6000;

const SCOPE_PATH = new URL(self.registration.scope).pathname;

function relPath(url) {
  return url.pathname.startsWith(SCOPE_PATH) ? url.pathname.slice(SCOPE_PATH.length) : null;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((p) => new Request(p, { cache: 'reload' }))))
      // Take over at once; the page decides when it is safe to reload into the new version.
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith('cypress-notes-app-') && k !== APP_CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  // The page asks which worker controls it (a worker from before 0.6.2 never answers).
  if (data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION });
  }
});

/** Network first (no-cache), this release's cached copy when offline or after NETWORK_WAIT_MS. */
function networkFirst(req, key) {
  const cached = () => caches.open(APP_CACHE).then((c) => c.match(key, { ignoreSearch: true }));
  const net = fetch(req.mode === 'navigate'
    ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' })
    : new Request(req, { cache: 'no-cache' }));
  return new Promise((resolve, reject) => {
    let done = false;
    const fallback = () => cached().then((hit) => {
      if (done) return;
      if (hit) { done = true; resolve(hit); }
    });
    const timer = setTimeout(fallback, NETWORK_WAIT_MS);
    net.then((res) => {
      clearTimeout(timer);
      if (done) return;
      if (res.ok) { done = true; resolve(res); return; }
      // A server error: the cached copy if there is one, else the error as it is.
      cached().then((hit) => { if (!done) { done = true; resolve(hit || res); } });
    }).catch(() => {
      clearTimeout(timer);
      cached().then((hit) => {
        if (done) return;
        done = true;
        if (hit) resolve(hit);
        else if (req.mode === 'navigate') caches.match('./').then((r) => (r ? resolve(r) : reject(new Error('offline'))));
        else reject(new Error('offline'));
      });
    });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Fallback fonts Flutter downloads for scripts the app does not bundle (CJK, symbols).
  if (url.hostname === 'fonts.gstatic.com' || url.hostname === 'fonts.googleapis.com') {
    event.respondWith(caches.open(FONT_CACHE).then(async (cache) => {
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
      return res;
    }));
    return;
  }

  // Google sign-in and Drive always go to the network.
  if (url.origin !== self.location.origin) return;
  const rel = relPath(url);
  if (rel === null) return;

  // version.json is only ever read live (the page adds a cache-busting query).
  if (rel === 'version.json') return;

  if (req.mode === 'navigate' || ENTRY.has(rel)) {
    event.respondWith(networkFirst(req, req.mode === 'navigate' || rel === '' ? 'index.html' : rel));
    return;
  }

  // Other app files (CanvasKit, fonts, images): this release's cache, else the network.
  event.respondWith(caches.open(APP_CACHE).then((cache) => cache.match(req, { ignoreSearch: true }).then((hit) => {
    if (hit) return hit;
    return fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    });
  })));
});
