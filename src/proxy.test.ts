import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { API_CONTENT_SECURITY_POLICY } from "@/lib/security-headers";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { config, hasBadPercentEncoding, proxy } from "./proxy";

const req = (path = "/s/abc", headers: Record<string, string> = {}) => new NextRequest(`http://localhost${path}`, { headers });

describe("proxy: public share page render limit", () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = "";
    vi.stubEnv("TRUST_PROXY_HEADERS", "1");
    clearAllLimits();
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.unstubAllEnvs();
  });

  it("runs on pages but not on the API or build assets", () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/login", "/trips/abc", "/s/abc", "/offline", "/privacy", "/apiary", "/icons-guide", "/fonts-we-love"]) expect(re.test(path), path).toBe(true);
    for (const path of ["/_next/static/chunks/a.js", "/_next/image"]) expect(re.test(path), path).toBe(false);
    // The API is not buffered by the proxy: its first matcher skips it, so 401 / 413 still come from the headers alone.
    for (const path of ["/api/optimize", "/api", "/api/trips/abc/stops", "/api/stops/x/photo"]) expect(re.test(path), path).toBe(false);
  });

  it("matches API paths only when they hold a percent sign (for the bad-encoding check)", () => {
    const re = new RegExp("^/api/(.*%.*)$"); // what `/api/:rest(.*%.*)` compiles to (checked against next/dist/compiled/path-to-regexp)
    expect(config.matcher[1]).toBe("/api/:rest(.*%.*)");
    for (const path of ["/api/trips/%", "/api/trips/%E0%A4%A", "/api/x%41"]) expect(re.test(path), path).toBe(true);
    for (const path of ["/api/trips", "/api/trips/abc/stops", "/api", "/login"]) expect(re.test(path), path).toBe(false);
  });

  it("skips the public files, so only pages and share links reach the proxy", () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    const publicFiles = ["/icons/icon-192.png", "/fonts/NotoSans-Bold.ttf", "/manifest.webmanifest", "/sw.js", "/favicon.ico"];
    for (const path of publicFiles) expect(re.test(path), path).toBe(false);
    // Every file actually in /public is covered (except /.well-known/, which the proxy deliberately still sees: it lets it through).
    const onDisk = readdirSync("public", { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `/${relative("public", join(e.parentPath, e.name))}`);
    for (const path of onDisk.filter((p) => !p.endsWith("OFL.txt") && !p.startsWith("/.well-known/"))) expect(re.test(path), path).toBe(false);
  });

  it("lets requests through up to the limit, then answers 429 with Retry-After, noindex and no-store", async () => {
    const h = { "x-forwarded-for": "203.0.113.5" };
    for (let i = 0; i < POLICIES["share-view"].limit; i++) expect((await proxy(req("/s/abc", h))).status).toBe(200);
    const res = await proxy(req("/s/abc", h));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Robots-Tag")).toContain("noindex");
    // Another address is unaffected.
    expect((await proxy(req("/s/abc", { "x-forwarded-for": "198.51.100.7" }))).status).toBe(200);
  });
});

describe("proxy: Content-Security-Policy nonce", () => {
  const nonceOf = (res: Response) => /'nonce-([^']+)'/.exec(res.headers.get("content-security-policy") ?? "")?.[1];

  it("gives every page a fresh nonce in a script policy without unsafe-inline", async () => {
    const a = await proxy(req("/login"));
    const b = await proxy(req("/login"));
    expect(nonceOf(a)).toBeTruthy();
    expect(nonceOf(a)).not.toBe(nonceOf(b));
    const script = (a.headers.get("content-security-policy") ?? "").split("; ").find((d) => d.startsWith("script-src"))!;
    expect(script).toContain("'strict-dynamic'");
    expect(script).not.toContain("unsafe-inline");
  });

  it("hands the nonce and policy to the render through the request headers", async () => {
    const res = await proxy(req("/login"));
    expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonceOf(res));
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(res.headers.get("content-security-policy"));
  });

  it("the share-page limit still applies alongside the nonce", async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    vi.stubEnv("TRUST_PROXY_HEADERS", "1");
    clearAllLimits();
    const h = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i <= POLICIES["share-view"].limit; i++) await proxy(req("/s/abc", h));
    expect((await proxy(req("/s/abc", h))).status).toBe(429);
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.unstubAllEnvs();
  });
});

