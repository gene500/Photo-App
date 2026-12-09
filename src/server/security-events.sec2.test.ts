import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "./db";
import { createTestUser, resetDb } from "../../tests/helpers/db";
import {
  clearSecurityEventMemory,
  recordSecurityEvent,
  SECURITY_EVENT_DEDUPE_MS,
  SECURITY_EVENT_KINDS,
  SECURITY_EVENT_MAX_PER_KIND,
  SECURITY_EVENT_MAX_ROWS,
  SECURITY_EVENT_PROTECTED_KINDS,
  SECURITY_EVENT_PROTECTED_PER_KIND,
  type SecurityEventKind,
} from "./security-events";

/**
 * SEC2 round 2 (T27-2): random floods of security events. Invariants: the total never passes the cap; no kind passes its
 * per-kind cap; the protected kinds (which an outsider cannot trigger) keep exactly their newest min(n, 20) rows whatever
 * else floods in.
 */
const HOUR = SECURITY_EVENT_DEDUPE_MS;

describe("SEC2 security event floods", () => {
  beforeEach(async () => {
    await resetDb();
    clearSecurityEventMemory();
  });

  it("random floods keep the caps and every protected event", async () => {
    for (let i = 0; i < 6; i++) await createTestUser();
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ kind: fc.constantFrom(...SECURITY_EVENT_KINDS), user: fc.nat(5), detail: fc.constantFrom(undefined, "account", "address", "email_locked", "not-allowed"), protectedBurst: fc.nat(3) }), { minLength: 20, maxLength: 160 }),
        async (seq) => {
          await prisma.securityEvent.deleteMany();
          clearSecurityEventMemory();
          const users = await prisma.user.findMany({ take: 6, select: { id: true } });
          let t = Date.UTC(2026, 11, 1);
          const protectedTimes = new Map<SecurityEventKind, number[]>();
          for (const e of seq) {
            // Attacker floods: many events of the same kind, each in a new hour so none is a duplicate.
            const n = SECURITY_EVENT_PROTECTED_KINDS.includes(e.kind) ? 1 + e.protectedBurst : 1 + (e.user % 3);
            for (let i = 0; i < n; i++) {
              t += HOUR + 1;
              await recordSecurityEvent(e.kind, { userId: users[e.user]?.id ?? null, detail: e.detail }, t);
              if (SECURITY_EVENT_PROTECTED_KINDS.includes(e.kind)) protectedTimes.set(e.kind, [...(protectedTimes.get(e.kind) ?? []), t]);
            }
          }
          const rows = await prisma.securityEvent.findMany();
          expect(rows.length).toBeLessThanOrEqual(SECURITY_EVENT_MAX_ROWS);
          for (const k of SECURITY_EVENT_KINDS) {
            const mine = rows.filter((r) => r.kind === k);
            const cap = SECURITY_EVENT_PROTECTED_KINDS.includes(k) ? SECURITY_EVENT_PROTECTED_PER_KIND : SECURITY_EVENT_MAX_PER_KIND;
            expect(mine.length).toBeLessThanOrEqual(cap);
          }
          for (const [k, times] of protectedTimes) {
            const kept = rows.filter((r) => r.kind === k).map((r) => r.createdAt.getTime()).sort((a, b) => a - b);
            expect(kept).toEqual(times.slice(-SECURITY_EVENT_PROTECTED_PER_KIND));
          }
          // Only details from the fixed vocabulary are stored.
          for (const r of rows) expect(r.detail === null || r.detail !== "not-allowed").toBe(true);
        },
      ),
      { numRuns: 25, seed: 20261207, endOnFailure: true },
    );
  }, 900_000);

  it("a huge one-kind flood never pushes out any other kind", async () => {
    const victim = await createTestUser();
    let t = Date.UTC(2026, 11, 1);
    for (const k of SECURITY_EVENT_KINDS) await recordSecurityEvent(k, { userId: victim.id }, (t += HOUR + 1));
    for (let i = 0; i < 400; i++) await recordSecurityEvent("rate_limit_burst", { userId: null }, (t += HOUR + 1));
    const kinds = new Set((await prisma.securityEvent.findMany({ select: { kind: true } })).map((r) => r.kind));
    expect([...kinds].sort()).toEqual([...SECURITY_EVENT_KINDS].sort());
  }, 300_000);

  // R2-3 probe: expected to fail. Two attacker-triggerable kinds at their per-kind cap (60 + 60) fill the whole
  // unprotected share (200 - 4 x 20 = 120), so the newest login_locked / invite_accept_burst record is deleted.
  it("R2-3: a flood of two attacker-triggerable kinds does not push out the other unprotected kinds", async () => {
    const victim = await createTestUser();
    let t = Date.UTC(2026, 11, 1);
    await recordSecurityEvent("login_locked", { userId: victim.id, detail: "account" }, (t += HOUR + 1));
    await recordSecurityEvent("invite_accept_burst", { userId: victim.id, detail: "address" }, (t += HOUR + 1));
    for (let i = 0; i < SECURITY_EVENT_MAX_PER_KIND; i++) {
      await recordSecurityEvent("sessions_revoked", { userId: null, detail: "sign_out_everywhere" }, (t += HOUR + 1));
      await recordSecurityEvent("rate_limit_burst", { userId: null }, (t += HOUR + 1));
    }
    const kinds = new Set((await prisma.securityEvent.findMany({ select: { kind: true } })).map((r) => r.kind));
    expect(kinds.has("login_locked")).toBe(true);
    expect(kinds.has("invite_accept_burst")).toBe(true);
  }, 300_000);
});
