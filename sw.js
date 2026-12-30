// Bump VERSION whenever any file changes, so installed apps update.
const VERSION = 'paperkit-v3';
const fonts = ['LiberationSans', 'LiberationSerif', 'LiberationMono', 'Carlito', 'Caladea'].flatMap((f) =>
  ['Regular', 'Bold', 'Italic', 'BoldItalic'].map((v) => `fonts/${f}-${v}.ttf`));
const ASSETS = ['./', 'index.html', 'style.css', 'app.js', 'ui.js', 'library.js', 'engine.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'fonts/ui.woff2', 'vendor/mupdf.js', 'vendor/mupdf-wasm.js',
  'vendor/mupdf-wasm.wasm', 'vendor/pdf-lib.esm.min.js', 'vendor/fontkit.umd.min.js', ...fonts];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('paperkit-v') && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const file = (await e.request.formData()).get('file');
      if (file) {
        const cache = await caches.open('paperkit-share');
        await cache.put('shared-file', new Response(file, {
          headers: { 'content-type': file.type || 'application/pdf', 'x-name': encodeURIComponent(file.name) },
        }));
      }
      return Response.redirect('./?shared', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async (c) =>
    (await c.match(e.request, { ignoreSearch: true })) || fetch(e.request)));
});
