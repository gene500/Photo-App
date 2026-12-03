import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("./session", () => ({ getCurrentUserId: vi.fn() }));
import { getCurrentUserId } from "./session";
import { assertSameOrigin, handle, HttpError, readBodyBytes, readJson, requireUserId, withDeadline } from "./http";

describe("handle", () => {
  it("passes through successful responses", async () => {
    const res = await handle(async () => Response.json({ ok: true }))();
    expect(res.status).toBe(200);
  });

  it("keeps API responses out of shared caches unless the route set its own policy", async () => {
    expect((await handle(async () => Response.json({}))()).headers.get("Cache-Control")).toBe("private, no-store");
    expect((await handle(async () => { throw new HttpError(401, "x"); })()).headers.get("Cache-Control")).toBe("private, no-store");
    const own = await handle(async () => Response.json({}, { headers: { "Cache-Control": "private, max-age=300" } }))();
    expect(own.headers.get("Cache-Control")).toBe("private, max-age=300");
  });

  it("maps HttpError to its status and message", async () => {
    const res = await handle(async () => {
      throw new HttpError(404, "Trip not found");
    })();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Trip not found" });
  });

  it("maps ZodError to 400 with a readable message", async () => {
    const res = await handle(async () => {
      z.object({ name: z.string().min(1, "Name is required") }).parse({ name: "" });
      return Response.json({});
    })();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Name is required" });
  });

  it("hides unexpected errors behind a generic 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handle(async () => {
      throw new Error("SQLITE_BUSY: secret internals");
    })();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Something went wrong" });
  });

  it("logs Prisma errors without query text or params, other errors with a stack", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    class PrismaClientKnownRequestError extends Error {
      clientVersion = "7";
      meta = { params: ["secret@example.com"] };
    }
    const prismaErr = new PrismaClientKnownRequestError("Invalid `prisma.user.create()` invocation\nINSERT INTO User (email) VALUES ('secret@example.com')");
    prismaErr.name = "PrismaClientKnownRequestError";
    await handle(async () => {
      throw prismaErr;
    })();
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain("PrismaClientKnownRequestError");
    expect(logged).toContain("Invalid `prisma.user.create()` invocation");
    expect(logged).not.toContain("secret@example.com");
    expect(logged).not.toContain("INSERT INTO");

    spy.mockClear();
    await handle(async () => {
      throw new TypeError("boom");
    })();
    expect(spy.mock.calls[0]![0]).toBe("TypeError: boom");
    expect(String(spy.mock.calls[0]![1])).toContain("TypeError");
  });
});

describe("requireUserId", () => {
  it("returns the signed-in user id", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue("u1");
    await expect(requireUserId()).resolves.toBe("u1");
  });

  it("throws 401 when signed out", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    await expect(requireUserId()).rejects.toMatchObject({ status: 401 });
  });
});

const JSON_TYPE = { "content-type": "application/json" };

describe("readJson content type (F20-13)", () => {
  const post = (headers: Record<string, string>, body: BodyInit = "{}") => new Request("http://localhost/x", { method: "POST", headers, body });

  it.each([
    ["text/plain", { "content-type": "text/plain" }],
    ["text/plain with a charset, the default for a string body", {}],
    ["a form", { "content-type": "application/x-www-form-urlencoded" }],
    ["a multipart form", { "content-type": "multipart/form-data; boundary=x" }],
    ["application/json5, which is not JSON", { "content-type": "application/json5" }],
    ["a header that only mentions json", { "content-type": "text/json-ish" }],
  ])("answers 415 to %s", async (_name, headers) => {
    await expect(readJson(post(headers))).rejects.toMatchObject({ status: 415, message: "Content-Type must be application/json" });
  });

  it("answers 415 when there is no Content-Type at all (a byte body has none)", async () => {
    await expect(readJson(post({}, new Uint8Array([0x7b, 0x7d])))).rejects.toMatchObject({ status: 415 });
  });

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON", "application/vnd.api+json", "application/merge-patch+json; charset=UTF-8"])(
    "accepts %s",
    async (type) => {
      expect(await readJson(post({ "content-type": type }, '{"a":1}'))).toEqual({ a: 1 });
    },
  );

  it("checks the type before reading the body, so a refused request costs no body read", async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x7b, 0x7d])); c.close(); } });
    const req = new Request("http://localhost/x", { method: "POST", headers: { "content-type": "text/plain" }, body, duplex: "half" } as RequestInit);
    await expect(readJson(req)).rejects.toMatchObject({ status: 415 });
    expect(req.bodyUsed).toBe(false); // nothing was read from it
  });
});

describe("readJson", () => {
  it("throws 400 on a malformed body", async () => {
    const req = new Request("http://localhost/x", { method: "POST", headers: JSON_TYPE, body: "{nope" });
    await expect(readJson(req)).rejects.toMatchObject({ status: 400, message: "Invalid JSON body" });
  });
});

describe("readJson encoding", () => {
  it("refuses a body that is not valid UTF-8 instead of storing replacement characters", async () => {
    const req = new Request("http://localhost/x", { method: "POST", headers: JSON_TYPE, body: new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]) });
    await expect(readJson(req)).rejects.toMatchObject({ status: 400, message: "Invalid JSON body" });
    expect(await readJson(new Request("http://localhost/x", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ a: "é😀" }) }))).toEqual({ a: "é😀" });
  });
});

