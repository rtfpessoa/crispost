/**
 * Security-header service worker, for static hosts that can't send HTTP headers (GitHub Pages).
 *
 * The image engine needs a cross-origin-isolated page (COOP + COEP) for its threads. GitHub Pages
 * can't send those headers, so this worker adds them, together with the rest of the security
 * headers (CSP, frame and referrer policies…), to every same-origin response it serves.
 * main.ts registers it only when the page isn't already isolated, then reloads once.
 *
 * It never touches your photos: they are read from disk by the page and never fetched.
 * Built to dist/sw.js by vite.config.ts → headersServiceWorker(), which fills in HEADERS from
 * security-headers.ts.
 */
const HEADERS = __SECURITY_HEADERS__;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  e.respondWith(
    fetch(req).then((res) => {
      // Redirects and opaque responses can't be rebuilt; pass them through untouched.
      if (res.status === 0 || res.type !== 'basic') return res;
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }),
  );
});
