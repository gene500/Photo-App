import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { getBudgetUsage, mapLoadState, monthEnd, monthKey, SIGNED_ADDRESS_STATIC_MONTH_CAP, SIGNED_USER_STATIC_MONTH_CAP, spendSignedStaticImage } from "@/server/budget";
import { issueUsagePass, userKeyOf } from "@/server/usage-pass";
import { resetDb } from "../../../../../tests/helpers/db";
import { POST } from "./route";

let n = 0;
const ping = (kind: string, pass = issueUsagePass(Date.now(), { kind: "share", token: "tok-default" })) =>
  POST(new Request("http://localhost/api/usage/ping", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${(n += 1) % 250}` },
    body: JSON.stringify({ kind, pass }),
  }));
const userPass = issueUsagePass(Date.now(), { kind: "user", userId: "budget-user" });
const usedOf = async (product: string) => (await getBudgetUsage()).find((u) => u.product === product)!.used;
const seed = (product: string, count: number) =>
  prisma.rateLimitCounter.create({ data: { key: `budget:${product}:${monthKey(Date.now())}`, count, resetAt: monthEnd(Date.now()) } });

describe("POST /api/usage/ping against the real budget counter", () => {
  beforeEach(async () => { await resetDb(); });

  it("keeps counting signed-in map loads past the 80% cap (no 429) and reaches all-off at 95%", async () => {
    await seed("mapbox-map-load", 3999);
    expect((await ping("map-load", userPass)).status).toBe(204);
    expect(await mapLoadState()).toBe("shared-off");
    expect((await ping("map-load", userPass)).status).toBe(204);
    expect(await usedOf("mapbox-map-load")).toBe(4001);
    await prisma.rateLimitCounter.updateMany({ where: { key: { startsWith: "budget:" } }, data: { count: 4749 } });
    expect((await ping("map-load", userPass)).status).toBe(204);
    expect(await mapLoadState()).toBe("all-off");
    expect((await ping("map-load", userPass)).status).toBe(204);
    expect(await usedOf("mapbox-map-load")).toBe(4751);
  });

  it("still refuses a static-map ping at the cap", async () => {
    await seed("mapbox-static-image", 8000);
    expect((await ping("static-map")).status).toBe(429);
    expect(await usedOf("mapbox-static-image")).toBe(8000);
  });

  it("share-page static images stop at 40% of the cap, leaving the rest to signed-in pages (SEC-RB01-02)", async () => {
    const anonKey = `budget:mapbox-static-image-anon:${monthKey(Date.now())}`;
    const anon = async () => Number((await prisma.rateLimitCounter.findUnique({ where: { key: anonKey } }))?.count ?? 0);
    expect((await ping("static-map")).status).toBe(204);
    expect(await usedOf("mapbox-static-image")).toBe(1);
    expect(await anon()).toBe(1);
    await prisma.rateLimitCounter.update({ where: { key: anonKey }, data: { count: 3200 } });
    const res = await ping("static-map");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await usedOf("mapbox-static-image")).toBe(1);
    expect((await ping("static-map", userPass)).status).toBe(204);
    expect(await usedOf("mapbox-static-image")).toBe(2);
    expect(await anon()).toBe(3200);
  });

  it("a share-page static image refused by the whole budget takes nothing from the anonymous part", async () => {
    await seed("mapbox-static-image", 8000);
    expect((await ping("static-map")).status).toBe(429);
    expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "budget:mapbox-static-image-anon:" } } })).toBe(0);
  });

  it("anonymous pings (share-page passes) can trigger shared-off but never all-off", async () => {
    await seed("mapbox-map-load", 3999);
    const share = issueUsagePass(Date.now(), { kind: "share", token: "tok-int-1" });
    expect((await ping("map-load", share)).status).toBe(204);
    expect(await mapLoadState()).toBe("shared-off");
    await prisma.rateLimitCounter.updateMany({ where: { key: `budget:mapbox-map-load-anon:${monthKey(Date.now())}` }, data: { count: 9000 } });
    expect((await ping("map-load", share)).status).toBe(204);
    expect(await mapLoadState()).toBe("shared-off");
    expect(await usedOf("mapbox-map-load")).toBe(3999);
  });
});

describe("one signed-in account cannot move the shared counters far (SEC-RB01-01)", () => {
  beforeEach(async () => { await resetDb(); vi.stubEnv("RATE_LIMIT_DISABLED", "0"); });
  afterEach(() => vi.unstubAllEnvs());

  it("many passes for one account add at most 30 signed-in loads a day; the rest are counted anonymously, and never reach all-off", async () => {
    let sent = 0;
    for (let i = 0; i < 60; i++) {
      const pass = issueUsagePass(Date.now(), { kind: "user", userId: "greedy-account" });
      if ((await ping("map-load", pass)).status === 204) sent += 1;
    }
    expect(await usedOf("mapbox-map-load")).toBe(30);
    expect(sent).toBeGreaterThan(30);
    expect(await mapLoadState()).toBe("ok");
    // 31 days at 30 a day is still far under 95% of 5,000.
    expect(30 * 31).toBeLessThan(5000 * 0.95);
  });

  it("passes minted for another user hash are counted separately", async () => {
    for (let i = 0; i < 40; i++) await ping("map-load", issueUsagePass(Date.now(), { kind: "user", userId: "account-a" }));
    const before = await usedOf("mapbox-map-load");
    expect((await ping("map-load", issueUsagePass(Date.now(), { kind: "user", userId: "account-b" }))).status).toBe(204);
    expect(await usedOf("mapbox-map-load")).toBe(before + 1);
  });
});

describe("monthly contribution caps and the owner (SEC-RB02-01..03)", () => {
  beforeEach(async () => { await resetDb(); vi.stubEnv("RATE_LIMIT_DISABLED", "0"); vi.stubEnv("OWNER_USER_ID", "the-owner"); });
  afterEach(() => vi.unstubAllEnvs());
  const from = (ip: string, pass: string) =>
    POST(new Request("http://localhost/api/usage/ping", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ kind: "map-load", pass }),
    }));
  const anonOf = async () => (await getBudgetUsage()).find((u) => u.product === "mapbox-map-load")!.anonymousUsed;

  it("past the per-account daily cap a signed pass is still 204 and counted (on the anonymous row)", async () => {
    for (let i = 0; i < 35; i++) expect((await from(`198.19.0.${(i % 200) + 1}`, issueUsagePass(Date.now(), { kind: "user", userId: "busy" }))).status).toBe(204);
    expect(await usedOf("mapbox-map-load")).toBe(30);
    expect(await anonOf()).toBe(5);
  });

  it("the owner is exempt from the daily and monthly caps", async () => {
    for (let i = 0; i < 160; i++) expect((await from(`198.20.${i % 200}.1`, issueUsagePass(Date.now(), { kind: "user", userId: "the-owner" }))).status).toBe(204);
    expect(await usedOf("mapbox-map-load")).toBe(160);
    expect(await anonOf()).toBe(0);
  });

  it("without OWNER_USER_ID nobody is exempt", async () => {
    vi.stubEnv("OWNER_USER_ID", "");
    for (let i = 0; i < 35; i++) await from(`198.21.0.${i + 1}`, issueUsagePass(Date.now(), { kind: "user", userId: "the-owner" }));
    expect(await usedOf("mapbox-map-load")).toBe(30);
  });

  it("many accounts from several addresses over a month cannot reach all-off", async () => {
    // 12 accounts x 3 addresses: at most 3 x 500 signed loads whatever they send.
    for (let a = 0; a < 12; a++)
      for (let i = 0; i < 20; i++) await from(`192.0.2.${a % 3}`, issueUsagePass(Date.now(), { kind: "user", userId: `farm-${a}` }));
    expect(await usedOf("mapbox-map-load")).toBeLessThanOrEqual(1500);
    expect(await mapLoadState()).not.toBe("all-off");
  });
});

describe("a share link past its daily map loads (SEC-A-1)", () => {
  beforeEach(async () => { await resetDb(); vi.stubEnv("RATE_LIMIT_DISABLED", "0"); });
  afterEach(() => vi.unstubAllEnvs());

  it("still counts every load, on the anonymous row", async () => {
    const token = `tok-${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < 110; i++) expect((await ping("map-load", issueUsagePass(Date.now(), { kind: "share", token }))).status).toBe(204);
    const loads = (await getBudgetUsage()).find((u) => u.product === "mapbox-map-load")!;
    expect(loads.anonymousUsed).toBe(110);
    expect(loads.used).toBe(0);
  });
});

