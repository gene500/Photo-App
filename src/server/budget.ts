import { createHmac, randomBytes } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "./db";
import { HttpError } from "./http";
import { isFakeExternal } from "./external/fake";
import { recordSecurityEvent } from "./security-events";
import { ADDRESS_SHARE_FRACTION, ANON_STATIC_IMAGE_FRACTION, BUDGET_FRACTION, BUDGETS, USER_SHARE_FRACTION, type BudgetProduct } from "./budget-config";

/**
 * Monthly budgets for paid provider products, counted in the shared RateLimitCounter table (one row per product per UTC
 * month) so they hold across serverless instances. Unlike the per-minute limits, these are never disabled by
 * RATE_LIMIT_DISABLED and fail closed when the store is unreachable.
 */

export type BudgetUsage = {
  product: BudgetProduct;
  label: string;
  used: number;
  /** Map loads only: loads reported through share-page passes, counted in their own row (see `mapLoadState`). */
  anonymousUsed?: number;
  cap: number | null;
  allowance: number | null;
  confirmed: boolean;
  resetsAt: number;
};

export type MapLoadState = "ok" | "warn" | "shared-off" | "all-off";

const PRODUCTS = Object.keys(BUDGETS) as BudgetProduct[];
const rowKey = (product: BudgetProduct, now: number) => `budget:${product}:${monthKey(now)}`;
/** Loads reported through share-page passes (anyone can make those), counted apart so they can never switch every map off. */
const anonRowKey = (product: BudgetProduct, now: number) => `budget:${product}-anon:${monthKey(now)}`;

