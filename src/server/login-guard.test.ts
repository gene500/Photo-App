import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/api/auth/[...nextauth]/route";
import { loginEmailKey } from "./auth";
import { authGetRefusal, guardAuthPost, sanitizeAuthRequest } from "./login-guard";
import { clearAllLimits, hit } from "./rate-limit";

const login = (email: string, headers: Record<string, string> = {}, path = "/api/auth/callback/credentials") =>
  new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ email, password: "x", csrfToken: "t" }),
  });

describe("guardAuthPost", () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
  });

  it("lets a normal login through, and does not consume the body", async () => {
    const req = login("a@b.c");
    expect(await guardAuthPost(req)).toBeNull();
    expect(await req.formData()).toBeTruthy();
  });

  it("refuses cross-site posts", async () => {
    const res = await guardAuthPost(login("a@b.c", { origin: "https://evil.example" }));
    expect(res?.status).toBe(403);
  });

  it("answers 429 + Retry-After + a RateLimited error url after too many attempts from one IP", async () => {
    const ip = { "x-forwarded-for": "203.0.113.50" };
    for (let i = 0; i < 30; i++) expect(await guardAuthPost(login(`u${i}@b.c`, ip))).toBeNull();
    const res = await guardAuthPost(login("late@b.c", ip));
    expect(res?.status).toBe(429);
    expect(Number(res?.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await res!.json()).url).toContain("error=RateLimited");
  });

  it("blocks an email with too many failures from that address only", async () => {
    const ip = { "x-forwarded-for": "198.51.100.1" };
    for (let i = 0; i < 8; i++) hit("login-email-failures", loginEmailKey("victim@b.c", "198.51.100.1"));
    expect((await guardAuthPost(login("Victim@B.c", ip)))?.status).toBe(429);
    expect(await guardAuthPost(login("victim@b.c", { "x-forwarded-for": "198.51.100.2" }))).toBeNull();
    expect(await guardAuthPost(login("other@b.c", ip))).toBeNull();
  });

  it("throttles a JSON body by its email too", async () => {
    const ip = { "x-forwarded-for": "198.51.100.1" };
    for (let i = 0; i < 8; i++) hit("login-email-failures", loginEmailKey("victim@b.c", "198.51.100.1"));
    const json = (email: unknown) =>
      new Request("http://localhost:3000/api/auth/callback/credentials", {
        method: "POST",
        headers: { "content-type": "application/json", ...ip },
        body: JSON.stringify({ email, password: "x" }),
      });
    expect((await guardAuthPost(json(" Victim@B.c ")))?.status).toBe(429);
    expect(await guardAuthPost(json("other@b.c"))).toBeNull();
    expect(await guardAuthPost(json(["victim@b.c"]))).toBeNull();
  });

  it("past the global email cap refuses addresses with failures, not clean ones", async () => {
    for (let i = 0; i < 50; i++) hit("login-email-global", "victim@b.c");
    hit("login-email-failures", loginEmailKey("victim@b.c", "198.51.100.1"));
    expect((await guardAuthPost(login("victim@b.c", { "x-forwarded-for": "198.51.100.1" })))?.status).toBe(429);
    expect(await guardAuthPost(login("victim@b.c", { "x-forwarded-for": "198.51.100.2" }))).toBeNull();
  });

  it("ignores other auth posts (sign-out, csrf)", async () => {
    const req = new Request("http://localhost:3000/api/auth/signout", { method: "POST", body: "x" });
    expect(await guardAuthPost(req)).toBeNull();
  });

  const variants = ["/api/auth/callback/%63redentials", "/api/auth/callback/credentials/", "/api/auth//callback/credentials", "/api/auth/callback/%2e/credentials", "/api/auth/callback/Credentials", "/api/auth/callback%2Fcredentials", "/api/auth/callback/credentials/x", "/api/auth/callback/credentials/x/y"];
  it.each(variants)(
    "throttles %s exactly like the plain path",
    async (path) => {
      const ip = { "x-forwarded-for": `203.0.113.${100 + variants.indexOf(path)}` };
      for (let i = 0; i < 30; i++) expect(await guardAuthPost(login(`u${i}@b.c`, ip, path))).toBeNull();
      expect((await guardAuthPost(login("late@b.c", ip, path)))?.status).toBe(429);
      expect((await guardAuthPost(login("late@b.c", ip)))?.status).toBe(429);
    },
  );

  it("applies the per-email pre-check on an encoded path", async () => {
    for (let i = 0; i < 8; i++) hit("login-email-failures", loginEmailKey("victim@b.c", "unknown"));
    expect((await guardAuthPost(login("victim@b.c", {}, "/api/auth/callback/%63redentials")))?.status).toBe(429);
  });

  it("refuses an oversized body with 413 before parsing it", async () => {
    const req = new Request("http://localhost:3000/api/auth/callback/credentials", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "a@b.c", password: "x".repeat(20_000) }),
    });
    expect((await guardAuthPost(req))?.status).toBe(413);
  });

  it("does not use an over-long email as a limiter key", async () => {
    expect(await guardAuthPost(login(`${"a".repeat(300)}@b.c`))).toBeNull();
    const { prisma } = await import("./db");
    expect(await prisma.rateLimitCounter.count({ where: { key: { contains: "aaaaaaaaaa" } } })).toBe(0);
  });

  describe("malformed JSON bodies (F20-01)", () => {
    const json = (path: string, body: string, type = "application/json") =>
      new Request(`http://localhost:3000${path}`, { method: "POST", headers: { "content-type": type }, body });

    it.each(["/api/auth/callback/credentials", "/api/auth/signout", "/api/auth/session", "/api/auth/signin/credentials"])(
      "answers 400, not a NextAuth 500, to bad JSON on %s",
      async (path) => {
        const res = await guardAuthPost(json(path, "{bad"));
        expect(res?.status).toBe(400);
        expect(await res?.json()).toEqual({ error: "Invalid JSON body" });
      },
    );

    it("rejects bytes that are not valid UTF-8 in a JSON body", async () => {
      const res = await guardAuthPost(
        new Request("http://localhost:3000/api/auth/callback/credentials", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
        }),
      );
      expect(res?.status).toBe(400);
    });

    it("lets valid JSON through and leaves form bodies alone", async () => {
      expect(await guardAuthPost(json("/api/auth/callback/credentials", '{"email":"a@b.c","password":"x"}'))).toBeNull();
      expect(await guardAuthPost(json("/api/auth/session", "{}"))).toBeNull();
      expect(await guardAuthPost(login("a@b.c"))).toBeNull();
    });

    it("does not spend the login-ip bucket on a malformed body", async () => {
      for (let i = 0; i < 40; i++) await guardAuthPost(json("/api/auth/callback/credentials", "{bad"));
      expect(await guardAuthPost(login("a@b.c"))).toBeNull();
    });
  });
});

