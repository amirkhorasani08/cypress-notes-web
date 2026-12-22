// Cypress Notes service worker: keeps the app usable offline.
// tool/web_postbuild.py fills in the version and the list of files after `flutter build web`.
const VERSION = "1c8a0f0bbc979340";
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
"assets/fonts/MaterialIcons-Regular.otf",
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

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((p) => new Request(p, { cache: 'reload' }))))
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

  // Pages: network first (to pick up new versions), the cached app when offline.
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(APP_CACHE).then((c) => c.put('index.html', copy));
      return res;
    }).catch(() => caches.match('index.html', { ignoreSearch: true })
      .then((r) => r || caches.match('./'))));
    return;
  }

  // App files: from the cache, else the network (and keep a copy).
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => {
    if (hit) return hit;
    return fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(APP_CACHE).then((c) => c.put(req, copy));
      }
      return res;
    });
  }));
});