/** UTC `YYYY-MM`. */
export function monthKey(now: number): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The first instant of the next UTC month, in epoch ms. */
export function monthEnd(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export function budgetCap(product: BudgetProduct): number | null {
  const allowance = BUDGETS[product].allowance;
  return allowance === null ? null : Math.floor(allowance * BUDGET_FRACTION);
}

const resetDate = (now: number) =>
  new Date(monthEnd(now)).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** The 429 for a monthly refusal: nothing changes before the month does, so Retry-After runs to then. */
const monthlyRefusal = (message: string, now: number) => new HttpError(429, message, Math.max(1, Math.ceil((monthEnd(now) - now) / 1000)), undefined, true);
/** "limit ... is" reads correctly for singular and plural product names. */
const usedUpMessage = (product: BudgetProduct, now: number) => `This month's limit for ${BUDGETS[product].label} is used up. It resets on ${resetDate(now)} (UTC).`;
const storeBusy = () => new HttpError(503, "The service is busy right now. Try again in a moment.", 5);

/** The shares of a monthly allowance that are reported to the owner (security events), the first time each is reached in a month. */
const NOTIFY_LEVELS = [
  [0.7, "budget_70"],
  [0.8, "budget_80"],
  [0.95, "budget_95"],
] as const;

/**
 * Tells the owner when the product's monthly counter crosses 70, 80 or 95% of its allowance. Called with the counter
 * after an increment of `units`; only the increment that carries it over a level reports it, so each level is recorded
 * once per month (the counter row is per month). Best effort and not awaited: it can never change what the caller returns.
 */
function noteBudgetUse(product: BudgetProduct, count: number, units: number): void {
  try {
    const allowance = BUDGETS[product].allowance;
    if (allowance === null || !Number.isFinite(count)) return;
    for (const [share, kind] of NOTIFY_LEVELS) {
      const at = Math.ceil(allowance * share);
      if (count - units < at && count >= at) void recordSecurityEvent(kind, { detail: product });
    }
  } catch {
    // Reporting only.
  }
}

/**
 * Reserves `units` of this month's budget before the paid call is made. Refuses (429) if that would pass the cap, and
 * (503) if the store cannot be reached. A product without a cap is still counted but never refused.
 */
export async function spendBudget(product: BudgetProduct, units = 1, now = Date.now()): Promise<void> {
  if (!Number.isInteger(units) || units < 1) throw new TypeError(`spendBudget: units must be a positive integer, got ${units}`);
  const cap = budgetCap(product);
  const used = usedUpMessage(product, now);
  if (cap !== null && units > cap) throw monthlyRefusal(used, now);
  const key = rowKey(product, now);
  const resetAt = monthEnd(now);
  try {
    // One statement, so parallel spends cannot both pass the cap: the update only applies while the result stays within it.
    const rows =
      cap === null
        ? await prisma.$queryRaw<{ count: number }[]>`
            INSERT INTO "RateLimitCounter" ("key", "count", "resetAt") VALUES (${key}, ${units}, ${resetAt})
            ON CONFLICT ("key") DO UPDATE SET "count" = "count" + ${units}
            RETURNING "count"`
        : await prisma.$queryRaw<{ count: number }[]>`
            INSERT INTO "RateLimitCounter" ("key", "count", "resetAt") VALUES (${key}, ${units}, ${resetAt})
            ON CONFLICT ("key") DO UPDATE SET "count" = "count" + ${units}
            WHERE "count" + ${units} <= ${cap}
            RETURNING "count"`;
    if (rows.length === 0) throw monthlyRefusal(used, now);
    noteBudgetUse(product, Number(rows[0]!.count), units);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw storeBusy();
  }
}

/**
 * Adds `units` to every one of these counters, or to none when any has no room (false). One statement: SQLite reads every
 * row's room before it writes any, and no other write can come in between.
 */
async function takeAll(limits: { key: string; limit: number }[], units: number, resetAt: number, product?: BudgetProduct): Promise<boolean> {
  const wanted = Prisma.join(limits.map((l) => Prisma.sql`(${l.key}, ${l.limit})`));
  const rows = await prisma.$queryRaw<{ key: string; count: number }[]>`
    WITH "wanted" ("key", "lim") AS (VALUES ${wanted})
    INSERT INTO "RateLimitCounter" ("key", "count", "resetAt")
    SELECT "key", ${units}, ${resetAt} FROM "wanted"
    WHERE NOT EXISTS (
      SELECT 1 FROM "wanted" AS w LEFT JOIN "RateLimitCounter" AS c ON c."key" = w."key"
      WHERE COALESCE(c."count", 0) + ${units} > w."lim")
    ON CONFLICT ("key") DO UPDATE SET "count" = "count" + excluded."count"
    RETURNING "key", "count"`;
  // `product`: the first limit is that product's monthly row.
  const own = product ? rows.find((r) => r.key === limits[0]!.key) : undefined;
  if (product && own) noteBudgetUse(product, Number(own.count), units);
  return rows.length > 0;
}

/**
 * Reserves one static image asked for through a share-page pass: from this month's budget and from the part of it such
 * requests may use (`ANON_STATIC_IMAGE_FRACTION`), or from neither. So share links can never use up the whole budget.
 * Refuses (429) when either is used up, and (503) if the store cannot be reached.
 */
export async function spendAnonymousStaticImage(now = Date.now()): Promise<void> {
  const product: BudgetProduct = "mapbox-static-image";
  const cap = budgetCap(product);
  if (cap === null) return spendBudget(product, 1, now);
  const limits = [
    { key: rowKey(product, now), limit: cap },
    { key: anonRowKey(product, now), limit: Math.floor(cap * ANON_STATIC_IMAGE_FRACTION) },
  ];
  try {
    if (await takeAll(limits, 1, monthEnd(now), product)) return;
  } catch {
    throw storeBusy();
  }
  throw monthlyRefusal(usedUpMessage(product, now), now);
}

/**
 * Counts `units` of this month's usage with no cap and no refusal, for something that has already happened (a browser
 * has loaded the map, so refusing cannot undo it). `anonymous` counts into a separate row (see `mapLoadState`). Counting continues past the cap so the 70/80/95% states can be reached.
 * Answers 503 if the store cannot be reached.
 */
export async function recordUsage(product: BudgetProduct, units = 1, now = Date.now(), opts: { anonymous?: boolean } = {}): Promise<void> {
  if (!Number.isInteger(units) || units < 1) throw new TypeError(`recordUsage: units must be a positive integer, got ${units}`);
  const key = opts.anonymous ? anonRowKey(product, now) : rowKey(product, now);
  const resetAt = monthEnd(now);
  try {
    const rows = await prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "RateLimitCounter" ("key", "count", "resetAt") VALUES (${key}, ${units}, ${resetAt})
      ON CONFLICT ("key") DO UPDATE SET "count" = "count" + ${units}
      RETURNING "count"`;
    // The anonymous row is its own counter, not the product's total.
    if (!opts.anonymous && rows[0]) noteBudgetUse(product, Number(rows[0].count), units);
  } catch {
    throw storeBusy();
  }
}

/** Most signed-in map loads one account can add to the signed-in (all-off) counter in a month (3% of the 5,000 allowance). */
export const SIGNED_USER_MONTH_CAP = 150;
/** Most one address (IPv6 as its /48) can add to it in a month (10%), however many accounts it uses. */
export const SIGNED_ADDRESS_MONTH_CAP = 500;

/** Most static images one account can ask for through its signed-in passes in a month (3% of the 10,000 allowance). */
export const SIGNED_USER_STATIC_MONTH_CAP = 300;
/** Most one address (IPv6 as its /48) can ask for through signed-in passes in a month (10%), however many accounts it uses. */
export const SIGNED_ADDRESS_STATIC_MONTH_CAP = 1000;

/** `ipKey` gives an IPv6 as its /64 (`a:b:c:d::/64`); for this cap it is shortened further to the /48 (`a:b:c::/48`). */
function addressFor48(address: string): string {
  const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/i.exec(address);
  return m ? `${m[1]}:${m[2]}:${m[3]}::/48` : address;
}

const hash48 = (address: string, month: string) =>
  createHmac("sha256", process.env.NEXTAUTH_SECRET || fallbackSecret).update(`budget-address:${month}:${addressFor48(address)}`).digest("base64url");

/**
 * Decides whether one signed-in map load may count toward the signed-in counter (the one that can switch every map off):
 * only while this account has used under 150 this month and this address under 500. Both counters move in one statement
 * (same all-or-nothing pattern as `spendPaidCall`), so parallel pings cannot overshoot, and nothing moves when it answers
 * false; the caller then counts the load on the anonymous row instead. Stores only the one-way account code and a keyed
 * monthly hash of the address (the `budget-address` hash of the per-address budgets), never an address or an id.
 * Answers 503 if the store cannot be reached.
 */
export async function claimSignedMapLoad(userKey: string, address: string, now = Date.now()): Promise<boolean> {
  const month = monthKey(now);
  const limits = [
    { key: `budget-user-load:${month}:${userKey}`, limit: SIGNED_USER_MONTH_CAP },
    { key: `budget-ip-load:${month}:${hash48(address, month)}`, limit: SIGNED_ADDRESS_MONTH_CAP },
  ];
  try {
    return await takeAll(limits, 1, monthEnd(now));
  } catch {
    throw storeBusy();
  }
}

/**
 * Reserves one static image asked for through a signed-in pass: from this month's budget, the account's 300 and the
 * address's 1,000 together, or from none of them. Stores only the one-way account code and a keyed monthly hash of the
 * address. Refuses (429) if any has no room, and (503) if the store cannot be reached. The caller exempts the owner.
 */
export async function spendSignedStaticImage(userKey: string, address: string, now = Date.now()): Promise<void> {
  const product: BudgetProduct = "mapbox-static-image";
  const cap = budgetCap(product);
  if (cap === null) return spendBudget(product, 1, now);
  const month = monthKey(now);
  const { label } = BUDGETS[product];
  await takeOrExplain(
    [
      { key: rowKey(product, now), limit: cap, message: usedUpMessage(product, now) },
      { key: `budget-user-static:${month}:${userKey}`, limit: SIGNED_USER_STATIC_MONTH_CAP, message: `This account has reached this month's limit for ${label}. It resets on ${resetDate(now)} (UTC).` },
      { key: `budget-ip-static:${month}:${hash48(address, month)}`, limit: SIGNED_ADDRESS_STATIC_MONTH_CAP, message: networkMessage(label, now) },
    ],
    1,
    now,
    product,
  );
}

