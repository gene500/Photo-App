import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { API_CONTENT_SECURITY_POLICY } from "./security-headers";

/** The headers next.config.ts puts on a response for `path` (Next matches them against the path it has normalised once). */
const headersFor = async (path: string) => (await unstable_getResponseFromNextConfig({ url: `https://example.com${path}`, nextConfig })).headers;

it("does not advertise the framework in an X-Powered-By header", () => {
  expect(nextConfig.poweredByHeader).toBe(false);
});

it("turns the unused image optimizer off, so /_next/image cannot be made to fail (F21-42)", () => {
  expect(nextConfig.images?.unoptimized).toBe(true);
});

describe("a static CSP where the proxy does not run (F21-43)", () => {
  it.each(["/icons/nope", "/icons", "/fonts/a/b", "/fonts", "/_next/static", "/_next/image", "/_next/image/x"])("covers %s", async (path) => {
    const csp = (await headersFor(path)).get("content-security-policy") ?? "";
    const directives = csp.split("; ");
    expect(directives).toContain("default-src 'none'");
    expect(directives).toContain("frame-ancestors 'none'");
    expect(directives).toContain("base-uri 'none'");
    expect(directives).toContain("form-action 'none'");
    expect(directives).toContain("style-src 'self' 'unsafe-inline'"); // the 404 page keeps its looks
    expect(csp).not.toContain("script-src");
  });
  it.each(["/", "/login", "/icons-guide", "/fonts-we-love", "/s/abc", "/sw.js", "/_next/static/chunks/a.js"])("leaves %s to its own policy", async (path) => {
    expect((await headersFor(path)).get("content-security-policy")).toBeNull();
  });
});

describe("addresses nested under /_next/data stay locked down (F21-70)", () => {
  // What is left after Next normalises a doubly nested data URL once.
  it.each(["/_next/data/BUILD/api/trips.json", "/_next/data/BUILD/s/token.json", "/_next/data/BUILD/_next/data/BUILD/s/token.json.json"])(
    "gives %s the API policy and the share page's privacy headers",
    async (path) => {
      const h = await headersFor(path);
      expect(h.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
      expect(h.get("referrer-policy")).toBe("no-referrer");
      expect(h.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(h.get("cache-control")).toBeNull(); // Next warns that a custom one under /_next/ can break development
      expect(h.get("x-content-type-options")).toBe("nosniff");
    },
  );
  it("does not change ordinary pages or the API", async () => {
    expect((await headersFor("/trips/abc")).get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect((await headersFor("/api/trips")).get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect((await headersFor("/api/trips")).get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
  });
});

it("gives the client a build id (empty outside Vercel) for the service worker address", () => {
  expect(typeof nextConfig.env?.NEXT_PUBLIC_BUILD_ID).toBe("string");
});

describe("the login page keeps a return path (possibly an invite token) out of caches, indexes and Referer headers", () => {
  it("sends no-store, no-referrer and noindex for /login, /signup and /invite", async () => {
    for (const path of ["/login", "/signup", "/invite/abc"]) {
      const h = await headersFor(path);
      expect(h.get("cache-control")).toBe("private, no-store");
      expect(h.get("referrer-policy")).toBe("no-referrer");
      expect(h.get("x-robots-tag")).toBe("noindex, nofollow");
    }
  });
});