describe("proxy: malformed URLs", () => {
  it("answers 400 JSON for bad percent-encoding under /api and plain 400 elsewhere", async () => {
    for (const path of ["/api/trips/%", "/api/stops/%E0%A4%A", "/api/uploads/%FF"]) {
      const res = await proxy(req(path));
      expect(res.status, path).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "Invalid URL" });
    }
    for (const path of ["/s/%E0%A4%A", "/trips/%E0%A4%A", "/%"]) {
      const res = await proxy(req(path));
      expect(res.status, path).toBe(400);
      expect(res.headers.get("content-type")).toContain("text/plain");
    }
  });

  it("lets well-formed encodings through, and does not add a page CSP to the API", async () => {
    expect((await proxy(req("/trips/caf%C3%A9"))).status).toBe(200);
    const api = await proxy(req("/api/trips/a%20b"));
    expect(api.status).toBe(200);
    expect(api.headers.get("content-security-policy")).toBeNull();
    expect(hasBadPercentEncoding("/a%2Fb")).toBe(false);
    expect(hasBadPercentEncoding("/a%zz")).toBe(true);
  });
});

describe("proxy: upgrade-insecure-requests", () => {
  afterEach(() => vi.unstubAllEnvs());
  const csp = async (url: string, headers: Record<string, string> = {}) =>
    (await proxy(new NextRequest(url, { headers }))).headers.get("content-security-policy") ?? "";

  it("is added in production over https only", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await csp("https://example.com/login")).toContain("upgrade-insecure-requests");
    expect(await csp("http://localhost/login", { "x-forwarded-proto": "https" })).toContain("upgrade-insecure-requests");
    expect(await csp("http://localhost/login")).not.toContain("upgrade-insecure-requests");
    vi.stubEnv("NODE_ENV", "development");
    expect(await csp("https://example.com/login")).not.toContain("upgrade-insecure-requests");
  });
});

