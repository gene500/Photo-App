import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/photos", () => ({ removeUnusedPhotos: vi.fn().mockResolvedValue(0), retryPendingDeletions: vi.fn().mockResolvedValue({ removed: 0, failed: 0, gaveUp: 0 }) }));
vi.mock("@/server/shared-limit", () => ({ sweepSharedLimits: vi.fn() }));
vi.mock("@/server/suggestions/shared-cache", () => ({ sweepSuggestionCache: vi.fn() }));
import { removeUnusedPhotos } from "@/server/photos";
import { prisma } from "@/server/db";
import { clearSecurityEventMemory } from "@/server/security-events";
import * as events from "@/server/security-events";
import { createTestUser, resetDb } from "../../../../../tests/helpers/db";
import { GET } from "./route";

const run = () => GET(new Request("http://localhost/api/cron/photo-cleanup", { headers: { authorization: "Bearer s3cret-value" } }));
const DAY = 24 * 60 * 60 * 1000;

describe("photo-cleanup cron: security events", () => {
  beforeEach(async () => {
    await resetDb();
    clearSecurityEventMemory();
    vi.stubEnv("CRON_SECRET", "s3cret-value");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("removes events older than 30 days and keeps newer ones", async () => {
    await prisma.securityEvent.createMany({
      data: [
        { kind: "login_locked", createdAt: new Date(Date.now() - 31 * DAY) },
        { kind: "login_locked", createdAt: new Date(Date.now() - 29 * DAY) },
      ],
    });
    expect((await run()).status).toBe(200);
    expect(await prisma.securityEvent.count()).toBe(1);
  });

  it("deletes invitations used up or expired for 30 days, and keeps live and recently expired ones", async () => {
    const owner = await createTestUser();
    const trip = await prisma.trip.create({ data: { userId: owner.id, name: "T", plannedDate: new Date("2026-07-01") } });
    const base = { tripId: trip.id, createdById: owner.id, email: "x@example.com" as string | null };
    await prisma.tripInvite.createMany({
      data: [
        { ...base, tokenHash: "live", expiresAt: new Date(Date.now() + DAY), maxUses: 1 },
        { ...base, tokenHash: "recent", expiresAt: new Date(Date.now() - 5 * DAY), maxUses: 1 },
        { ...base, tokenHash: "old", expiresAt: new Date(Date.now() - 31 * DAY), maxUses: 1 },
        { ...base, tokenHash: "used", expiresAt: new Date(Date.now() + DAY), maxUses: 1, uses: 1 },
        { ...base, tokenHash: "linkpart", email: null, expiresAt: new Date(Date.now() + DAY), maxUses: 5, uses: 2 },
        { ...base, tokenHash: "linkfull", email: null, expiresAt: new Date(Date.now() + DAY), maxUses: 5, uses: 5 },
      ],
    });
    expect((await run()).status).toBe(200);
    expect((await prisma.tripInvite.findMany({ orderBy: { tokenHash: "asc" } })).map((i) => i.tokenHash)).toEqual(["linkpart", "live", "recent"]);
  });

  it("a failing event cleanup does not fail the run, and is noted as cron_failed", async () => {
    vi.spyOn(events, "sweepSecurityEvents").mockRejectedValue(new Error("boom"));
    const res = await run();
    expect(res.status).toBe(200);
    const rows = await prisma.securityEvent.findMany();
    expect(rows.map((r) => [r.kind, r.detail])).toEqual([["cron_failed", "security_events_cleanup"]]);
  });

  it("a failing photo cleanup still answers 500 and is noted as cron_failed", async () => {
    vi.mocked(removeUnusedPhotos).mockRejectedValueOnce(new Error("blob down"));
    const res = await run();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Cleanup failed" });
    const rows = await prisma.securityEvent.findMany();
    expect(rows.map((r) => [r.kind, r.detail])).toEqual([["cron_failed", "photo_cleanup"]]);
  });
});
