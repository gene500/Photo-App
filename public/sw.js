// Minimal service worker: it only makes the static /offline page (and the static assets it needs) available
// without a network. It deliberately does NOT cache API responses or any page that can show a user's data:
//   - /api/* and /s/* (share links) are never touched; the browser handles them as if there were no worker.
//   - Navigations go to the network as normal; only if the network fails is the cached /offline page shown.
//   - Only the /offline shell, /_next/static/* assets, /icons/* and the PDF fonts (/fonts/*.ttf) are ever written to the cache.
// Only caches whose name starts with the prefix are ever deleted; bump the version suffix to drop older shells.
const CACHE_PREFIX = "rtpp-offline-";
const CACHE = CACHE_PREFIX + "v3";
const OFFLINE_URL = "/offline";
// Dev builds reuse asset names between edits, so only production builds answer assets from the cache first.
const IS_DEV = new URL(self.location.href).searchParams.has("dev");
const MAX_STATIC_ENTRIES = 200;
// A new build registers a new worker address (see ServiceWorkerRegister), which installs and fetches the shell; otherwise
// a stored shell is good for this long, and a stored font for a day before a changed file is looked for.
const SHELL_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const FONT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// When a copy was stored, kept as a header on the cached copy itself so it survives worker restarts.
const STAMP = "x-rtpp-cached-at";

const isStaticAsset = (path) => path.startsWith("/_next/static/") || path.startsWith("/icons/");

const isFont = (path) => path.startsWith("/fonts/") && path.endsWith(".ttf");
// Only a real font body is stored: a 200 HTML page (or any text) in its place must never be cached.
const isFontResponse = (res) => res.ok && res.status === 200 && res.type !== "opaque" && !/text\/|html|json/i.test(res.headers.get("content-type") ?? "");

// Caching is best effort: a failed write (quota, eviction) must never break the live response.
const quietly = (promise) => Promise.resolve(promise).catch(() => {});

const stamped = (res) => {
  const headers = new Headers(res.headers);
  headers.set(STAMP, String(Date.now()));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};
// False for no copy, an unstamped one, or a stamp from the future (the clock moved).
const isFresh = (res, maxAgeMs) => {
  const at = Number(res?.headers.get(STAMP));
  const age = Date.now() - at;
  return at > 0 && age >= 0 && age <= maxAgeMs;
};

// Fetches and stores the /offline shell. Throws if the shell is unavailable.
async function precacheShell(cache) {
  const res = await fetch(OFFLINE_URL, { credentials: "omit" });
  if (!res.ok || res.redirected) throw new Error("offline page unavailable");
  await storeShell(cache, res);
}

// Stores a /offline response plus the assets it references, then trims old build assets. A shell with a missing asset
// cannot render offline, so it never replaces one already stored (whose assets are then not trimmed either). It is only
// stored when there is nothing else, and left unstamped: either way it is fetched again at the next chance.
async function storeShell(cache, res) {
  const html = await res.clone().text();
  // The assets the shell references, so it can render without a network.
  const assets = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/_next\/static\/[^"#]+)/g)) assets.add(m[1]);
  // Hashed assets never change, so only the ones not already stored are downloaded (a visit used to re-fetch the whole shell).
  const stored = await Promise.all(
    [...assets].map(async (a) => !!(await cache.match(a)) || cache.add(a).then(() => true, () => false)),
  );
  const complete = stored.every(Boolean);
  if (!complete && (await cache.match(OFFLINE_URL))) return;
  await cache.put(OFFLINE_URL, complete ? stamped(res) : res);
  await pruneStatic(cache, assets);
}

// Keeps at most MAX_STATIC_ENTRIES /_next/static entries: the current shell's assets stay, the oldest others go first.
async function pruneStatic(cache, keep) {
  const entries = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith("/_next/static/"));
  let excess = entries.length - MAX_STATIC_ENTRIES;
  for (const r of entries) {
    if (excess <= 0) break;
    if (keep.has(new URL(r.url).pathname)) continue;
    await cache.delete(r);
    excess--;
  }
}

// The shell's asset URLs change with every deploy, so on activate and on online navigations it is refreshed in the
// background if the stored copy is missing or old.
let refreshing = null;
function refreshShellIfStale() {
  refreshing ??= quietly(
    (async () => {
      const cache = await caches.open(CACHE);
      if (!isFresh(await cache.match(OFFLINE_URL), SHELL_MAX_AGE_MS)) await precacheShell(cache);
    })(),
  ).then(() => {
    refreshing = null;
  });
  return refreshing;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await precacheShell(await caches.open(CACHE));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith(CACHE_PREFIX) && key !== CACHE) await caches.delete(key);
      await self.clients.claim();
      await refreshShellIfStale();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path.startsWith("/api/") || path.startsWith("/s/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (path === OFFLINE_URL) {
            // Visiting the shell itself refreshes the cached shell (its asset URLs change between deploys); no other page is stored.
            if (res.ok && !res.redirected) {
              const copy = res.clone();
              event.waitUntil(quietly(caches.open(CACHE).then((cache) => storeShell(cache, copy))));
            }
          } else if (res.ok) {
            event.waitUntil(refreshShellIfStale());
          }
          return res;
        })
        .catch(async () => (await caches.match(OFFLINE_URL)) ?? Response.error()),
    );
    return;
  }

  if (!IS_DEV && path.startsWith("/_next/static/")) {
    // Content-hashed, so a cached copy is always current: answer from the cache and only go to the network on a miss.
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then(
        (hit) =>
          hit ??
          fetch(request).then((res) => {
            if (res.ok && res.type !== "opaque") {
              const copy = res.clone();
              event.waitUntil(quietly(caches.open(CACHE).then((cache) => cache.put(request, copy))));
            }
            return res;
          }),
      ),
    );
    return;
  }

  if (isFont(path)) {
    // PDF fonts (large, rarely change): answer from the cache when stored, and only when that copy is over a day old look
    // for a changed file in the background. The first fetch is stored so a later offline PDF still gets its Unicode text.
    // pdf-fonts.ts still validates every file it receives.
    event.respondWith(
      caches.match(request).then((hit) => {
        if (hit && isFresh(hit, FONT_MAX_AGE_MS)) return hit;
        const network = fetch(request).then((res) => {
          if (isFontResponse(res)) {
            const copy = stamped(res.clone());
            event.waitUntil(quietly(caches.open(CACHE).then((cache) => cache.put(request, copy))));
          }
          return res;
        });
        if (!hit) return network;
        event.waitUntil(quietly(network));
        return hit;
      }),
    );
    return;
  }

  if (path === OFFLINE_URL || isStaticAsset(path)) {
    // Network first (the shell changes between deploys), cache as the fallback.
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok && res.type !== "opaque") {
            const copy = res.clone();
            event.waitUntil(quietly(caches.open(CACHE).then((cache) => cache.put(request, copy))));
          }
          return res;
        })
        .catch(async () => (await caches.match(request, { ignoreSearch: isStaticAsset(path) })) ?? Response.error()),
    );
  }
});
