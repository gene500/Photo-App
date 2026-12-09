import { Prisma } from "@/generated/prisma/client";
import { prisma } from "./db";
import { HttpError } from "./http";
import { disabled, hit, isBlocked, peek, POLICIES, resetLimit, unhit, type PolicyName } from "./rate-limit";
import type { LimitResult as BaseResult } from "./rate-limit";

/** `unavailable` marks a refusal because the shared store could not be reached (fail closed), not because the limit was reached. */
type LimitResult = BaseResult | { ok: false; retryAfter: number; unavailable: true };

/**
 * Rate limits for the auth-sensitive policies, counted in the database so they hold across serverless instances
 * (the in-memory limiter alone gives each warm instance its own counters). The in-memory limiter still runs first as
 * a free fast path; the database is the source of truth. If the database is unreachable the in-memory result stands,
 * so a database outage never locks everyone out of logging in.
 */

const rowKey = (name: PolicyName, key: string) => `${name}:${key}`;
const fail = (retryAfterMs: number): LimitResult => ({ ok: false, retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)) });

const UNAVAILABLE_RETRY_S = 5;

/** Counts one hit (or `units` at once) in the shared store and reports whether it is still within the limit. */
export async function hitShared(name: PolicyName, key: string, now = Date.now(), opts: { failClosed?: boolean; units?: number } = {}): Promise<LimitResult> {
  if (disabled()) return { ok: true };
  const units = opts.units ?? 1;
  const local = hit(name, key, now, units);
  if (!local.ok) return local;
  const { limit, windowMs } = POLICIES[name];
  if (Math.random() < 0.01) void sweepSharedLimits(now);
  try {
    // One statement, so concurrent requests cannot both read the same count: it starts a fresh window when the old one
    // has ended, and otherwise adds to it.
    const rows = await prisma.$queryRaw<{ count: number; resetAt: bigint | number }[]>`
      INSERT INTO "RateLimitCounter" ("key", "count", "resetAt") VALUES (${rowKey(name, key)}, ${units}, ${now + windowMs})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "resetAt" <= ${now} THEN ${units} ELSE "count" + ${units} END,
        "resetAt" = CASE WHEN "resetAt" <= ${now} THEN ${now + windowMs} ELSE "resetAt" END
      RETURNING "count", "resetAt"`;
    const row = rows[0];
    if (row && Number(row.count) > limit) return fail(Number(row.resetAt) - now);
  } catch {
    // Database unavailable: fall back to the in-memory answer above, unless the caller guards a paid service.
    if (opts.failClosed) return { ok: false, retryAfter: UNAVAILABLE_RETRY_S, unavailable: true };
  }
  return { ok: true };
}

type TakeResult = { ok: true } | { ok: false; retryAfter: number; refusedBy: PolicyName } | { ok: false; retryAfter: number; unavailable: true };

/**
 * Takes `units` from every one of these counters, or from none when any has no room: a refused request is counted
 * nowhere (not in memory either), so it cannot push a counter over its limit and block a smaller request that fits.
 * `refusedBy` is the first listed counter without room. Database only, and refused when it cannot be reached.
 */
export async function takeShared(limits: { name: PolicyName; key: string }[], units = 1, now = Date.now()): Promise<TakeResult> {
  if (disabled()) return { ok: true };
  if (Math.random() < 0.01) void sweepSharedLimits(now);
  const wanted = limits.map((l) => ({ name: l.name, key: rowKey(l.name, l.key), ...POLICIES[l.name] }));
  try {
    // One statement: SQLite reads every row's room before it writes any, and no other write can come in between. A row
    // whose window has ended counts as empty and starts a new one.
    const rows = await prisma.$queryRaw<{ key: string }[]>`
      WITH "wanted" ("key", "lim", "fresh") AS (VALUES ${Prisma.join(wanted.map((w) => Prisma.sql`(${w.key}, ${w.limit}, ${now + w.windowMs})`))})
      INSERT INTO "RateLimitCounter" ("key", "count", "resetAt")
      SELECT "key", ${units}, "fresh" FROM "wanted"
      WHERE NOT EXISTS (
        SELECT 1 FROM "wanted" AS w LEFT JOIN "RateLimitCounter" AS c ON c."key" = w."key" AND c."resetAt" > ${now}
        WHERE COALESCE(c."count", 0) + ${units} > w."lim")
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "resetAt" <= ${now} THEN ${units} ELSE "count" + ${units} END,
        "resetAt" = CASE WHEN "resetAt" <= ${now} THEN excluded."resetAt" ELSE "resetAt" END
      RETURNING "key"`;
    if (rows.length > 0) return { ok: true };
    const held = await prisma.rateLimitCounter.findMany({ where: { key: { in: wanted.map((w) => w.key) } } });
    for (const w of wanted) {
      const row = held.find((r) => r.key === w.key && Number(r.resetAt) > now);
      if ((row?.count ?? 0) + units > w.limit) {
        return { ok: false, refusedBy: w.name, retryAfter: Math.max(1, Math.ceil((row ? Number(row.resetAt) - now : w.windowMs) / 1000)) };
      }
    }
    // The window that refused it ended between the two queries.
    return { ok: false, refusedBy: wanted[0]!.name, retryAfter: 1 };
  } catch {
    return { ok: false, retryAfter: UNAVAILABLE_RETRY_S, unavailable: true };
  }
}

