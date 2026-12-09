import { after } from "next/server";
import { prisma } from "./db";
import { BUDGETS } from "./budget-config";

/**
 * Suspicious-activity notes for the app owner (see /api/owner/security-events). There is no email provider, so events are
 * kept in the database and read inside the app. What is kept is deliberately small: a kind from a fixed list, the
 * account it concerns (an id, never an email), and a `detail` from a fixed vocabulary. Never an address, token, password,
 * hash or anything a visitor typed.
 */

export const SECURITY_EVENT_KINDS = [
  "login_locked",
  "signup_blocked",
  "invite_accept_burst",
  "budget_70",
  "budget_80",
  "budget_95",
  "sessions_revoked",
  "rate_limit_burst",
  "cron_failed",
] as const;
export type SecurityEventKind = (typeof SECURITY_EVENT_KINDS)[number];

/** Every `detail` that may be stored. Anything else is dropped (the event is still recorded without it). */
export const SECURITY_EVENT_DETAILS: ReadonlySet<string> = new Set([
  "email_locked",
  "address_limit",
  "email_limit",
  "account",
  "password_proof",
  "address",
  "sign_out_everywhere",
  "password_changed",
  "photo_cleanup",
  "security_events_cleanup",
  "invites_cleanup",
  ...Object.keys(BUDGETS),
]);

/** At most this many rows are kept (the newest), and none older than the retention below. */
export const SECURITY_EVENT_MAX_ROWS = 200;
/**
 * No single attacker-triggerable kind may take more than this many rows. The unprotected kinds (5) times this cap
 * equals the share left after the protected kinds (200 - 4 x 20 = 120), so no combination of flooding kinds can fill
 * the share and push another kind's rows out: each kind keeps its own newest rows (a fair share by construction).
 */
export const SECURITY_EVENT_MAX_PER_KIND = 24;
/**
 * Kinds an outsider cannot make happen (the app's own failures and budget alerts). They have a reserved share of the rows:
 * the total trim below only ever deletes the other kinds, so a flood of attacker-triggerable events (many accounts,
 * many addresses) can never push these out. Each of them keeps at most SECURITY_EVENT_PROTECTED_PER_KIND rows.
 */
export const SECURITY_EVENT_PROTECTED_KINDS: readonly SecurityEventKind[] = ["cron_failed", "budget_70", "budget_80", "budget_95"];
export const SECURITY_EVENT_PROTECTED_PER_KIND = 20;
export const SECURITY_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The same kind, account and detail is recorded at most once in this time. */
export const SECURITY_EVENT_DEDUPE_MS = 60 * 60 * 1000;

// Per instance, so a repeat on a busy instance costs no database read at all.
const g = globalThis as unknown as { __securityEventSeen?: Map<string, number> };
const seen = (g.__securityEventSeen ??= new Map<string, number>());
// In-memory counters for "many in an hour" events. Per instance, like the per-minute limiter: it only decides when to tell the owner.
const bursts = (g as unknown as { __securityBursts?: Map<string, { count: number; resetAt: number }> }).__securityBursts ??= new Map();


/** Test hook: forget what was recorded recently. */
export function clearSecurityEventMemory(): void {
  seen.clear();
  bursts.clear();
}

async function record(kind: SecurityEventKind, userId: string | null, detail: string | null, now: number): Promise<void> {
  const key = `${kind}|${userId ?? ""}|${detail ?? ""}`;
  const last = seen.get(key);
  if (last !== undefined && now - last < SECURITY_EVENT_DEDUPE_MS) return;
  seen.set(key, now);
  if (seen.size > 1000) for (const [k, at] of seen) if (now - at >= SECURITY_EVENT_DEDUPE_MS) seen.delete(k);
  try {
    // Another instance may have recorded it already.
    const recent = await prisma.securityEvent.findFirst({
      where: { kind, userId, detail, createdAt: { gt: new Date(now - SECURITY_EVENT_DEDUPE_MS) } },
      select: { id: true },
    });
    if (recent) return;
    await prisma.securityEvent.create({ data: { kind, userId, detail, createdAt: new Date(now) } });
    const newest = [{ createdAt: "desc" as const }, { id: "desc" as const }];
    const protectedKind = SECURITY_EVENT_PROTECTED_KINDS.includes(kind);
    const perKind = protectedKind ? SECURITY_EVENT_PROTECTED_PER_KIND : SECURITY_EVENT_MAX_PER_KIND;
    const ofKind = await prisma.securityEvent.findMany({ where: { kind }, orderBy: newest, skip: perKind, take: 500, select: { id: true } });
    if (ofKind.length > 0) await prisma.securityEvent.deleteMany({ where: { id: { in: ofKind.map((r) => r.id) } } });
    // The total applies to the attacker-triggerable kinds only, after the share reserved for the protected ones.
    const reserved = SECURITY_EVENT_PROTECTED_KINDS.length * SECURITY_EVENT_PROTECTED_PER_KIND;
    const extra = await prisma.securityEvent.findMany({
      where: { kind: { notIn: [...SECURITY_EVENT_PROTECTED_KINDS] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: SECURITY_EVENT_MAX_ROWS - reserved,
      take: 500,
      select: { id: true },
    });
    if (extra.length > 0) await prisma.securityEvent.deleteMany({ where: { id: { in: extra.map((r) => r.id) } } });
  } catch {
    seen.delete(key); // nothing was stored, so let a later attempt try again
  }
}

/**
 * Records one event. Best effort: it never throws and the returned promise never rejects, so a caller can ignore it
 * (`void recordSecurityEvent(...)`) and the request is not slowed or changed. Inside a request it also asks Next to keep
 * the work alive until it has finished, so a serverless instance is not frozen halfway.
 */
export function recordSecurityEvent(kind: SecurityEventKind, opts: { userId?: string | null; detail?: string } = {}, now = Date.now()): Promise<void> {
  let work: Promise<void>;
  try {
    const detail = opts.detail !== undefined && SECURITY_EVENT_DETAILS.has(opts.detail) ? opts.detail : null;
    work = record(kind, opts.userId ?? null, detail, now).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
  try {
    after(() => work);
  } catch {
    // Outside a request (a script or a test): the promise simply runs.
  }
  return work;
}

/** Counts one occurrence of `name` for `key` (an id or an address, kept in memory only) and is true when it is the `limit`-th within the hour. */
export function countBurst(name: string, key: string, limit: number, now = Date.now()): boolean {
  const id = `${name}|${key}`;
  let b = bursts.get(id);
  if (!b || b.resetAt <= now) {
    if (bursts.size >= 5000) for (const [k, v] of bursts) if (v.resetAt <= now) bursts.delete(k);
    if (bursts.size >= 5000) return false; // full of live keys: stop counting rather than grow
    b = { count: 0, resetAt: now + SECURITY_EVENT_DEDUPE_MS };
    bursts.set(id, b);
  }
  b.count++;
  return b.count === limit;
}

/** Removes events past the retention window (the daily cleanup). Returns how many were removed. */
export async function sweepSecurityEvents(now = Date.now()): Promise<number> {
  const { count } = await prisma.securityEvent.deleteMany({ where: { createdAt: { lt: new Date(now - SECURITY_EVENT_RETENTION_MS) } } });
  return count;
}