describe("sanitizeAuthRequest", () => {
  it("drops an unparseable callbackUrl from the query", async () => {
    const out = await sanitizeAuthRequest(new Request("http://localhost:3000/api/auth/signin?callbackUrl=http://a:b&x=1"));
    const u = new URL(out.url);
    expect(u.searchParams.has("callbackUrl")).toBe(false);
    expect(u.searchParams.get("x")).toBe("1");
  });

  it.each(["x", "//evil.com", "/\\evil.com"])("drops the callbackUrl %j, which NextAuth cannot parse", async (value) => {
    const url = new URL("http://localhost:3000/api/auth/callback/credentials");
    url.searchParams.set("callbackUrl", value);
    const out = await sanitizeAuthRequest(new Request(url));
    expect(new URL(out.url).searchParams.has("callbackUrl")).toBe(false);
  });

  it("keeps a parseable callbackUrl", async () => {
    const out = await sanitizeAuthRequest(new Request("http://localhost:3000/api/auth/signin?callbackUrl=/trips"));
    expect(new URL(out.url).searchParams.get("callbackUrl")).toBe("/trips");
  });

  it("drops an unparseable callbackUrl from a form body and keeps the other fields", async () => {
    const req = login("a@b.c");
    const body = new URLSearchParams({ email: "a@b.c", password: "x", callbackUrl: "http://localhost:3000.evil.com" });
    const out = await sanitizeAuthRequest(
      new Request(req.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }),
    );
    const form = await out.formData();
    expect(form.has("callbackUrl")).toBe(false);
    expect(form.get("email")).toBe("a@b.c");
  });

  it.each(["%E2%82%AC", "%00", "a%0d%0ab", "%3Cscript%3E", "x".repeat(65), ""])(
    "replaces the error value %j on /api/auth/error with Default (F20-02)",
    async (value) => {
      const out = await sanitizeAuthRequest(new Request(`http://localhost:3000/api/auth/error?error=${value}`));
      expect(new URL(out.url).searchParams.get("error")).toBe("Default");
    },
  );

  it("keeps a plain error code on /api/auth/error and leaves other paths alone (F20-02)", async () => {
    const kept = await sanitizeAuthRequest(new Request("http://localhost:3000/api/auth/error?error=CredentialsSignin"));
    expect(new URL(kept.url).searchParams.get("error")).toBe("CredentialsSignin");
    const other = await sanitizeAuthRequest(new Request("http://localhost:3000/api/auth/signin?error=%E2%82%AC"));
    expect(new URL(other.url).searchParams.get("error")).toBe("\u20ac");
  });
});