/** Whether the next hit would be refused, without counting it. */
export async function isBlockedShared(name: PolicyName, key: string, now = Date.now()): Promise<LimitResult> {
  if (disabled()) return { ok: true };
  const local = isBlocked(name, key, now);
  if (!local.ok) return local;
  try {
    const row = await prisma.rateLimitCounter.findUnique({ where: { key: rowKey(name, key) } });
    if (row && Number(row.resetAt) > now && row.count >= POLICIES[name].limit) return fail(Number(row.resetAt) - now);
  } catch {
    // Database unavailable: keep the in-memory answer.
  }
  return { ok: true };
}

/** Hits counted in the current window (the larger of this instance's and the shared count), without counting one. */
export async function peekShared(name: PolicyName, key: string, now = Date.now()): Promise<number> {
  if (disabled()) return 0;
  let count = peek(name, key, now);
  try {
    const row = await prisma.rateLimitCounter.findUnique({ where: { key: rowKey(name, key) } });
    if (row && Number(row.resetAt) > now) count = Math.max(count, row.count);
  } catch {
    // Database unavailable: keep the in-memory count.
  }
  return count;
}

/** Gives back one hit counted by `hitShared` (never below zero), for a reserved attempt that did not fail. */
export async function releaseShared(name: PolicyName, key: string, now = Date.now()): Promise<void> {
  unhit(name, key, now);
  if (disabled()) return;
  try {
    await prisma.$executeRaw`UPDATE "RateLimitCounter" SET "count" = "count" - 1 WHERE "key" = ${rowKey(name, key)} AND "resetAt" > ${now} AND "count" > 0`;
  } catch {
    // Best effort.
  }
}

/** Gives back `units` taken by `takeShared` from one counter (never below zero, only inside its live window). Best effort. */
export async function giveBackSharedUnits(name: PolicyName, key: string, units: number, now = Date.now()): Promise<void> {
  if (disabled() || !(units > 0)) return;
  try {
    await prisma.$executeRaw`UPDATE "RateLimitCounter" SET "count" = MAX(0, "count" - ${units}) WHERE "key" = ${rowKey(name, key)} AND "resetAt" > ${now}`;
  } catch {
    // Best effort.
  }
}

export async function resetShared(name: PolicyName, key: string): Promise<void> {
  resetLimit(name, key);
  if (disabled()) return;
  try {
    await prisma.rateLimitCounter.deleteMany({ where: { key: rowKey(name, key) } });
  } catch {
    // Best effort.
  }
}

/** Like `enforceLimit`, but shared across instances. Throws a 429 when over the limit. */
export async function enforceSharedLimit(name: PolicyName, key: string, now = Date.now()): Promise<void> {
  const r = await hitShared(name, key, now);
  if (!r.ok) {
    throw new HttpError(429, POLICIES[name].message, r.retryAfter);
  }
}

/**
 * For routes that spend paid-service quota (Mapbox, Flickr): counted in the shared database like the auth limits, and if
 * the database cannot be reached the request is refused (503) instead of allowed, so an outage cannot lift the cap.
 */
export async function enforcePaidLimit(name: PolicyName, key: string, now = Date.now()): Promise<void> {
  const r = await hitShared(name, key, now, { failClosed: true });
  if (r.ok) return;
  if ("unavailable" in r) throw new HttpError(503, "The service is busy right now. Try again in a moment.", r.retryAfter);
  throw new HttpError(429, POLICIES[name].message, r.retryAfter);
}

/** Removes expired counters. Called opportunistically; the table stays small because rows only exist for active keys. */
export async function sweepSharedLimits(now = Date.now()): Promise<void> {
  try {
    await prisma.rateLimitCounter.deleteMany({ where: { resetAt: { lte: now } } });
  } catch {
    // Best effort.
  }
}