const networkMessage = (label: string, now: number) => `This network has reached this month's limit for ${label}. It resets on ${resetDate(now)} (UTC).`;

/**
 * Takes `units` from all of these monthly counters or from none, and on a refusal (429) gives the message of the first
 * listed counter without room. Answers 503 if the store cannot be reached.
 */
async function takeOrExplain(limits: { key: string; limit: number; message: string }[], units: number, now: number, product?: BudgetProduct): Promise<void> {
  try {
    if (await takeAll(limits, units, monthEnd(now), product)) return;
    const used = await prisma.rateLimitCounter.findMany({ where: { key: { in: limits.map((l) => l.key) } } });
    const counts = new Map(used.map((r) => [r.key, Number(r.count)]));
    const full = limits.find((l) => (counts.get(l.key) ?? 0) + units > l.limit) ?? limits[limits.length - 1]!;
    throw monthlyRefusal(full.message, now);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw storeBusy();
  }
}

const OWNER_TTL_MS = 5 * 60_000;
const ownerCache = new Map<string, { owner: boolean; at: number }>();

/** Test hook: forget cached owner lookups. */
export function clearOwnerCache(): void {
  ownerCache.clear();
}

/**
 * Whether this account is the owner. When OWNER_USER_ID is set it alone decides. Otherwise the account must have signed in with Google and its email must equal
 * OWNER_EMAIL (case-insensitive; cached for 5 minutes per instance), and nobody is the owner when that is unset too.
 */
