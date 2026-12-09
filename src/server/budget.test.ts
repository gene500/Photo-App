import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { budgetCap, clearOwnerCache, getBudgetUsage, isOwner, mapLoadState, monthEnd, monthKey, claimSignedMapLoad, SIGNED_USER_MONTH_CAP, SIGNED_ADDRESS_MONTH_CAP, recordUsage, spendBudget, spendPaidCall } from "./budget";
import { resetDb } from "../../tests/helpers/db";

const P = "mapbox-map-load" as const;
const NOV = Date.UTC(2026, 10, 15);

async function usedOf(product: string, now = Date.now()) {
  return (await getBudgetUsage(now)).find((u) => u.product === product)!.used;
}

/** A paid call for an account with no client address. */
const nobody = (userId: string) => ({ userId, address: null });

describe("monthly API budgets", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("monthKey rolls at the UTC boundary", () => {
    expect(monthKey(Date.UTC(2026, 10, 30, 23, 59, 59))).toBe("2026-11");
    expect(monthKey(Date.UTC(2026, 11, 1, 0, 0, 0))).toBe("2026-12");
    expect(monthEnd(Date.UTC(2026, 10, 30, 23, 59, 59))).toBe(Date.UTC(2026, 11, 1));
    expect(monthEnd(Date.UTC(2026, 11, 31))).toBe(Date.UTC(2027, 0, 1));
  });

  it("cap is 80% of the allowance", () => {
    expect(budgetCap("mapbox-map-load")).toBe(4000);
    expect(budgetCap("mapbox-directions")).toBe(8000);
    expect(budgetCap("flickr")).toBeNull();
  });

  it("spends up to the cap, then refuses", async () => {
    await expect(spendBudget(P, 4000, NOV)).resolves.toBeUndefined();
    await expect(spendBudget(P, 1, NOV)).rejects.toMatchObject({ status: 429 });
  });

  it("a spend larger than the whole cap is refused and not counted", async () => {
    await expect(spendBudget(P, 4001, NOV)).rejects.toMatchObject({ status: 429 });
    expect(await usedOf(P, NOV)).toBe(0);
  });

  it("units must be a positive integer", async () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity]) await expect(spendBudget(P, bad, NOV)).rejects.toThrow(TypeError);
    expect(await usedOf(P, NOV)).toBe(0);
  });

  it("a new month starts at zero", async () => {
    await spendBudget(P, 4000, Date.UTC(2026, 10, 30));
    await expect(spendBudget(P, 1, Date.UTC(2026, 11, 1))).resolves.toBeUndefined();
  });

  it("parallel spends never pass the cap", async () => {
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => spendBudget(P, 100, NOV)));
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(40);
    expect(results.filter((r) => r.status === "rejected").length).toBe(10);
    expect(await usedOf(P, NOV)).toBe(4000);
  });

  it("flickr is counted but never refused", async () => {
    for (let i = 0; i < 10; i++) await spendBudget("flickr", 1, NOV);
    const row = (await getBudgetUsage(NOV)).find((u) => u.product === "flickr")!;
    expect(row.used).toBe(10);
    expect(row.cap).toBeNull();
  });

  it("refuses with plural-safe wording and a Retry-After that runs to the next month (F21-08, F21-20)", async () => {
    await spendBudget("mapbox-static-image", 8000, NOV);
    await expect(spendBudget("mapbox-static-image", 1, NOV)).rejects.toMatchObject({
      status: 429,
      message: "This month's limit for Mapbox static images is used up. It resets on December 1, 2026 (UTC).",
      retryAfter: (Date.UTC(2026, 11, 1) - NOV) / 1000,
    });
    await expect(spendBudget("mapbox-static-image", 8001, NOV)).rejects.toMatchObject({ retryAfter: (Date.UTC(2026, 11, 1) - NOV) / 1000 });
  });

  it("marks the reset date of a used-up user share as UTC too (T20.01-6)", async () => {
    const user = await prisma.user.create({ data: { email: "utc@example.com", passwordHash: "x" } });
    await prisma.rateLimitCounter.create({
      data: { key: `budget-user:mapbox-static-image:2026-11:${user.id}`, count: 8000, resetAt: Date.UTC(2026, 11, 1) },
    });
    await expect(spendPaidCall("mapbox-static-image", { userId: user.id, address: null }, 1, NOV)).rejects.toMatchObject({
      status: 429,
      message: "You have used your share of Mapbox static images for this month. It resets on December 1, 2026 (UTC).",
    });
  });

  it("recordUsage counts past the cap without refusing", async () => {
    await spendBudget(P, 4000, NOV);
    await expect(recordUsage(P, 1, NOV)).resolves.toBeUndefined();
    await recordUsage(P, 2, NOV);
    expect(await usedOf(P, NOV)).toBe(4003);
  });

  it("recordUsage answers 503 when the store throws", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("down"));
    await expect(recordUsage(P, 1, NOV)).rejects.toMatchObject({ status: 503 });
    spy.mockRestore();
  });

  it("mapLoadState thresholds", async () => {
    const set = async (count: number) => {
      await prisma.rateLimitCounter.deleteMany();
      if (count > 0) await prisma.rateLimitCounter.create({ data: { key: `budget:${P}:${monthKey(NOV)}`, count, resetAt: monthEnd(NOV) } });
    };
    await set(0);
    expect(await mapLoadState(NOV)).toBe("ok");
    await set(3500);
    expect(await mapLoadState(NOV)).toBe("warn");
    await set(4000);
    expect(await mapLoadState(NOV)).toBe("shared-off");
    await set(4750);
    expect(await mapLoadState(NOV)).toBe("all-off");
  });

  it("getBudgetUsage reports the anonymous map-load row as anonymousUsed, only for map loads (SEC-RB01-05)", async () => {
    await prisma.rateLimitCounter.create({ data: { key: `budget:${P}:${monthKey(NOV)}`, count: 12, resetAt: monthEnd(NOV) } });
    await prisma.rateLimitCounter.create({ data: { key: `budget:${P}-anon:${monthKey(NOV)}`, count: 7, resetAt: monthEnd(NOV) } });
    const usage = await getBudgetUsage(NOV);
    expect(usage.find((u) => u.product === P)).toMatchObject({ used: 12, anonymousUsed: 7 });
    expect(usage.find((u) => u.product === "flickr")!.anonymousUsed).toBeUndefined();
  });

  describe("anonymous map loads are counted apart (SEC-B-01)", () => {
    const set = async (signed: number, anon: number) => {
      await prisma.rateLimitCounter.deleteMany();
      if (signed > 0) await prisma.rateLimitCounter.create({ data: { key: `budget:${P}:${monthKey(NOV)}`, count: signed, resetAt: monthEnd(NOV) } });
      if (anon > 0) await prisma.rateLimitCounter.create({ data: { key: `budget:${P}-anon:${monthKey(NOV)}`, count: anon, resetAt: monthEnd(NOV) } });
    };

    it("recordUsage with anonymous: true writes its own row and leaves the signed-in one alone", async () => {
      await recordUsage(P, 2, NOV, { anonymous: true });
      await recordUsage(P, 1, NOV);
      const rows = await prisma.rateLimitCounter.findMany({ orderBy: { key: "asc" } });
      expect(rows.map((r) => [r.key, r.count])).toEqual([
        [`budget:${P}-anon:${monthKey(NOV)}`, 2],
        [`budget:${P}:${monthKey(NOV)}`, 1],
      ]);
    });

    it("never reaches all-off from anonymous loads alone, however many", async () => {
      await set(0, 4000);
      expect(await mapLoadState(NOV)).toBe("shared-off");
      await set(0, 5000);
      expect(await mapLoadState(NOV)).toBe("shared-off");
      await set(0, 100000);
      expect(await mapLoadState(NOV)).toBe("shared-off");
    });

    it("adds anonymous loads to the total for the warn and shared-off states", async () => {
      await set(1000, 2500);
      expect(await mapLoadState(NOV)).toBe("warn");
      await set(1000, 3000);
      expect(await mapLoadState(NOV)).toBe("shared-off");
    });

    it("signed-in loads alone still reach all-off at 95%, whatever the anonymous count", async () => {
      await set(4750, 0);
      expect(await mapLoadState(NOV)).toBe("all-off");
      await set(4750, 200);
      expect(await mapLoadState(NOV)).toBe("all-off");
      await set(4000, 749);
      expect(await mapLoadState(NOV)).toBe("shared-off");
    });
  });

  describe("per-user share", () => {
    const D = "mapbox-directions" as const;
    const SHARE = 2400; // 30% of the 8000 cap
    const mk = (email: string, googleSub: string | null = `sub-${email}`) => prisma.user.create({ data: { email, passwordHash: "x", googleSub } });
    const saved = { OWNER_EMAIL: process.env.OWNER_EMAIL, OWNER_USER_ID: process.env.OWNER_USER_ID };
    beforeEach(() => {
      clearOwnerCache();
      delete process.env.OWNER_EMAIL;
      delete process.env.OWNER_USER_ID;
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it("refuses a user after 30% of the cap and leaves other users alone", async () => {
      const a = await mk("a@example.com");
      const b = await mk("b@example.com");
      await expect(spendPaidCall(D, nobody(a.id), SHARE, NOV)).resolves.toBeUndefined();
      await expect(spendPaidCall(D, nobody(a.id), 1, NOV)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("your share of Mapbox directions") });
      await expect(spendPaidCall(D, nobody(b.id), 1, NOV)).resolves.toBeUndefined();
    });

    it("does not spend the user's share when the shared monthly budget has no room left (F21-07)", async () => {
      const a = await mk("a@example.com");
      await spendBudget(D, 7999, NOV);
      const resetsIn = (Date.UTC(2026, 11, 1) - NOV) / 1000;
      await expect(spendPaidCall(D, nobody(a.id), 2, NOV)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("This month's limit for Mapbox directions"), retryAfter: resetsIn });
      await spendBudget(D, 1, NOV);
      await expect(spendPaidCall(D, nobody(a.id), 1, NOV)).rejects.toMatchObject({ status: 429 });
      expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "budget-user:" } } })).toBe(0);
    });

    it("refuses a used-up share with a Retry-After that runs to the next month", async () => {
      const a = await mk("a@example.com");
      await spendPaidCall(D, nobody(a.id), SHARE, NOV);
      await expect(spendPaidCall(D, nobody(a.id), 1, NOV)).rejects.toMatchObject({ status: 429, retryAfter: (Date.UTC(2026, 11, 1) - NOV) / 1000 });
    });

    it("never refuses the owner, ignoring email case", async () => {
      process.env.OWNER_EMAIL = "Owner@Example.com";
      const o = await mk("owner@example.COM");
      await expect(spendPaidCall(D, nobody(o.id), SHARE, NOV)).resolves.toBeUndefined();
      await expect(spendPaidCall(D, nobody(o.id), SHARE, NOV)).resolves.toBeUndefined();
      expect(await isOwner(o.id)).toBe(true);
    });

    it("the OWNER_EMAIL match counts only for an account that signed in with Google", async () => {
      process.env.OWNER_EMAIL = "owner@example.com";
      const squatter = await mk("owner@example.com", null);
      expect(await isOwner(squatter.id)).toBe(false);
    });

    it("exempts nobody when OWNER_EMAIL is unset or empty", async () => {
      const u = await mk("owner@example.com");
      expect(await isOwner(u.id)).toBe(false);
      process.env.OWNER_EMAIL = "";
      clearOwnerCache();
      expect(await isOwner(u.id)).toBe(false);
      await spendPaidCall(D, nobody(u.id), SHARE, NOV);
      await expect(spendPaidCall(D, nobody(u.id), 1, NOV)).rejects.toMatchObject({ status: 429 });
    });

    it("with OWNER_USER_ID set, only that account is the owner: an email match no longer counts (A97)", async () => {
      const byEmail = await mk("owner@example.com");
      const byId = await mk("other@example.com");
      process.env.OWNER_EMAIL = "owner@example.com";
      process.env.OWNER_USER_ID = ` ${byId.id} `;
      expect(await isOwner(byId.id)).toBe(true);
      expect(await isOwner(byEmail.id)).toBe(false);
      await spendPaidCall(D, nobody(byId.id), SHARE, NOV);
      await expect(spendPaidCall(D, nobody(byId.id), 1, NOV)).resolves.toBeUndefined();
      await spendPaidCall(D, nobody(byEmail.id), SHARE, NOV);
      await expect(spendPaidCall(D, nobody(byEmail.id), 1, NOV)).rejects.toMatchObject({ status: 429 });
    });

    it("does not answer from the remembered email match once OWNER_USER_ID is set (A97)", async () => {
      const u = await mk("owner@example.com");
      process.env.OWNER_EMAIL = "owner@example.com";
      expect(await isOwner(u.id)).toBe(true);
      process.env.OWNER_USER_ID = "someone-else";
      expect(await isOwner(u.id)).toBe(false);
      process.env.OWNER_USER_ID = "  ";
      expect(await isOwner(u.id)).toBe(true); // blank counts as unset
    });

    it("a different month starts at zero", async () => {
      const a = await mk("a@example.com");
      await spendPaidCall(D, nobody(a.id), SHARE, Date.UTC(2026, 10, 30));
      await expect(spendPaidCall(D, nobody(a.id), 1, Date.UTC(2026, 11, 1))).resolves.toBeUndefined();
    });

    it("fake externals mode never refuses and writes nothing", async () => {
      const a = await mk("a@example.com");
      process.env.EXTERNAL_APIS_FAKE = "1";
      try {
        await expect(spendPaidCall(D, nobody(a.id), SHARE + 1, NOV)).resolves.toBeUndefined();
        await expect(spendPaidCall(D, nobody(a.id), SHARE, NOV)).resolves.toBeUndefined();
        await expect(spendPaidCall(D, nobody(a.id), SHARE, NOV)).resolves.toBeUndefined();
      } finally {
        delete process.env.EXTERNAL_APIS_FAKE;
      }
      expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "budget-user:" } } })).toBe(0);
    });

    it("products without a cap are not limited", async () => {
      const a = await mk("a@example.com");
      await expect(spendPaidCall("flickr", nobody(a.id), 100000, NOV)).resolves.toBeUndefined();
    });
  });

  describe("per-address limit (A98)", () => {
    const D = "mapbox-directions" as const;
    const SHARE = 2400; // 30% of the 8000 cap
    const ADDRESS = 4800; // 60% of the cap
    const HOME = "203.0.113.7";
    const mk = (email: string) => prisma.user.create({ data: { email, passwordHash: "x" } });
    const people = async () => [(await mk("a@example.com")).id, (await mk("b@example.com")).id, (await mk("c@example.com")).id] as const;
    const spend = (userId: string, address: string | null, units: number, now = NOV) => spendPaidCall(D, { userId, address }, units, now);
    /** Every counter as [key prefix without ids, count], so "nothing else was spent" is one comparison. */
    const counts = async () => Object.fromEntries((await prisma.rateLimitCounter.findMany({ orderBy: { key: "asc" } })).map((r) => [r.key, Number(r.count)]));
    const addressRows = () => prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "budget-ip:" } } });
    const saved = { OWNER_EMAIL: process.env.OWNER_EMAIL, OWNER_USER_ID: process.env.OWNER_USER_ID };
    beforeEach(() => {
      clearOwnerCache();
      delete process.env.OWNER_EMAIL;
      delete process.env.OWNER_USER_ID;
      delete process.env.EXTERNAL_APIS_FAKE;
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it("refuses an address after 60% of the cap, whichever accounts it used, with the reset date in UTC", async () => {
      const [a, b, c] = await people();
      await spend(a, HOME, SHARE);
      await spend(b, HOME, ADDRESS - SHARE);
      await expect(spend(c, HOME, 1)).rejects.toMatchObject({
        status: 429,
        message: "This network has reached this month's limit for Mapbox directions. It resets on December 1, 2026 (UTC).",
        retryAfter: (Date.UTC(2026, 11, 1) - NOV) / 1000,
      });
      await expect(spend(c, "203.0.113.8", 1)).resolves.toBeUndefined();
      await expect(spend(c, HOME, 1, Date.UTC(2026, 11, 1))).resolves.toBeUndefined(); // a new month
    });

    it("counts one call in the budget, the share and the address together", async () => {
      const [a] = await people();
      await spend(a, HOME, SHARE);
      expect(Object.values(await counts())).toEqual([SHARE, SHARE, SHARE]);
    });

    it("a call refused for the address uses none of the share or the budget", async () => {
      const [a, b, c] = await people();
      await spend(a, HOME, SHARE);
      await spend(b, HOME, SHARE - 1);
      const before = await counts();
      await expect(spend(c, HOME, 2)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("This network") });
      expect(await counts()).toEqual(before);
    });

    it("a call refused for the share uses none of the address allowance or the budget", async () => {
      const [a] = await people();
      await spend(a, HOME, SHARE);
      const before = await counts();
      await expect(spend(a, HOME, 1)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("your share") });
      await expect(spend(a, "198.51.100.1", 1)).rejects.toMatchObject({ status: 429 });
      expect(await counts()).toEqual(before);
    });

    it("a call refused for the monthly budget uses none of the address allowance or the share", async () => {
      const [a] = await people();
      await spendBudget(D, 7999, NOV);
      const before = await counts();
      await expect(spend(a, HOME, 2)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("This month's limit for Mapbox directions") });
      expect(await counts()).toEqual(before);
    });

    it("parallel calls from one address never pass its limit", async () => {
      const [a, b, c] = await people();
      const results = await Promise.allSettled([a, b, c, a, b, c].map((id) => spend(id, HOME, 1200)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
      expect((await addressRows()).map((r) => Number(r.count))).toEqual([ADDRESS]);
      expect((await getBudgetUsage(NOV)).find((u) => u.product === D)!.used).toBe(ADDRESS);
    });

    it("stores only a keyed hash of the address, per month, until the month ends", async () => {
      const [a] = await people();
      await spend(a, HOME, 1);
      await spend(a, HOME, 1);
      const [row, ...rest] = await addressRows();
      expect(rest).toHaveLength(0);
      expect(row!.key).toMatch(/^budget-ip:mapbox-directions:2026-11:[A-Za-z0-9_-]{43}$/);
      expect(row!.key).not.toContain(HOME);
      expect(row!.key).not.toContain(createHash("sha256").update(HOME).digest("base64url")); // a plain hash could be reversed by trying every address
      expect(Number(row!.resetAt)).toBe(monthEnd(NOV));
      await spend(a, HOME, 1, Date.UTC(2026, 11, 5));
      const hashes = (await addressRows()).map((r) => r.key.split(":").pop());
      expect(new Set(hashes).size).toBe(2); // months cannot be linked
      const secret = process.env.NEXTAUTH_SECRET;
      process.env.NEXTAUTH_SECRET = "another-secret";
      try {
        await spend(a, HOME, 1);
      } finally {
        process.env.NEXTAUTH_SECRET = secret;
      }
      expect(await addressRows()).toHaveLength(3);
    });

    it("never limits or counts the owner's address", async () => {
      const [a, b] = await people();
      process.env.OWNER_USER_ID = a;
      await spend(a, HOME, ADDRESS + 1);
      expect(await addressRows()).toHaveLength(0);
      expect((await getBudgetUsage(NOV)).find((u) => u.product === D)!.used).toBe(ADDRESS + 1);
      await expect(spend(b, HOME, 1)).resolves.toBeUndefined();
    });

    it("with no address, applies the share and the budget only", async () => {
      const [a] = await people();
      await spend(a, null, SHARE);
      await expect(spend(a, null, 1)).rejects.toMatchObject({ status: 429 });
      expect(await addressRows()).toHaveLength(0);
    });

    it("counts a product without a cap in the budget only", async () => {
      const [a] = await people();
      await spendPaidCall("flickr", { userId: a, address: HOME }, 5, NOV);
      expect(Object.keys(await counts())).toEqual(["budget:flickr:2026-11"]);
    });

    it("fake externals mode counts the budget only", async () => {
      const [a] = await people();
      process.env.EXTERNAL_APIS_FAKE = "1";
      try {
        await spend(a, HOME, 3);
      } finally {
        delete process.env.EXTERNAL_APIS_FAKE;
      }
      expect(Object.keys(await counts())).toEqual([`budget:${D}:2026-11`]);
    });

    it("answers 503 when the store cannot be reached", async () => {
      const [a] = await people();
      const broken = vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("down"));
      try {
        await expect(spend(a, HOME, 1)).rejects.toMatchObject({ status: 503 });
      } finally {
        broken.mockRestore();
      }
    });
  });
});

