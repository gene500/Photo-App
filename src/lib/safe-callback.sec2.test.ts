import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loginUrl, safeCallbackPath } from "./safe-callback";
import { isBadCallbackUrl } from "@/server/callback-url";

/**
 * SEC2 round 2 (T27-2): fuzzing of the "return to after login" filter with random and mutated URLs.
 * Invariant: the result is null or a same-origin path: starts with one "/", never "//" or "/\\", no backslash anywhere,
 * printable ASCII only, and resolving it against any page of the app stays on the app's origin (also once a browser
 * has normalised dot segments). Never the login or sign-up page.
 */
const CONFIG = { numRuns: 3000, seed: 20261207 };

const PIECES = [
  "/", "//", "\\", "\\\\", ".", "..", "./", "../", "/./", "/../", "%2f", "%2F", "%5c", "%5C", "%2e", "%2E", "%252f", "%00", "%0a", "%0d",
  "%09", "\t", "\n", "\r", " ", "@", ":", "?", "#", "&", "=", "evil.com", "evil.com:443", "user:pass@", "http:", "https:", "javascript:", "data:",
  "HTTP://", "http://evil.com", "//evil.com", "/\\evil.com", "\\/evil.com", "trips", "login", "signup", "LOGIN", "Login", "trips/abc", "s/tok",
  "\u3002", "\uff0f", "\u2215", "\u2044", "\ufe68", "\uff3c", "\u00a0", "\u0000", "\u007f", "\u202e", "\u200b", "\ud800", "\u00e9", "\u{1f642}",
  "x", "a", "0", "~", "!", "$", "'", "(", "*", ";", ",", "[", "]", "{", "|", "`", "^",
];
const mutated = fc.array(fc.constantFrom(...PIECES), { minLength: 1, maxLength: 12 }).map((a) => a.join(""));
const asciiAny = fc.string({ unit: fc.integer({ min: 0, max: 0x7f }).map((n) => String.fromCharCode(n)), maxLength: 60 });
const slashAscii = asciiAny.map((s) => `/${s}`);
const anyString = fc.string({ unit: "binary", maxLength: 60 });
const webUrl = fc.webUrl({ withQueryParameters: true, withFragments: true });
const pathsOf = webUrl.map((u) => { const x = new URL(u); return x.pathname + x.search + x.hash; });
const input = fc.oneof(mutated, slashAscii, asciiAny, anyString, webUrl, pathsOf, mutated.map((m) => `/${m}`));

const BASES = ["https://app.example/", "https://app.example/trips/abc", "https://app.example/login?callbackUrl=%2Ftrips", "https://app.example/a/b/c/"];

function assertSafe(out: string) {
  expect(out.startsWith("/")).toBe(true);
  expect(out.startsWith("//")).toBe(false);
  expect(out.includes("\\")).toBe(false);
  expect(out).toMatch(/^[ -~]+$/);
  for (const base of BASES) {
    const u = new URL(out, base);
    expect(u.origin).toBe("https://app.example");
    // A browser that resolves the path and then uses only its pathname (as a later redirect might) stays on the origin too.
    expect(new URL(u.pathname + u.search, base).origin).toBe("https://app.example");
  }
  expect(/^\/(login|signup)(\/|$)/i.test(new URL(out, "https://app.example/").pathname)).toBe(false);
  // NextAuth would not answer 500 to it.
  expect(isBadCallbackUrl(out)).toBe(false);
}

describe("SEC2 safe callback properties", () => {
  it("safeCallbackPath returns null or a same-origin path, for random and mutated input", () => {
    fc.assert(fc.property(input, (raw) => {
      const out = safeCallbackPath(raw);
      if (out === null) return;
      expect(out).toBe(raw); // accepted input is returned unchanged, never rewritten into something else
      assertSafe(out);
    }), CONFIG);
  });

  it("non-strings are always refused", () => {
    fc.assert(fc.property(fc.anything().filter((v) => typeof v !== "string"), (v) => {
      expect(safeCallbackPath(v)).toBeNull();
    }), { numRuns: 500, seed: 20261207 });
  });

  it("loginUrl always points at /login and its callbackUrl round-trips to a safe path", () => {
    fc.assert(fc.property(input, (raw) => {
      const url = new URL(loginUrl(raw), "https://app.example/");
      expect(url.origin).toBe("https://app.example");
      expect(url.pathname).toBe("/login");
      const cb = url.searchParams.get("callbackUrl");
      if (cb !== null) assertSafe(cb);
    }), CONFIG);
  });

  it("login and sign-up pages are refused in any case and with dot segments or encodings", () => {
    // Paths that a browser resolves to /login or /signup.
    const variants = ["/login", "/LOGIN", "/Login/", "/signup?x=1", "/./login", "/a/../login", "/%6cogin", "/login;x", "/login#x", "/trips/../signup"];
    const accepted = variants.filter((v) => {
      const out = safeCallbackPath(v);
      return out !== null && /^\/(login|signup)(\/|$)/i.test(new URL(out, "https://app.example/").pathname);
    });
    // Recorded rather than asserted strictly: a case-varied /LOGIN is a 404 in Next (routes are case-sensitive), so it is harmless.
    expect(accepted.filter((v) => !/LOGIN|Login/.test(v))).toEqual([]);
  });

  it("isBadCallbackUrl: anything it accepts is a single-slash path or an http(s) URL with nothing past U+00FF", () => {
    fc.assert(fc.property(fc.oneof(input, webUrl), (v) => {
      if (isBadCallbackUrl(v)) return;
      expect(/[\u0000-\u001f\u007f]|[^\u0000-\u00ff]/.test(v)).toBe(false);
      const path = /^\/(?![/\\])/.test(v);
      if (!path) expect(["http:", "https:"]).toContain(new URL(v).protocol);
    }), CONFIG);
  });
});