export async function isOwner(userId: string): Promise<boolean> {
  // Answered before the cache, which holds results of the email comparison only.
  const ownerId = process.env.OWNER_USER_ID?.trim();
  if (ownerId) return userId === ownerId;
  const ownerEmail = process.env.OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) return false;
  const hit = ownerCache.get(userId);
  if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.owner;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, googleSub: true } });
  // Only an account Google verified: a password sign-up's email is unproven, so anyone could register the owner's address.
  const owner = Boolean(user?.googleSub) && user?.email.toLowerCase() === ownerEmail;
  ownerCache.set(userId, { owner, at: Date.now() });
  return owner;
}

/**
 * Who a paid call is charged to: the account whose monthly share it uses and the address of the client that asked, as
 * clientIp gives it. `address` is null only where no request of that account's asked (a visitor opening its share link).
 */
export type PaidBy = { userId: string; address: string | null };

// If NEXTAUTH_SECRET is missing (never in production: NextAuth refuses to run), address counts last one process only.
const fallbackSecret = randomBytes(32).toString("hex");

/** The counter row of one address, product and month. Only a keyed hash of the address is stored, different every month. */
function addressKey(product: BudgetProduct, address: string, now: number): string {
  const month = monthKey(now);
  const hash = createHmac("sha256", process.env.NEXTAUTH_SECRET || fallbackSecret).update(`budget-address:${month}:${address}`).digest("base64url");
  return `budget-ip:${product}:${month}:${hash}`;
}

/**
 * Reserves `units` for a call made for a user, before it is made: from the monthly budget, the user's share (30% of the
 * cap) and the asking address's allowance (60% of the cap) together, or from none of them. Refuses (429) if any has no
 * room, and (503) if the store cannot be reached. The owner and products without a cap are only counted in the budget,
 * and so is everything in fake externals mode.
 */
export async function spendPaidCall(product: BudgetProduct, paidBy: PaidBy, units = 1, now = Date.now()): Promise<void> {
  if (!Number.isInteger(units) || units < 1) throw new TypeError(`spendPaidCall: units must be a positive integer, got ${units}`);
  const limits = await paidLimits(product, paidBy, now);
  if (!limits) return spendBudget(product, units, now);
  await takeOrExplain(limits, units, now, product);
}

