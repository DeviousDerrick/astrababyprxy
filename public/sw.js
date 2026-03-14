/* ═══════════════════════════════════════════════════
   AstraBaby Prxy — Service Worker
   Intercepts fetch requests and routes them through
   the proxy so heavy JS sites work seamlessly.
═══════════════════════════════════════════════════ */

const CACHE_NAME = "astrababy-v1";
const STATIC_ASSETS = ["/", "/index.html"];

// ── Install: pre-cache shell ──────────────────────
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// ── Activate: clear old caches ────────────────────
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// ── Fetch: intercept and proxy ────────────────────
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Let same-origin proxy requests through normally
  if (url.pathname.startsWith("/proxy/") || url.pathname.startsWith("/go")) {
    return; // handled by server
  }

  // Cache-first for same-origin static assets
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request).then(
        (cached) => cached || fetch(event.request)
      )
    );
    return;
  }

  // For any cross-origin request that slips through (e.g. from injected scripts
  // inside a proxied page), route it through the proxy.
  event.respondWith(routeThroughProxy(event.request));
});

async function routeThroughProxy(request) {
  const targetURL = request.url;
  const encoded = btoa(targetURL).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const proxyURL = `${self.location.origin}/proxy/${encoded}`;

  try {
    // Try network first (good for dynamic content)
    const response = await fetch(proxyURL, {
      method: request.method,
      headers: { "Accept": request.headers.get("Accept") || "*/*" },
    });

    // Cache GET responses that are cacheable
    if (request.method === "GET" && response.ok) {
      const ct = response.headers.get("content-type") || "";
      const cacheable = ct.includes("javascript") || ct.includes("css") ||
                        ct.includes("font") || ct.includes("image");
      if (cacheable) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, response.clone());
      }
    }

    return response;
  } catch (err) {
    // Fallback to cache if available
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response("Network error — AstraBaby could not reach this resource.", {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
  }
}

// ── Message: skip waiting ─────────────────────────
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});