describe("proxy: bad percent-encoding and cache headers", () => {
  it("answers 400 JSON with no-store under /api and text with no-store elsewhere", async () => {
    const api = await proxy(req("/api/trips/%"));
    expect(api.status).toBe(400);
    expect(api.headers.get("Cache-Control")).toBe("private, no-store");
    expect(api.headers.get("content-type")).toContain("application/json");
    const page = await proxy(req("/s/%E0%A4%A"));
    expect(page.status).toBe(400);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect(page.headers.get("content-type")).toContain("text/plain");
  });
  it("lets a good-encoding API path through without a CSP (the API has its own)", async () => {
    const res = await proxy(req("/api/trips/%41"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBeNull();
  });
});

describe("proxy: a callback-url cookie NextAuth cannot use (F21-32)", () => {
  // NextAuth answers 500 to every session read (so every page and API route) while a browser holds such a cookie.
  const NAMES = ["next-auth.callback-url", "__Secure-next-auth.callback-url"];
  const withCookie = (path: string, cookie: string) => new NextRequest(`http://localhost${path}`, { headers: { cookie } });

  it.each(NAMES.flatMap((name) => ["/login", "/trips", "/api/trips", "/api/auth/session"].map((path) => [name, path])))(
    "removes a bad %s on %s, from the request and from the browser",
    (name, path) => {
      const res = proxy(withCookie(path, `a=1; ${name}=garbage; b=2`));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-middleware-override-headers")).toContain("cookie");
      expect(res.headers.get("x-middleware-request-cookie")).toBe("a=1; b=2");
      const set = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=;`))!;
      expect(set).toContain("Expires=Thu, 01 Jan 1970");
      expect(set).toContain("Path=/");
      // A browser ignores a __Secure- cookie header without Secure, so the removal needs it too.
      expect(/; Secure/i.test(set)).toBe(name.startsWith("__Secure-"));
    },
  );

  it.each(["blob%3Ahttp%3A%2F%2Flocalhost%2Fx", "%2F%0Aforged", "%2F%E2%82%AC", "http%3A%2F%2F%5B", "javascript%3Aalert(1)"])("removes the value %s", (value) => {
    const res = proxy(withCookie("/login", `next-auth.callback-url=${value}`));
    expect(res.headers.get("x-middleware-request-cookie")).toBe("");
  });

  it.each(["http%3A%2F%2Flocalhost%3A3000", "https%3A%2F%2Fexample.com%2Ftrips", "%2Ftrips"])("keeps the usable value %s", (value) => {
    for (const path of ["/login", "/api/trips"]) {
      const res = proxy(withCookie(path, `next-auth.callback-url=${value}`));
      expect(res.headers.getSetCookie()).toEqual([]);
      if (path === "/login") expect(res.headers.get("x-middleware-request-cookie")).toBe(`next-auth.callback-url=${value}`);
      else expect(res.headers.get("x-middleware-override-headers")).toBeNull();
    }
  });

  const runs = (path: string, cookies: Record<string, string> = {}) =>
    unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}`, cookies, nextConfig: {} });

  it.each(NAMES)("runs on API paths only for a browser whose %s looks wrong", (name) => {
    for (const path of ["/api/trips", "/api/auth/session", "/api/stops/x/photo"]) {
      expect(runs(path, { [name]: "garbage" }), path).toBe(true);
      expect(runs(path, { [name]: "blob:http://localhost/x" }), path).toBe(true);
      // Everyone else's API requests still skip the proxy, so their bodies are not buffered.
      expect(runs(path), path).toBe(false);
      for (const good of ["http://localhost:3000", "https://photo-app.example.app/trips?x=1"]) expect(runs(path, { [name]: good }), good).toBe(false);
    }
  });
});

describe("proxy: pages only answer reads (F21-44)", () => {
  const send = (method: string, path: string, headers: Record<string, string> = {}) => proxy(new NextRequest(`http://localhost${path}`, { method, headers }));
  const FORM = "application/x-www-form-urlencoded";

  it.each(["PUT", "DELETE", "PATCH", "POST"])("answers %s on a page with 405 and Allow", async (method) => {
    for (const path of ["/", "/login", "/trips/abc", "/s/abc", "/nope"]) {
      const res = send(method, path);
      expect(res.status, path).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(res.headers.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
      expect(res.headers.get("x-middleware-next")).toBeNull();
    }
  });

  it("answers multipart, plain and Server Action posts with 405, before Next tries to read them", () => {
    expect(send("POST", "/login", { "content-type": "multipart/form-data; boundary=x" }).status).toBe(405);
    expect(send("POST", "/login", { "content-type": "text/plain" }).status).toBe(405);
    expect(send("POST", "/login", { "next-action": "abc" }).status).toBe(405);
    expect(send("POST", "/login", { "next-action": "abc", "content-type": FORM }).status).toBe(405);
    expect(send("PUT", "/login", { "content-type": FORM }).status).toBe(405);
  });

  it("still renders the page for GET, HEAD, OPTIONS and a form submitted before the page's script was ready", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) expect(send(method, "/login").status, method).toBe(200);
    // The sign-in, sign-up and sign-out forms are method="post": without their script the browser posts them to the page.
    for (const type of [FORM, `${FORM};charset=UTF-8`]) {
      const res = send("POST", "/login", { "content-type": type });
      expect(res.status, type).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("'nonce-");
    }
  });

  it("leaves the API, and the framework's and host's own addresses, alone", () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      for (const path of ["/api/trips/%41", "/__nextjs_original-stack-frames", "/_next/mcp", "/_vercel/insights/event", "/.well-known/x"]) {
        expect(send(method, path).status, `${method} ${path}`).toBe(200);
      }
    }
  });

  it("does not count a refused request against the share-page limit", () => {
    process.env.RATE_LIMIT_DISABLED = "";
    vi.stubEnv("TRUST_PROXY_HEADERS", "1");
    clearAllLimits();
    const h = { "x-forwarded-for": "203.0.113.44" };
    for (let i = 0; i <= POLICIES["share-view"].limit; i++) expect(send("DELETE", "/s/abc", h).status).toBe(405);
    expect(send("GET", "/s/abc", h).status).toBe(200);
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.unstubAllEnvs();
  });
});

describe("proxy: Next's internal error page is not an address (F21-71)", () => {
  it.each(["/_global-error", "/_global-error/", "/_global-error.rsc", "/_global-error?x=1"])("answers 404, not cached, for %s", async (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}`, nextConfig: {} })).toBe(true);
    for (const method of ["GET", "HEAD", "POST"]) {
      const res = proxy(new NextRequest(`http://localhost${path}`, { method }));
      expect(res.status, method).toBe(404);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
    }
  });

  it("leaves other pages with a similar name alone", () => {
    expect(proxy(req("/_global-errors")).status).toBe(200);
    expect(proxy(req("/trips/_global-error")).status).toBe(200);
  });
});

describe("proxy: no /_next/data address is left after Next's own unwrapping (SEC-A-1)", () => {
  // Next takes one /_next/data/<build>/….json level off before the proxy runs, so a doubly nested address reaches it as a data address.
  const nested = ["/_next/data/BUILD/_next/data/BUILD/s/token.json.json", "/_next/data/BUILD/_next/data/BUILD/login.json.json", "/_next/data/BUILD/_next/data/BUILD/s/token.json"];

  it.each(nested)("answers 404, not cached, for %s", (path) => {
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      const res = proxy(new NextRequest(`http://localhost${path}`, { method }));
      expect(res.status, method).toBe(404);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
    }
  });

  it("still treats the once-wrapped address of a page as that page", () => {
    expect(proxy(req("/_next/data/BUILD/s/token.json")).status).toBe(200);
  });
});
