import { NextResponse, type NextRequest, type ProxyConfig } from "next/server";
import { API_CONTENT_SECURITY_POLICY, contentSecurityPolicy } from "@/lib/security-headers";
import { isBadCallbackUrl } from "@/server/callback-url";
import { clientIp, hit, POLICIES } from "@/server/rate-limit";

/**
 * Runs before every page request (not build assets or the image optimizer). The API is NOT matched, except for paths that hold a
 * `%`, where it rejects broken percent-encoding, and for a browser with an odd callback-url cookie (below).
 * Reason: Next buffers a request body (up to 10 MB, then logs a warning) before the proxy answers, so matching the whole
 * API would hold every upload and POST until its body had fully arrived and lose the early 401 / 413 the routes give
 * from the headers alone. Real API paths are plain ids and never contain `%`.
 * On pages:
 * 0. Pages only answer reads: other methods get 405 (see isRefusedPageMethod), and Next's internal /_global-error gets 404.
 *    Next would otherwise render the page for a PUT or DELETE, log a stack for a stray upload, or answer 500.
 *    A path that still starts with /_next/data/ gets 404 too: Next has already taken one such level off before the proxy
 *    runs and the app has no Pages Router, so it is only a nested address trying to get past the checks below.
 * 1. The public share page /s/[token] is rendered (and queries the database) on every hit, with no login. This caps the
 *    renders per client address; the limit is generous so only a flood reaches it. It runs here, not in the page, so the
 *    answer can be a real 429. In-memory per instance, like the other cheap limits (see src/server/rate-limit.ts).
 * 2. It gives the page a Content-Security-Policy with a fresh nonce, so no inline script runs unless it carries that nonce
 *    (Next adds it to its own scripts from the request's CSP header; the root layout reads `x-nonce` for the theme script).
 *    Pages must therefore render per request: the root layout reads the nonce, which makes every page dynamic.
 * On pages and on those API requests it also removes a NextAuth callback-url cookie that NextAuth would answer 500 to on
 * every session read, which would break the whole site for that browser (it cannot even sign out; the cookie is HttpOnly).
 */
const isApiPath = (p: string) => p === "/api" || p.startsWith("/api/");

/** True when the path has a % not followed by two hex digits, or escapes that do not decode to valid UTF-8. */
export function hasBadPercentEncoding(pathname: string): boolean {
  try {
    decodeURIComponent(pathname);
    return false;
  } catch {
    return true;
  }
}

const READ_METHODS = ["GET", "HEAD", "OPTIONS"];

/** Addresses that belong to the framework (dev tools), the host or a standard, not to a page of ours: their methods are their own. */
const NOT_OUR_PAGES = ["/_next/", "/__nextjs", "/_vercel/", "/.well-known/"];

/**
 * Whether a request to a page uses a method pages do not answer. A url-encoded POST is let through (Next renders the page):
 * the sign-in, sign-up and sign-out forms are method="post" so that, sent before their script is ready, a password stays out
 * of the address bar. A Server Action call is refused, as the app has none.
 */
function isRefusedPageMethod(req: NextRequest): boolean {
  if (READ_METHODS.includes(req.method)) return false;
  if (NOT_OUR_PAGES.some((prefix) => req.nextUrl.pathname.startsWith(prefix))) return false;
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return !(req.method === "POST" && type === "application/x-www-form-urlencoded" && !req.headers.has("next-action"));
}

/** A short plain-text answer given instead of a page. */
const refuse = (message: string, status: number, headers: Record<string, string> = {}) =>
  new NextResponse(message, {
    status,
    headers: {
      ...headers,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Security-Policy": API_CONTENT_SECURITY_POLICY,
      "Cache-Control": "private, no-store",
    },
  });

/** NextAuth's callback-url cookie: the plain name over http, the __Secure- one over https. */
const CALLBACK_COOKIES = ["next-auth.callback-url", "__Secure-next-auth.callback-url"];