/** The counters a paid call of this product is taken from, in the order a refusal is explained; null when only the monthly budget counts (owner, no cap, fake externals). */
async function paidLimits(product: BudgetProduct, paidBy: PaidBy, now: number): Promise<{ key: string; limit: number; message: string }[] | null> {
  const cap = budgetCap(product);
  if (isFakeExternal() || cap === null || (await isOwner(paidBy.userId))) return null;
  const { label } = BUDGETS[product];
  return [
    { key: rowKey(product, now), limit: cap, message: usedUpMessage(product, now) },
    {
      key: `budget-user:${product}:${monthKey(now)}:${paidBy.userId}`,
      limit: Math.floor(cap * USER_SHARE_FRACTION),
      message: `You have used your share of ${label} for this month. It resets on ${resetDate(now)} (UTC).`,
    },
    ...(paidBy.address === null
      ? []
      : [{
          key: addressKey(product, paidBy.address, now),
          limit: Math.floor(cap * ADDRESS_SHARE_FRACTION),
          message: networkMessage(label, now),
        }]),
  ];
}

/**
 * Refuses (429, or 503 when the store cannot be reached) exactly as `spendPaidCall` would, but takes nothing: for an answer
 * that needs no paid call (a cached one), for the account's own share and its address's allowance. Without this, an account whose share is used up could still tell, from
 * "answered" or "refused", whether somebody else had asked the same thing lately.
 */
export async function assertPaidRoom(product: BudgetProduct, paidBy: PaidBy, units = 1, now = Date.now()): Promise<void> {
  // Not the app-wide row (the first): when that one is used up every account is refused on a miss, so a cached answer reveals nothing
  // about what this account's own use made possible, and serving it keeps the app working for everyone.
  const limits = (await paidLimits(product, paidBy, now))?.slice(1);
  if (!limits?.length) return;
  try {
    const used = await prisma.rateLimitCounter.findMany({ where: { key: { in: limits.map((l) => l.key) } } });
    const counts = new Map(used.map((r) => [r.key, Number(r.count)]));
    const full = limits.find((l) => (counts.get(l.key) ?? 0) + units > l.limit);
    if (full) throw monthlyRefusal(full.message, now);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw storeBusy();
  }
}

/** This month's usage for every product. */
export async function getBudgetUsage(now = Date.now()): Promise<BudgetUsage[]> {
  const rows = await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "budget:" } } });
  const counts = new Map(rows.map((r) => [r.key, r.count]));
  return PRODUCTS.map((product) => ({
    product,
    label: BUDGETS[product].label,
    used: Number(counts.get(rowKey(product, now)) ?? 0),
    ...(product === "mapbox-map-load" ? { anonymousUsed: Number(counts.get(anonRowKey(product, now)) ?? 0) } : {}),
    cap: budgetCap(product),
    allowance: BUDGETS[product].allowance,
    confirmed: BUDGETS[product].confirmed,
    resetsAt: monthEnd(now),
  }));
}

/**
 * Where map loads stand against the allowance: 70% warn, 80% shared trip pages off, 95% every map off. The first two use
 * signed-in plus anonymous (share-page) loads; only signed-in loads can reach 95%, since anyone can make anonymous pings.
 */
export async function mapLoadState(now = Date.now()): Promise<MapLoadState> {
  const allowance = BUDGETS["mapbox-map-load"].allowance;
  if (allowance === null) return "ok";
  try {
    const rows = await prisma.rateLimitCounter.findMany({ where: { key: { in: [rowKey("mapbox-map-load", now), anonRowKey("mapbox-map-load", now)] } } });
    const signed = Number(rows.find((r) => r.key === rowKey("mapbox-map-load", now))?.count ?? 0);
    const anonymous = Number(rows.find((r) => r.key === anonRowKey("mapbox-map-load", now))?.count ?? 0);
    if (signed / allowance >= 0.95) return "all-off";
    const share = (signed + anonymous) / allowance;
    if (share >= BUDGET_FRACTION) return "shared-off";
    if (share >= 0.7) return "warn";
  } catch {
    // Only decides the display, so fail open.
  }
  return "ok";
}