describe("monthly caps for signed-in static images (SEC-A-2)", () => {
  beforeEach(async () => { await resetDb(); vi.stubEnv("OWNER_USER_ID", "the-owner"); });
  afterEach(() => vi.unstubAllEnvs());
  const month = () => monthKey(Date.now());
  const rowsStarting = (prefix: string) => prisma.rateLimitCounter.findMany({ where: { key: { startsWith: prefix } } });
  const countOf = async (key: string) => Number((await prisma.rateLimitCounter.findUnique({ where: { key } }))?.count ?? 0);
  const staticFrom = (ip: string, userId: string) => {
    vi.stubEnv("TRUST_PROXY_HEADERS", "1");
    return POST(new Request("http://localhost/api/usage/ping", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ kind: "static-map", pass: issueUsagePass(Date.now(), { kind: "user", userId }) }),
    }));
  };

  it("are 300 an account and 1,000 an address", () => {
    expect([SIGNED_USER_STATIC_MONTH_CAP, SIGNED_ADDRESS_STATIC_MONTH_CAP]).toEqual([300, 1000]);
  });

  it("refuses an account at its monthly number with 429 and Retry-After, taking nothing anywhere", async () => {
    const key = `budget-user-static:${month()}:${userKeyOf("heavy")}`;
    expect((await staticFrom("203.0.113.9", "heavy")).status).toBe(204);
    expect(await countOf(key)).toBe(1);
    await prisma.rateLimitCounter.update({ where: { key }, data: { count: 300 } });
    const res = await staticFrom("203.0.113.9", "heavy");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await res.json()).error).toMatch(/This account has reached this month's limit for Mapbox static images/);
    expect(await usedOf("mapbox-static-image")).toBe(1);
    expect((await rowsStarting("budget-ip-static:")).map((r) => Number(r.count))).toEqual([1]);
    expect((await staticFrom("203.0.113.9", "another")).status).toBe(204);
  });

  it("counts an IPv6 /48 as one address, and stores no address or account id", async () => {
    await spendSignedStaticImage(userKeyOf("a"), "2001:db8:5:1::/64");
    await spendSignedStaticImage(userKeyOf("b"), "2001:db8:5:2::/64");
    const [row, ...rest] = await rowsStarting("budget-ip-static:");
    expect(rest).toEqual([]);
    expect(Number(row!.count)).toBe(2);
    expect(row!.key).not.toContain("2001");
    await prisma.rateLimitCounter.update({ where: { key: row!.key }, data: { count: 1000 } });
    await expect(spendSignedStaticImage(userKeyOf("c"), "2001:db8:5:3::/64")).rejects.toMatchObject({ status: 429, message: expect.stringContaining("This network has reached this month's limit") });
    expect(await countOf(`budget-user-static:${month()}:${userKeyOf("c")}`)).toBe(0);
    expect(await usedOf("mapbox-static-image")).toBe(2);
    await expect(spendSignedStaticImage(userKeyOf("c"), "2001:db8:6:3::/64")).resolves.toBeUndefined();
  });

  it("takes nothing from the account or address when the month's budget is spent", async () => {
    await seed("mapbox-static-image", 8000);
    expect((await staticFrom("203.0.113.10", "late")).status).toBe(429);
    expect(await rowsStarting("budget-user-static:")).toEqual([]);
    expect(await rowsStarting("budget-ip-static:")).toEqual([]);
  });

  it("cannot be passed by requests made at once", async () => {
    await prisma.rateLimitCounter.create({ data: { key: `budget-user-static:${month()}:${userKeyOf("fast")}`, count: 298, resetAt: monthEnd(Date.now()) } });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => spendSignedStaticImage(userKeyOf("fast"), "203.0.113.11")));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await usedOf("mapbox-static-image")).toBe(2);
  });

  it("does not hold the owner to them", async () => {
    await prisma.rateLimitCounter.create({ data: { key: `budget-user-static:${month()}:${userKeyOf("the-owner")}`, count: 300, resetAt: monthEnd(Date.now()) } });
    expect((await staticFrom("203.0.113.12", "the-owner")).status).toBe(204);
    expect(await rowsStarting("budget-ip-static:")).toEqual([]);
  });
});