/** Takes unusable callback-url cookies off the request (so the app never sees them) and returns their names. */
function dropBadCallbackCookies(req: NextRequest): string[] {
  const bad = CALLBACK_COOKIES.filter((name) => {
    const value = req.cookies.get(name)?.value;
    return Boolean(value) && isBadCallbackUrl(value);
  });
  for (const name of bad) req.cookies.delete(name);
  return bad;
}

/** Tells the browser to forget those cookies too. */
function expireCookies(res: NextResponse, names: string[]): NextResponse {
  for (const name of names) {
    res.cookies.set(name, "", { path: "/", expires: new Date(0), httpOnly: true, sameSite: "lax", secure: name.startsWith("__Secure-") });
  }
  return res;
}

export function proxy(req: NextRequest) {
  // A path with broken percent-encoding (/api/trips/%, /s/%E0%A4%A) would reach Next's param decoding and end as a 500 in
  // production. Answer 400 here instead (JSON under /api).
  if (hasBadPercentEncoding(new URL(req.url).pathname)) {
    return isApiPath(req.nextUrl.pathname)
      ? Response.json({ error: "Invalid URL" }, { status: 400, headers: { "Cache-Control": "private, no-store" } })
      : new NextResponse("Invalid URL", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store" } });
  }
  // The API has its own locked-down CSP (next.config.ts) and needs no nonce.
  if (isApiPath(req.nextUrl.pathname)) {
    const dropped = dropBadCallbackCookies(req);
    if (dropped.length === 0) return NextResponse.next();
    return expireCookies(NextResponse.next({ request: { headers: new Headers(req.headers) } }), dropped);
  }
  if (/^\/_global-error(?:[./]|$)/.test(req.nextUrl.pathname) || req.nextUrl.pathname.startsWith("/_next/data/")) return refuse("Not found", 404);
  if (isRefusedPageMethod(req)) return refuse("Method not allowed", 405, { Allow: "GET, HEAD" });
  if (req.nextUrl.pathname.startsWith("/s/")) {
    const r = hit("share-view", clientIp(req.headers));
    if (!r.ok) {
      return new NextResponse(POLICIES["share-view"].message, {
        status: 429,
        headers: {
          "Retry-After": String(r.retryAfter),
          "Cache-Control": "private, no-store",
          "X-Robots-Tag": "noindex, nofollow",
          "Referrer-Policy": "no-referrer",
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    }
  }
  const dropped = dropBadCallbackCookies(req); // before the headers are copied below
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const https = req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  const csp = contentSecurityPolicy(process.env.NODE_ENV !== "production", nonce, process.env.NODE_ENV === "production" && https);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set("Content-Security-Policy", csp);
  return expireCookies(res, dropped);
}

export const config = {
  // 1. Pages: not the API, build assets, the image optimizer, or the public files (icons, fonts, manifest, service worker,
  //    favicon and the other static files). Prefetches are not excluded: a header the client controls must not be able to skip
  //    the share-page limit. The segment match is exact (`api/` or `api` alone), so a page such as /apiary or /icons-guide still
  //    gets the CSP. The API's own headers are in next.config.ts.
  // 2. API paths containing a `%`, only for the bad-encoding check above (see the comment at the top of this file).
  // 3. Any API path, but only from a browser whose callback-url cookie does not look like an ordinary http(s) address
  //    (NextAuth always writes one), so everyone else's request bodies are still not buffered. One entry per cookie name;
  //    the values are written out because Next reads this object at build time.
  matcher: [
    "/((?!(?:_next/static|_next/image|icons|fonts|api)(?:/|$)|(?:manifest\\.webmanifest|sw\\.js|favicon\\.ico)$).*)",
    "/api/:rest(.*%.*)",
    {
      source: "/api/:path*",
      has: [{ type: "cookie", key: "next-auth.callback-url" }],
      missing: [{ type: "cookie", key: "next-auth.callback-url", value: "https?://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[!-~]*)?" }],
    },
    {
      source: "/api/:path*",
      has: [{ type: "cookie", key: "__Secure-next-auth.callback-url" }],
      missing: [{ type: "cookie", key: "__Secure-next-auth.callback-url", value: "https?://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[!-~]*)?" }],
    },
  ],
} satisfies ProxyConfig;