describe("claimSignedMapLoad (SEC-RB02-01): caps on what one account or address adds to the all-off counter", () => {
  beforeEach(async () => { await resetDb(); });

  it("allows an account 150 a month and an address 500, then says no", async () => {
    expect([SIGNED_USER_MONTH_CAP, SIGNED_ADDRESS_MONTH_CAP]).toEqual([150, 500]);
    for (let i = 0; i < 150; i++) expect(await claimSignedMapLoad("acct-1", "198.51.100.1", NOV)).toBe(true);
    expect(await claimSignedMapLoad("acct-1", "198.51.100.1", NOV)).toBe(false);
    // The refused one used no address room: another account at that address still has 350 left.
    for (let i = 0; i < 150; i++) expect(await claimSignedMapLoad("acct-2", "198.51.100.1", NOV)).toBe(true);
    for (let i = 0; i < 150; i++) expect(await claimSignedMapLoad("acct-3", "198.51.100.1", NOV)).toBe(true);
    for (let i = 0; i < 50; i++) expect(await claimSignedMapLoad("acct-4", "198.51.100.1", NOV)).toBe(true);
    expect(await claimSignedMapLoad("acct-4", "198.51.100.1", NOV)).toBe(false);
    // A different address is unaffected; a new month starts again.
    expect(await claimSignedMapLoad("acct-4", "198.51.100.2", NOV)).toBe(true);
    expect(await claimSignedMapLoad("acct-1", "198.51.100.1", Date.UTC(2026, 11, 2))).toBe(true);
  });

  it("an IPv6 address counts by its /48, and no raw address or account code is stored", async () => {
    expect(await claimSignedMapLoad("a", "2001:db8:1:1::/64", NOV)).toBe(true);
    expect(await claimSignedMapLoad("b", "2001:db8:1:2::/64", NOV)).toBe(true);
    const rows = await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "budget-ip-load:" } } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.count)).toBe(2);
    const all = JSON.stringify(await prisma.rateLimitCounter.findMany(), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(all).not.toContain("198.51.100");
    expect(all).not.toContain("2001:db8");
  });

  it("several accounts and addresses over a whole month cannot reach all-off, only up to their caps", async () => {
    // 9 accounts over 3 addresses, 6 loads each per day for 31 days.
    let signed = 0;
    for (let day = 1; day <= 31; day++) {
      const now = Date.UTC(2026, 9, day, 12);
      for (let a = 0; a < 9; a++)
        for (let i = 0; i < 6; i++) {
          if (await claimSignedMapLoad(`acct-${a}`, `192.0.2.${a % 3}`, now)) signed += 1;
          else await recordUsage(P, 1, now, { anonymous: true });
        }
    }
    expect(signed).toBeLessThanOrEqual(3 * SIGNED_ADDRESS_MONTH_CAP);
    expect(signed).toBeLessThan(5000 * 0.95);
    const state = await mapLoadState(Date.UTC(2026, 9, 31, 13));
    expect(state).not.toBe("all-off");
  }, 90_000);
});
