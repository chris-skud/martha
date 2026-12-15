// Martha's service worker: makes the installed app open instantly and keeps
// recipes you've already viewed readable offline (handy in a kitchen with bad wifi).
// Everything is network-first, so when you're online you always get the latest.
const CACHE = "martha-v1";
const SHELL = ["/", "/app.js", "/style.css", "/favicon-32.png", "/icon-192.png", "/manifest.webmanifest"];
// Only public, read-only recipe data is kept for offline use (never /api/me, which has your email).
const CACHEABLE_API = /^\/api\/(facets|recipes(\/[^/]+)?)$/;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res.ok && res.type === "basic") cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(request, { ignoreSearch: false })) || (fallbackUrl && (await cache.match(fallbackUrl)));
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const path = url.pathname;

  if (req.mode === "navigate") {
    // Sign-in and other server-handled pages always go to the network.
    if (path.startsWith("/auth/") || path === "/bookmarklet") return;
    return e.respondWith(networkFirst(req, "/"));
  }
  if (path.startsWith("/images/")) return e.respondWith(cacheFirst(req)); // photos never change
  if (path.startsWith("/api/")) {
    if (CACHEABLE_API.test(path)) return e.respondWith(networkFirst(req));
    return; // exports, backups, people, history: never cached
  }
  e.respondWith(networkFirst(req));
});