describe("assertSameOrigin and X-Forwarded-Host", () => {
  const post = () =>
    new Request("http://localhost:3000/x", { method: "POST", headers: { origin: "https://evil.example", "x-forwarded-host": "evil.example" } });
  afterEach(() => vi.unstubAllEnvs());

  it("ignores X-Forwarded-Host unless behind a trusted proxy", () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("TRUST_PROXY_HEADERS", "");
    expect(() => assertSameOrigin(post())).toThrow(HttpError);
  });

  it("believes it behind a trusted proxy", () => {
    vi.stubEnv("TRUST_PROXY_HEADERS", "1");
    expect(() => assertSameOrigin(post())).not.toThrow();
  });
});

describe("readJson size cap", () => {
  it("refuses a declared oversize body with 413 before reading it", async () => {
    const req = new Request("http://localhost/x", { method: "POST", headers: { "content-length": "2000000", ...JSON_TYPE }, body: "{}" });
    await expect(readJson(req)).rejects.toMatchObject({ status: 413 });
  });

  it("cuts off a streamed body that exceeds the cap without a content-length", async () => {
    const chunk = new Uint8Array(400_000).fill(32);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < 10) c.enqueue(chunk);
        else c.close();
      },
    });
    const req = new Request("http://localhost/x", { method: "POST", headers: JSON_TYPE, body, duplex: "half" } as RequestInit);
    await expect(readJson(req)).rejects.toMatchObject({ status: 413 });
    expect(sent).toBeLessThan(10);
  });

  it("still parses a normal body, and honours a custom cap", async () => {
    const req = () => new Request("http://localhost/x", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ a: 1 }) });
    expect(await readJson(req())).toEqual({ a: 1 });
    await expect(readJson(req(), 3)).rejects.toMatchObject({ status: 413 });
    expect((await readBodyBytes(new Request("http://localhost/x", { method: "POST" }), 10)).length).toBe(0);
  });
});

describe("cross-site guard", () => {
  const post = (headers: Record<string, string>, url = "http://localhost:3000/api/x") =>
    new Request(url, { method: "POST", headers, body: "{}" });

  it("refuses a foreign Origin, a null Origin and Sec-Fetch-Site cross-site on state-changing methods", () => {
    expect(() => assertSameOrigin(post({ origin: "https://evil.example" }))).toThrow(HttpError);
    expect(() => assertSameOrigin(post({ origin: "null" }))).toThrow(HttpError);
    expect(() => assertSameOrigin(post({ "sec-fetch-site": "cross-site" }))).toThrow(HttpError);
    expect(() => assertSameOrigin(post({ "sec-fetch-site": "same-site" }))).toThrow(HttpError);
    expect(() => assertSameOrigin(post({ origin: "http://localhost:3001" }))).toThrow(HttpError);
  });

  it("allows same-origin browsers and header-less clients, and never blocks safe methods", () => {
    expect(() => assertSameOrigin(post({ origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }))).not.toThrow();
    expect(() => assertSameOrigin(post({}))).not.toThrow();
    expect(() => assertSameOrigin(new Request("http://localhost/x", { headers: { origin: "https://evil.example" } }))).not.toThrow();
  });

  it("handle() answers 403 for every unsafe method from another origin and does not run the handler", async () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const fn = vi.fn(async () => Response.json({}));
      const res = await (handle(fn) as (r: Request) => Promise<Response>)(new Request("http://localhost/x", { method, headers: { origin: "https://evil.example" } }));
      expect(res.status).toBe(403);
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("retry-after is sent for 429s", async () => {
    const res = await handle(async () => {
      throw new HttpError(429, "slow down", 42);
    })();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
  });
});

describe("HttpError module", () => {
  it("is shared with http.ts and imported by the rate limiter without the session/Prisma chain", async () => {
    const { readFileSync } = await import("node:fs");
    const { HttpError: fromHttp } = await import("./http");
    const { HttpError: fromLeaf } = await import("./http-error");
    expect(fromHttp).toBe(fromLeaf);
    expect(readFileSync("src/server/http-error.ts", "utf8")).not.toMatch(/^import /m);
    expect(readFileSync("src/server/rate-limit.ts", "utf8")).not.toMatch(/from "\.\/http"/);
  });
});

describe("withDeadline", () => {
  afterEach(() => vi.useRealTimers());

  it("answers with the work when it finishes first", async () => {
    vi.useFakeTimers();
    await expect(withDeadline(Promise.resolve(5), 1000, () => 9)).resolves.toBe(5);
  });
  it("uses onTimeout's value when the work hangs", async () => {
    vi.useFakeTimers();
    const p = withDeadline(new Promise<number>(() => {}), 1000, () => 9);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBe(9);
  });
  it("rejects with what onTimeout throws, and a late rejection is swallowed", async () => {
    vi.useFakeTimers();
    let fail!: (e: Error) => void;
    const work = new Promise<number>((_, rej) => { fail = rej; });
    const p = withDeadline(work, 1000, () => { throw new Error("slow"); });
    const caught = expect(p).rejects.toThrow("slow");
    await vi.advanceTimersByTimeAsync(1000);
    await caught;
    fail(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
  });
  it("leaves no timer behind once the work wins, or once the deadline fires", async () => {
    vi.useFakeTimers();
    await withDeadline(Promise.resolve(1), 1000, () => 2);
    expect(vi.getTimerCount()).toBe(0);
    const p = withDeadline(new Promise<number>(() => {}), 1000, () => 2);
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });
  it("never reports an unhandled rejection when the abandoned work fails after the deadline", async () => {
    const seen: unknown[] = [];
    const listener = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", listener);
    try {
      vi.useFakeTimers();
      let fail!: (e: Error) => void;
      const work = new Promise<number>((_, rej) => { fail = rej; });
      const p = withDeadline(work, 1000, () => 9);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toBe(9);
      fail(new Error("late"));
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});