describe("authGetRefusal", () => {
  const get = (path: string) => authGetRefusal(new Request(`http://localhost:3000${path}`));
  it("answers 405 JSON for a GET on the credentials callback, in any spelling", async () => {
    for (const path of ["/api/auth/callback/credentials", "/api/auth/CALLBACK/Credentials", "/api/auth/callback/credentials?x=1", "/api/auth/%63allback/credentials"]) {
      const res = get(path)!;
      expect(res.status, path).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(res.headers.get("content-type")).toContain("application/json");
    }
  });
  it("redirects the HTML sign-out and verify-request pages to /login", () => {
    for (const path of ["/api/auth/signout", "/api/auth/verify-request"]) {
      const res = get(path)!;
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("http://localhost:3000/login");
    }
  });
  it("leaves the JSON endpoints and other providers to NextAuth", () => {
    for (const path of ["/api/auth/session", "/api/auth/csrf", "/api/auth/providers", "/api/auth/callback/google", "/api/auth/signin"]) expect(get(path), path).toBeNull();
  });
});

describe("sign-in limits follow the route NextAuth uses, not the URL (F21-41, F21-69)", () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
  });

  // What the route handler receives from Next for each of these addresses.
  const disguised: [string, string[]][] = [
    ["/_next/data/BUILD/api/auth/callback/credentials.json", ["callback", "credentials"]],
    ["/_next/data/BUILD/api/auth/callback/%63redentials.json", ["callback", "credentials"]],
    ["/api/auth/callback/credentials/..%2F..%2Fx", ["callback", "credentials", "../../x"]],
    ["/api/auth/callback/credentials/%2e%2e%2f%2e%2e%2fx", ["callback", "credentials", "../../x"]],
  ];
  const post = (path: string, nextauth: string[], email: string) =>
    POST(
      new NextRequest(`http://localhost:3000${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email, password: "x", csrfToken: "t" }),
      }),
      { params: Promise.resolve({ nextauth }) },
    );

  it.each(disguised)("answers 429 on %s once the address is over its limit", async (path, nextauth) => {
    for (let i = 0; i < 30; i++) hit("login-ip", "unknown");
    expect((await post(path, nextauth, "late@b.c")).status).toBe(429);
  });

  it.each(disguised)("counts attempts on %s against the same limit as the plain path", async (path, nextauth) => {
    // Its own address per case: the shared counter outlives clearAllLimits.
    const ip = { "x-forwarded-for": `192.0.2.${10 + disguised.findIndex(([p]) => p === path)}` };
    for (let i = 0; i < 30; i++) expect(await guardAuthPost(login(`u${i}@b.c`, ip, path), nextauth)).toBeNull();
    expect((await guardAuthPost(login("late@b.c", ip)))?.status).toBe(429);
  });

  it.each(disguised)("refuses a GET on %s with 405", async (path, nextauth) => {
    const res = await GET(new NextRequest(`http://localhost:3000${path}`), { params: Promise.resolve({ nextauth }) });
    expect(res.status).toBe(405);
  });

  it.each(["signout", "verify-request"])("redirects a disguised GET of the built-in %s page to /login", async (page) => {
    const res = await GET(new NextRequest(`http://localhost:3000/_next/data/BUILD/api/auth/${page}.json`), {
      params: Promise.resolve({ nextauth: [page] }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("http://localhost:3000/login");
  });

  it("replaces a bad error value on a disguised error address", async () => {
    const req = new Request("http://localhost:3000/_next/data/BUILD/api/auth/error.json?error=%E2%82%AC");
    const out = await sanitizeAuthRequest(req, ["error"]);
    expect(new URL(out.url).searchParams.get("error")).toBe("Default");
  });
});

describe("client log endpoint (F21-29)", () => {
  // NextAuth writes whatever is posted to /api/auth/_log into the server log, newlines and escape codes included.
  const body = JSON.stringify({ level: "error", code: "X]\nFORGED\u001b[2K" });
  const request = (path: string, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost:3000${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  it.each([
    ["/api/auth/_log", ["_log"]],
    ["/api/auth/%5Flog", ["_log"]],
    ["/api/auth/_log/extra", ["_log", "extra"]],
    ["/_next/data/BUILD/api/auth/_log.json", ["_log"]],
  ])("answers 204 to %s without handing it to NextAuth or logging anything", async (path, nextauth) => {
    const spies = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const res = await POST(request(path), { params: Promise.resolve({ nextauth }) });
      expect(res.status).toBe(204);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("answers 204 even to a body that is not JSON", async () => {
    const res = await guardAuthPost(new Request("http://localhost:3000/api/auth/_log", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" }));
    expect(res?.status).toBe(204);
  });

  it("still refuses a cross-site post to it", async () => {
    const res = await guardAuthPost(request("/api/auth/_log", { origin: "https://evil.example" }), ["_log"]);
    expect(res?.status).toBe(403);
  });
});

describe("every error value on the error route (F21-01, F21-02, F21-31)", () => {
  const clean = async (path: string, nextauth?: string[]) =>
    new URL((await sanitizeAuthRequest(new Request(`http://localhost:3000${path}`), nextauth)).url).searchParams.getAll("error");

  it.each(["error=ab&error=%00", "error=ab&error=%E2%82%AC", "error=Default&error=%E2%82%AC", "error=%E2%82%AC&error=A"])(
    "replaces ?%s, where any value is bad, with one Default",
    async (query) => {
      expect(await clean(`/api/auth/error?${query}`, ["error"])).toEqual(["Default"]);
      expect(await clean(`/api/auth/error?${query}`)).toEqual(["Default"]);
    },
  );

  it("sets Default when there is no code at all", async () => {
    expect(await clean("/api/auth/error", ["error"])).toEqual(["Default"]);
    expect(await clean("/api/auth/error")).toEqual(["Default"]);
  });

  it.each([
    ["/api/auth/error/%E2%82%AC", "€"],
    ["/api/auth/error/%00", "\u0000"],
    ["/api/auth/error/a%0aX", "a\nX"],
    ["/api/auth/error/%2F", "/"],
    ["/_next/data/BUILD/api/auth/error/%00.json", "\u0000"],
  ])("sets Default for the bad path code in %s", async (path, segment) => {
    expect(await clean(path, ["error", segment])).toEqual(["Default"]);
  });

  it("judges the path code from the URL too, when there are no route parameters", async () => {
    expect(await clean("/api/auth/error/a%0aX")).toEqual(["Default"]);
  });

  it("leaves a plain path code and plain repeated values alone", async () => {
    expect(await clean("/api/auth/error/CredentialsSignin", ["error", "CredentialsSignin"])).toEqual([]);
    expect(await clean("/api/auth/error?error=A&error=B", ["error"])).toEqual(["A", "B"]);
  });
});

describe("callbackUrl values NextAuth cannot handle (F21-32)", () => {
  // Each of these ends in a 500: a thrown redirect, an invalid Location header, or NextAuth's InvalidCallbackUrl.
  const bad = ["http://[", "http://%", "javascript:alert(1)", "ftp://x", "blob:http://localhost:3000/x", "data:text/plain,x", "/€", "/a\nb", "http://localhost:3000/a\r\nb", "/a\u0000"];
  const url = "http://localhost:3000/api/auth/signout";

  it.each(bad)("drops %j from the query", async (value) => {
    const u = new URL("http://localhost:3000/api/auth/session");
    u.searchParams.set("callbackUrl", value);
    const out = await sanitizeAuthRequest(new Request(u), ["session"]);
    expect(new URL(out.url).searchParams.has("callbackUrl")).toBe(false);
  });

  it("drops duplicated query values when any one is bad", async () => {
    const out = await sanitizeAuthRequest(new Request("http://localhost:3000/api/auth/session?callbackUrl=%2Fa&callbackUrl=http%3A%2F%2F%5B&x=1"), ["session"]);
    expect(new URL(out.url).searchParams.getAll("callbackUrl")).toEqual([]);
    expect(new URL(out.url).searchParams.get("x")).toBe("1");
  });

  it("drops duplicated form values when any one is bad", async () => {
    const req = new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "csrfToken=t&callbackUrl=%2Fa&callbackUrl=http%3A%2F%2F%5B" });
    const form = await (await sanitizeAuthRequest(req, ["signout"])).formData();
    expect(form.has("callbackUrl")).toBe(false);
    expect(form.get("csrfToken")).toBe("t");
  });

  const json = (body: string, type = "application/json") => new Request(url, { method: "POST", headers: { "content-type": type }, body });

  it.each([1, true, null, { a: 1 }, ["/a"], ...bad].map((value) => [value]))("drops the JSON callbackUrl %j and keeps the other fields", async (value) => {
    const out = await sanitizeAuthRequest(json(JSON.stringify({ csrfToken: "t", callbackUrl: value })), ["signout"]);
    expect(await out.json()).toEqual({ csrfToken: "t" });
  });

  it("reads a body the way NextAuth does when the type names both", async () => {
    const out = await sanitizeAuthRequest(json('{"callbackUrl":1}', "application/json; x=application/x-www-form-urlencoded"), ["signout"]);
    expect(await out.json()).toEqual({});
  });

  it("copes with a very deeply nested JSON body", async () => {
    const deep = `{"callbackUrl":1,"x":${"[".repeat(7000)}${"]".repeat(7000)}}`;
    const out = await sanitizeAuthRequest(json(deep), ["signout"]);
    expect((await out.json()).callbackUrl).toBeUndefined();
  });

  it.each(["/trips?x=1#a", "http://localhost:3000/trips", "https://example.com/a%20b", "/trips/é"])("keeps the usable value %j", async (value) => {
    const req = json(JSON.stringify({ callbackUrl: value }));
    expect(await sanitizeAuthRequest(req, ["signout"])).toBe(req);
  });

  it.each([
    ["application/x-www-form-urlencoded", "csrfToken=t&callbackUrl=%2Ftrips"],
    ["application/x-www-form-urlencoded", "csrfToken=t&callbackUrl=ftp%3A%2F%2Fx"],
    ["application/json", '{"csrfToken":"t","callbackUrl":1}'],
    ["application/json", '{"csrfToken":"t"}'],
  ])("handles a bad query value on a POST with a %s body (%s)", async (type, body) => {
    const req = new NextRequest(`${url}?callbackUrl=ftp%3A%2F%2Fx`, { method: "POST", headers: { "content-type": type }, body });
    const out = await sanitizeAuthRequest(req, ["signout"]);
    expect(new URL(out.url).searchParams.has("callbackUrl")).toBe(false);
    const text = await out.text();
    expect(text).toContain("csrfToken");
    expect(text).not.toContain("ftp");
  });

  it("leaves other JSON bodies as they are", async () => {
    for (const body of ["null", "[]", '"x"', '{"csrfToken":"t"}']) {
      const req = json(body);
      expect(await sanitizeAuthRequest(req, ["signout"]), body).toBe(req);
    }
  });
});
