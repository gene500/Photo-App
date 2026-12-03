import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db";
import { getBudgetUsage, mapLoadState, monthEnd, monthKey } from "@/server/budget";
import { issueUsagePass } from "@/server/usage-pass";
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
