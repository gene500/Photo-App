import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { createTestUser, resetDb } from "../../tests/helpers/db";
import {
  clearSecurityEventMemory,
  recordSecurityEvent,
  SECURITY_EVENT_MAX_PER_KIND,
  SECURITY_EVENT_MAX_ROWS,
  SECURITY_EVENT_PROTECTED_KINDS,
  SECURITY_EVENT_PROTECTED_PER_KIND,
  SECURITY_EVENT_RETENTION_MS,
  sweepSecurityEvents,
} from "./security-events";

const HOUR = 60 * 60 * 1000;
const rows = () => prisma.securityEvent.findMany({ orderBy: { createdAt: "asc" } });

describe("recordSecurityEvent", () => {
  beforeEach(async () => {
    await resetDb();
    clearSecurityEventMemory();
  });

  it("stores the kind, the account and a vocabulary detail", async () => {
    const u = await createTestUser();
    await recordSecurityEvent("sessions_revoked", { userId: u.id, detail: "password_changed" });
    const [row] = await rows();
    expect(row).toMatchObject({ kind: "sessions_revoked", userId: u.id, detail: "password_changed" });
  });

  it("drops a detail that is not in the vocabulary (free text, an email, an address)", async () => {
    for (const bad of ["me@example.com", "203.0.113.9", "anything else"]) {
      clearSecurityEventMemory();
      await prisma.securityEvent.deleteMany();
      await recordSecurityEvent("login_locked", { detail: bad });
      const [row] = await rows();
      expect(row?.detail).toBeNull();
    }
  });

  it("records the same kind and account once an hour, again after it", async () => {
    const u = await createTestUser();
    const t = 1_800_000_000_000;
    await recordSecurityEvent("rate_limit_burst", { userId: u.id }, t);
    await recordSecurityEvent("rate_limit_burst", { userId: u.id }, t + 1000);
    expect(await prisma.securityEvent.count()).toBe(1);
    // Another instance (empty memory) still sees the stored row.
    clearSecurityEventMemory();
    await recordSecurityEvent("rate_limit_burst", { userId: u.id }, t + 2000);
    expect(await prisma.securityEvent.count()).toBe(1);
    await recordSecurityEvent("rate_limit_burst", { userId: u.id }, t + HOUR + 5000);
    expect(await prisma.securityEvent.count()).toBe(2);
    // Another account or detail is its own event.
    const other = await createTestUser();
    await recordSecurityEvent("rate_limit_burst", { userId: other.id }, t + 10);
    expect(await prisma.securityEvent.count()).toBe(3);
  });

  it("keeps only the newest rows (of the kinds an outsider can trigger)", async () => {
    const base = new Date("2026-12-01T00:00:00Z").getTime();
    const kinds = ["login_locked", "signup_blocked", "invite_accept_burst", "sessions_revoked", "rate_limit_burst"] as const;
    await prisma.securityEvent.createMany({
      data: Array.from({ length: SECURITY_EVENT_MAX_ROWS + 20 }, (_, i) => ({ kind: kinds[i % kinds.length]!, createdAt: new Date(base + i * 1000) })),
    });
    await recordSecurityEvent("login_locked", {}, base + 10_000_000);
    const reserved = SECURITY_EVENT_PROTECTED_KINDS.length * SECURITY_EVENT_PROTECTED_PER_KIND;
    expect(await prisma.securityEvent.count()).toBe(SECURITY_EVENT_MAX_ROWS - reserved);
    expect((await rows()).at(-1)?.kind).toBe("login_locked");
  });

  it("a flood of attacker-triggerable events never pushes out cron_failed or budget rows (SEC2-D2)", async () => {
    const base = new Date("2026-12-01T00:00:00Z").getTime();
    await prisma.securityEvent.createMany({
      data: [
        { kind: "budget_95", detail: "flickr", createdAt: new Date(base) },
        { kind: "cron_failed", detail: "photo_cleanup", createdAt: new Date(base + 1) },
      ],
    });
    const kinds = ["login_locked", "signup_blocked", "invite_accept_burst", "sessions_revoked", "rate_limit_burst"] as const;
    await prisma.securityEvent.createMany({
      data: Array.from({ length: 300 }, (_, i) => ({ kind: kinds[i % kinds.length]!, createdAt: new Date(base + 1000 + i * 1000) })),
    });
    for (const k of kinds) await recordSecurityEvent(k, {}, base + 10_000_000);
    const all = await rows();
    expect(all.filter((r) => r.kind === "budget_95")).toHaveLength(1);
    expect(all.filter((r) => r.kind === "cron_failed")).toHaveLength(1);
    expect(all.length).toBeLessThanOrEqual(SECURITY_EVENT_MAX_ROWS);
  });

  it("a protected kind keeps its own cap", async () => {
    const base = new Date("2026-12-01T00:00:00Z").getTime();
    await prisma.securityEvent.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({ kind: "cron_failed", createdAt: new Date(base + i * 1000) })),
    });
    await recordSecurityEvent("cron_failed", {}, base + 10_000_000);
    expect(await prisma.securityEvent.count({ where: { kind: "cron_failed" } })).toBe(SECURITY_EVENT_PROTECTED_PER_KIND);
  });

  it("one kind cannot flush the others: it keeps at most 24 rows and an older login_locked survives", async () => {
    const base = new Date("2026-12-01T00:00:00Z").getTime();
    await prisma.securityEvent.create({ data: { kind: "login_locked", createdAt: new Date(base) } });
    await prisma.securityEvent.createMany({
      data: Array.from({ length: 250 }, (_, i) => ({ kind: "rate_limit_burst", createdAt: new Date(base + (i + 1) * 1000) })),
    });
    await recordSecurityEvent("rate_limit_burst", { detail: undefined }, base + 10_000_000);
    const all = await rows();
    expect(all.filter((r) => r.kind === "rate_limit_burst")).toHaveLength(SECURITY_EVENT_MAX_PER_KIND);
    expect(all.filter((r) => r.kind === "login_locked")).toHaveLength(1);
    expect(all.length).toBeLessThanOrEqual(SECURITY_EVENT_MAX_ROWS);
  });

  it("never throws or rejects when the database fails", async () => {
    const spy = vi.spyOn(prisma.securityEvent, "findFirst").mockRejectedValue(new Error("db down"));
    await expect(recordSecurityEvent("login_locked", {})).resolves.toBeUndefined();
    spy.mockRestore();
    // A failed attempt does not block a later one.
    await recordSecurityEvent("login_locked", {});
    expect(await prisma.securityEvent.count()).toBe(1);
  });

  it("never throws for an unknown account id (foreign key)", async () => {
    await expect(recordSecurityEvent("login_locked", { userId: "no-such-user" })).resolves.toBeUndefined();
  });

  it("survives an account being deleted: the event stays with no account", async () => {
    const u = await createTestUser();
    await recordSecurityEvent("sessions_revoked", { userId: u.id, detail: "sign_out_everywhere" });
    await prisma.user.delete({ where: { id: u.id } });
    expect((await rows())[0]?.userId).toBeNull();
  });
});

describe("sweepSecurityEvents", () => {
  beforeEach(resetDb);
  it("removes events older than 30 days only", async () => {
    const now = Date.now();
    await prisma.securityEvent.createMany({
      data: [
        { kind: "cron_failed", createdAt: new Date(now - SECURITY_EVENT_RETENTION_MS - 1000) },
        { kind: "cron_failed", createdAt: new Date(now - 1000) },
      ],
    });
    expect(await sweepSecurityEvents(now)).toBe(1);
    expect(await prisma.securityEvent.count()).toBe(1);
  });
});
