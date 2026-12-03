import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/budget", () => ({ spendBudget: vi.fn(), recordUsage: vi.fn(), claimSignedMapLoad: vi.fn(async () => true) }));
import { claimSignedMapLoad, recordUsage, spendBudget } from "@/server/budget";
import { HttpError } from "@/server/http";
import { issueUsagePass } from "@/server/usage-pass";
import { POST } from "./route";

let n = 0;
/** A body object gets a fresh valid pass unless it names its own (`pass: undefined` sends none). */
const withPass = (body: unknown) =>
  typeof body === "object" && body !== null && !("pass" in body) ? { ...body, pass: issueUsagePass(Date.now(), { kind: "share", token: `tok-default-${Math.random()}` }) } : body;
const ping = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/usage/ping", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${n}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(withPass(body)),
  }));

describe("POST /api/usage/ping", () => {
  beforeEach(() => { vi.clearAllMocks(); n += 1; });
  afterEach(() => vi.unstubAllEnvs());

  it("spends one map-load unit and answers 204 without a sign-in", async () => {
    const res = await ping({ kind: "map-load" });
    expect(res.status).toBe(204);
    expect(recordUsage).toHaveBeenCalledWith("mapbox-map-load", 1, expect.any(Number), { anonymous: true });
    expect(spendBudget).not.toHaveBeenCalled();
  });

  it("spends one static image unit for a static-map ping", async () => {
    expect((await ping({ kind: "static-map" })).status).toBe(204);
    expect(spendBudget).toHaveBeenCalledWith("mapbox-static-image", 1);
  });

  it("rejects an unknown or missing kind and bad JSON with 400, spending nothing", async () => {
    expect((await ping({ kind: "geocode" })).status).toBe(400);
    expect((await ping({})).status).toBe(400);
    expect((await ping("not json")).status).toBe(400);
    expect(spendBudget).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin post", async () => {
    expect((await ping({ kind: "map-load" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await ping({ kind: "map-load" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(spendBudget).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("passes a budget refusal on as 429", async () => {
    vi.mocked(spendBudget).mockRejectedValueOnce(new HttpError(429, "Monthly limit reached"));
    expect((await ping({ kind: "static-map" })).status).toBe(429);
  });

  it("refuses the 31st ping in a minute from one address", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    // A random address per run, so a re-run within the minute cannot start from a used counter.
    const ip = `198.51.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}`;
    const from = (body: unknown) => ping(body, { "x-forwarded-for": ip });
    for (let i = 0; i < 30; i++) expect((await from({ kind: "map-load" })).status).toBe(204);
    const refused = await from({ kind: "map-load" });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another address is unaffected.
    n += 1;
    expect((await ping({ kind: "map-load" })).status).toBe(204);
  });

  describe("signed pass", () => {
    const real = (pass: string | undefined) => ping({ kind: "map-load", pass });

    it("accepts a valid pass", async () => {
      expect((await real(issueUsagePass(Date.now(), { kind: "user", userId: "u-ok" }))).status).toBe(204);
    });

    it("rejects a missing, forged or expired pass with 403, counting nothing", async () => {
      const [exp, nonce, scope, mac] = issueUsagePass(Date.now(), { kind: "user", userId: "u-forge" }).split(".");
      for (const bad of [undefined, "", "junk", `${exp}.${nonce}.${scope}.${mac}x`, `${Number(exp) + 5000}.${nonce}.${scope}.${mac}`, issueUsagePass(Date.now() - 13 * 60 * 60 * 1000, { kind: "user", userId: "u-old" })]) {
        expect((await real(bad)).status).toBe(403);
      }
      expect(recordUsage).not.toHaveBeenCalled();
      expect(spendBudget).not.toHaveBeenCalled();
    });

    it("refuses the 6th ping on one anonymous pass with 429 and Retry-After, while another pass still works", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const pass = issueUsagePass(Date.now(), { kind: "share", token: "tok-five" });
      // Distinct addresses, so only the per-pass cap can refuse.
      for (let i = 0; i < 5; i++) expect((await ping({ kind: "map-load", pass }, { "x-forwarded-for": `198.18.${Math.floor(Math.random() * 256)}.${i + 1}` })).status).toBe(204);
      const res = await ping({ kind: "map-load", pass }, { "x-forwarded-for": "198.18.1.250" });
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await ping({ kind: "map-load" }, { "x-forwarded-for": "198.18.1.251" })).status).toBe(204);
    });

    it("counts a signed-in pass as signed-in for its first 30 map loads a day, then on the anonymous row until the 40-per-pass cap refuses", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const pass = issueUsagePass(Date.now(), { kind: "user", userId: `u-forty-${Math.random()}` });
      const at = (i: number) => ping({ kind: "map-load", pass }, { "x-forwarded-for": `198.19.${Math.floor(Math.random() * 256)}.${i + 1}` });
      for (let i = 0; i < 30; i++) expect((await at(i)).status).toBe(204);
      expect(recordUsage).toHaveBeenLastCalledWith("mapbox-map-load", 1, expect.any(Number), { anonymous: false });
      // Over the per-account daily cap: still 204 and counted, but never on the signed-in row (SEC-RB02-03).
      for (let i = 30; i < 40; i++) expect((await at(i)).status).toBe(204);
      expect(recordUsage).toHaveBeenCalledTimes(40);
      expect(recordUsage).toHaveBeenLastCalledWith("mapbox-map-load", 1, expect.any(Number), { anonymous: true });
      expect((await at(40)).status).toBe(429);
    });

    it("counts a map load on the anonymous row when the account or address monthly cap says no (SEC-RB02-01)", async () => {
      vi.mocked(claimSignedMapLoad).mockResolvedValueOnce(false);
      const pass = issueUsagePass(Date.now(), { kind: "user", userId: `u-month-${Math.random()}` });
      expect((await ping({ kind: "map-load", pass })).status).toBe(204);
      expect(recordUsage).toHaveBeenLastCalledWith("mapbox-map-load", 1, expect.any(Number), { anonymous: true });
    });

    it("caps map-load pings per signed-in user per day across many passes and addresses (SEC-RB01-01): the rest are counted anonymously, not refused", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const id = `u-many-${Math.random().toString(36).slice(2)}`;
      const one = (userId = id) => ping({ kind: "map-load", pass: issueUsagePass(Date.now(), { kind: "user", userId }) }, { "x-forwarded-for": `198.21.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}` });
      for (let i = 0; i < 30; i++) expect((await one()).status).toBe(204);
      const signed = () => vi.mocked(recordUsage).mock.calls.filter((c) => c[3]?.anonymous === false).length;
      expect(signed()).toBe(30);
      for (let i = 0; i < 5; i++) expect((await one()).status).toBe(204);
      expect(signed()).toBe(30);
      expect(recordUsage).toHaveBeenCalledTimes(35);
      // A pass minted for another user is a separate counter.
      expect((await one(`${id}-other`)).status).toBe(204);
      expect(signed()).toBe(31);
    });

    it("does not apply the per-user cap to static-map pings", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const pass = issueUsagePass(Date.now(), { kind: "user", userId: `u-static-${Math.random()}` });
      for (let i = 0; i < 3; i++) expect((await ping({ kind: "static-map", pass }, { "x-forwarded-for": `198.22.${Math.floor(Math.random() * 256)}.${i + 1}` })).status).toBe(204);
    });

    it("counts a share-page pass as anonymous", async () => {
      expect((await ping({ kind: "map-load", pass: issueUsagePass(Date.now(), { kind: "share", token: "tok-anon-1" }) })).status).toBe(204);
      expect(recordUsage).toHaveBeenLastCalledWith("mapbox-map-load", 1, expect.any(Number), { anonymous: true });
    });

    it("caps pings per share token per day across many passes and addresses, but not another token", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const token = `tok-${Math.random().toString(36).slice(2)}`;
      const one = () => ping({ kind: "map-load", pass: issueUsagePass(Date.now(), { kind: "share", token }) }, { "x-forwarded-for": `198.20.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}` });
      for (let i = 0; i < 100; i++) expect((await one()).status).toBe(204);
      const res = await one();
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      const other = await ping({ kind: "map-load", pass: issueUsagePass(Date.now(), { kind: "share", token: "different-token" }) }, { "x-forwarded-for": "198.20.1.251" });
      expect(other.status).toBe(204);
    });

    it("refuses the 301st ping of a day from one address (a new pass each time) with 429 and Retry-After", async () => {
      vi.stubEnv("RATE_LIMIT_DISABLED", "0");
      const ip = `192.0.2.${Math.floor(Math.random() * 254) + 1}`;
      const from = () => ping({ kind: "map-load" }, { "x-forwarded-for": ip });
      // The per-minute limit (30) would refuse first, so move the clock a minute at a time.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.now();
        for (let i = 0; i < 300; i++) {
          vi.setSystemTime(start + Math.floor(i / 30) * 61_000 + (i % 30));
          expect((await from()).status).toBe(204);
        }
        vi.setSystemTime(start + 11 * 61_000);
        const res = await from();
        expect(res.status).toBe(429);
        expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(60);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
