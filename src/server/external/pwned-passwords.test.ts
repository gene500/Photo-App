import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BREACHED_PASSWORD_MESSAGE, createPwnedClient, FAKE_BREACHED_PASSWORD, isBreachedPassword } from "./pwned-passwords";

// Obviously fake strings only.
const PW = "fake-test-pw-aaa";
const sha = (s: string) => createHash("sha1").update(s, "utf8").digest("hex").toUpperCase();
const HASH = sha(PW);
const PREFIX = HASH.slice(0, 5);
const SUFFIX = HASH.slice(5);
const other = "0".repeat(35);

const text = (body: string, init: ResponseInit = {}) => new Response(body, { status: 200, ...init });
const clientWith = (fetchImpl: typeof fetch, now = () => 1_000) => createPwnedClient({ fetchImpl, now, fake: () => false });

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.EXTERNAL_APIS_FAKE;
});

describe("pwned password range lookup", () => {
  it("sends only the five-character prefix, with padding, a neutral User-Agent, no cookies or referrer", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${other}:3`));
    await clientWith(f).isPwned(PW);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${PREFIX}`);
    expect(String(url)).not.toContain(SUFFIX);
    const headers = init?.headers as Record<string, string>;
    expect(headers["Add-Padding"]).toBe("true");
    expect(headers["User-Agent"]).toBe("photo-op-planner");
    expect(init?.credentials).toBe("omit");
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.body).toBeUndefined();
    expect(JSON.stringify(init)).not.toContain(PW);
    expect(JSON.stringify(init)).not.toContain(SUFFIX);
  });

  it("is pwned when the remaining 35 characters are listed with a count", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${other}:2\r\n${SUFFIX}:12345\r\n`));
    expect(await clientWith(f).isPwned(PW)).toBe(true);
  });

  it("is not pwned when the suffix is absent", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${other}:2\r\n${"1".repeat(35)}:9`));
    expect(await clientWith(f).isPwned(PW)).toBe(false);
  });

  it("matches lowercase answers and LF line endings", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${other}:2\n${SUFFIX.toLowerCase()}:4`));
    expect(await clientWith(f).isPwned(PW)).toBe(true);
  });

  it("ignores padded rows with a count of 0", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${SUFFIX}:0\r\n${other}:7`));
    expect(await clientWith(f).isPwned(PW)).toBe(false);
  });

  it("does not match a longer or shorter line that merely starts with the suffix", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${SUFFIX}AB:5\r\n${SUFFIX.slice(1)}:5`));
    expect(await clientWith(f).isPwned(PW)).toBe(false);
  });
});

describe("pwned lookup fails open", () => {
  it.each([
    ["a network error", () => Promise.reject(new Error("down"))],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
    ["a redirect refusal", () => Promise.reject(new TypeError("redirect mode is set to error"))],
    ["a 500", async () => text("oops", { status: 500 })],
    ["a 429", async () => text("slow down", { status: 429 })],
    ["a redirect answer", async () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } })],
  ])("allows the password on %s", async (_n, impl) => {
    expect(await clientWith(vi.fn<typeof fetch>(impl as typeof fetch)).isPwned(PW)).toBe(false);
  });

  it("allows the password when the answer is not a list", async () => {
    expect(await clientWith(vi.fn<typeof fetch>(async () => text("<html>hello</html>"))).isPwned(PW)).toBe(false);
  });

  it("allows the password when the answer is too large, even if it lists the hash", async () => {
    const big = `${SUFFIX}:5\r\n` + "A".repeat(600 * 1024);
    expect(await clientWith(vi.fn<typeof fetch>(async () => text(big))).isPwned(PW)).toBe(false);
    const declared = text(`${SUFFIX}:5`, { headers: { "content-length": String(5 * 1024 * 1024) } });
    expect(await clientWith(vi.fn<typeof fetch>(async () => declared)).isPwned(PW)).toBe(false);
  });

  it("really gives up after about three seconds", async () => {
    vi.useFakeTimers();
    try {
      const f = vi.fn<typeof fetch>((_u, init) => new Promise((_res, rej) => init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason))));
      const p = clientWith(f).isPwned(PW);
      await vi.advanceTimersByTimeAsync(3100);
      expect(await p).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cache a failure: the next call asks again", async () => {
    const f = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(text(`${SUFFIX}:3`));
    const c = clientWith(f);
    expect(await c.isPwned(PW)).toBe(false);
    expect(await c.isPwned(PW)).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("logs neither the password nor any part of its hash", async () => {
    const f = vi.fn<typeof fetch>(async () => {
      throw new Error(`failed ${PW} ${HASH}`);
    });
    const logs = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    await clientWith(f).isPwned(PW);
    const all = JSON.stringify(logs.flatMap((l) => l.mock.calls));
    expect(all).not.toContain(PW);
    expect(all).not.toContain(SUFFIX);
    expect(all).not.toContain(HASH);
  });
});

describe("pwned lookup cache", () => {
  it("answers a repeat of the same range from memory for ten minutes, then asks again", async () => {
    let t = 1_000;
    const f = vi.fn<typeof fetch>(async () => text(`${SUFFIX}:3`));
    const c = createPwnedClient({ fetchImpl: f, now: () => t, fake: () => false });
    expect(await c.isPwned(PW)).toBe(true);
    t += 9 * 60_000;
    expect(await c.isPwned(PW)).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    t += 2 * 60_000;
    await c.isPwned(PW);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("is bounded: the oldest ranges are dropped", async () => {
    const f = vi.fn<typeof fetch>(async () => text(`${other}:1`));
    const c = createPwnedClient({ fetchImpl: f, now: () => 1, fake: () => false, maxEntries: 3 });
    for (const p of ["a1-fake-pw", "a2-fake-pw", "a3-fake-pw", "a4-fake-pw"]) await c.isPwned(p);
    expect(f).toHaveBeenCalledTimes(4);
    await c.isPwned("a4-fake-pw");
    expect(f).toHaveBeenCalledTimes(4);
    await c.isPwned("a1-fake-pw");
    expect(f).toHaveBeenCalledTimes(5);
  });
});

describe("fake mode", () => {
  it("makes no network call and treats only the exact test password as breached", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const f = vi.fn<typeof fetch>();
    const c = createPwnedClient({ fetchImpl: f });
    expect(FAKE_BREACHED_PASSWORD).toBe("breached-password-for-tests");
    expect(await c.isPwned("breached-password-for-tests")).toBe(true);
    for (const ok of ["correct-horse", "long-enough-1", "new-password-1", "breached-password-for-tests ", "Breached-password-for-tests"]) {
      expect(await c.isPwned(ok)).toBe(false);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("the shared helper is exported with the plain-language message", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    expect(await isBreachedPassword("breached-password-for-tests")).toBe(true);
    expect(BREACHED_PASSWORD_MESSAGE).toBe("This password has appeared in known data breaches. Please choose a different one.");
  });
});

describe("sign-in is unaffected", () => {
  it("the sign-in code never calls the breach check", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/server/auth.ts", "src/server/login-guard.ts", "src/components/auth/credentials-login.ts"]) {
      expect(readFileSync(f, "utf8")).not.toContain("pwned-passwords");
    }
    const users = readFileSync("src/server/users.ts", "utf8");
    expect(users).not.toContain("pwned-passwords");
  });
});
