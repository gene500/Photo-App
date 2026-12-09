import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { prisma } from "./db";
import { HttpError } from "./http-error";
import { createTrip, deleteTrip, getTrip, getTripVersion, listTrips, updateTrip } from "./trips";
import { addStop, deleteStop, getEditableStop, getOwnedStop, reorderStops, StopsChangedError, swapStopPhoto, updateStopCascade } from "./stops";
import { createShareToken, revokeShareToken, shareStatus } from "./share";
import { acceptInvite, createInvite, listInvites, removeMember } from "./invites";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

/**
 * SEC2 round 2 (T27-2): random role x operation sequences against one shared trip. Invariants: a non-member (stranger
 * or removed editor) never reads or changes anything and is never told the trip exists (no 403); an editor never receives
 * a photo URL, the share token or invitation data and cannot do owner-only things; stop order stays a permutation of
 * 0..n-1; the version string changes on every change that succeeded.
 */
const pin = (name: string) => ({ name, lat: 37, lng: -119.5, source: "manual" as const }) as Parameters<typeof addStop>[2];
type Role = "owner" | "editor" | "removed" | "stranger";
const ROLES: Role[] = ["owner", "editor", "removed", "stranger"];

async function world() {
  const owner = await createTestUser();
  const editor = await createTestUser();
  const removed = await createTestUser();
  const stranger = await createTestUser();
  const trip = await createTrip(owner.id, sampleTripInput);
  for (let i = 0; i < 3; i++) await addStop(owner.id, trip.id, pin(`s${i}`));
  const first = await prisma.stop.findFirst({ where: { tripId: trip.id }, orderBy: { order: "asc" } });
  await prisma.stop.update({ where: { id: first!.id }, data: { photoUrl: "/api/uploads/00000000-0000-4000-8000-000000000000.jpg" } });
  await createShareToken(owner.id, trip.id);
  await acceptInvite(editor.id, { token: (await createInvite(owner.id, trip.id, { maxUses: 2 }))!.token });
  await acceptInvite(removed.id, { token: (await createInvite(owner.id, trip.id, { maxUses: 2 }))!.token });
  await removeMember(owner.id, trip.id, removed.id);
  await createInvite(owner.id, trip.id, { maxUses: 3 }); // a live invitation that must never reach a non-owner
  return { ids: { owner: owner.id, editor: editor.id, removed: removed.id, stranger: stranger.id } as Record<Role, string>, tripId: trip.id };
}

async function snapshot(tripId: string) {
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, include: { stops: { orderBy: { id: "asc" } }, members: { orderBy: { userId: "asc" } }, invites: { orderBy: { id: "asc" } } } });
  return JSON.stringify(trip);
}

const OPS = ["getTrip", "listTrips", "rename", "addStop", "renameStop", "visitStop", "deleteStop", "reorder", "version", "editableStop", "ownedStop", "deleteTrip", "share", "unshare", "shareStatus", "listInvites", "createInvite", "removeEditor"] as const;
type Op = (typeof OPS)[number];
const MUTATING: ReadonlySet<Op> = new Set(["rename", "addStop", "renameStop", "visitStop", "deleteStop", "reorder", "share", "unshare", "createInvite", "removeEditor", "deleteTrip"]);
const OWNER_ONLY: ReadonlySet<Op> = new Set(["ownedStop", "deleteTrip", "share", "unshare", "shareStatus", "listInvites", "createInvite", "removeEditor"]);

/** Runs one operation and returns its result, or the HttpError status it threw; null/false mean "not found". */
async function run(op: Op, userId: string, tripId: string, editorId: string, pick: number, perm: number[]): Promise<unknown> {
  const stops = await prisma.stop.findMany({ where: { tripId }, orderBy: { order: "asc" } });
  const stop = stops.length ? stops[pick % stops.length]! : null;
  const stopId = stop?.id ?? "missing-stop";
  try {
    switch (op) {
      case "getTrip": return await getTrip(userId, tripId);
      case "listTrips": return (await listTrips(userId)).filter((t) => t.id === tripId);
      case "rename": return await updateTrip(userId, tripId, { name: `n${pick}-${Date.now()}` });
      case "addStop": return stops.length >= 20 ? "skip" : await addStop(userId, tripId, pin(`a${pick}`));
      case "renameStop": return await updateStopCascade(userId, stopId, { name: `r${pick}-${Math.random()}` });
      case "visitStop": return await updateStopCascade(userId, stopId, { visited: pick % 2 === 0 });
      case "deleteStop": return stops.length <= 1 ? "skip" : await deleteStop(userId, stopId);
      case "reorder": {
        const ids = perm.filter((i) => i < stops.length).map((i) => stops[i]!.id);
        if (ids.length !== stops.length) return "skip";
        return await reorderStops(userId, tripId, ids);
      }
      case "version": return await getTripVersion(userId, tripId);
      case "editableStop": return await getEditableStop(userId, stopId);
      case "ownedStop": return await getOwnedStop(userId, stopId);
      case "deleteTrip": return userId === "never" ? null : "skip-unless-nonowner";
      case "share": return await createShareToken(userId, tripId);
      case "unshare": return await revokeShareToken(userId, tripId);
      case "shareStatus": return await shareStatus(userId, tripId);
      case "listInvites": return await listInvites(userId, tripId);
      case "createInvite": return await createInvite(userId, tripId, { maxUses: 1 });
      case "removeEditor": return await removeMember(userId, tripId, editorId);
    }
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status };
    if (e instanceof StopsChangedError) return { status: 409 };
    throw e;
  }
}

const notFound = (r: unknown) => r === null || r === false || (Array.isArray(r) && r.length === 0) || r === "skip";

function assertOrderPermutation(orders: number[]) {
  const sorted = [...orders].sort((a, b) => a - b);
  expect(sorted).toEqual(sorted.map((_, i) => i));
}

describe("SEC2 role x operation sequences", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("random sequences keep every access invariant", async () => {
    const counts = { runs: 0, steps: 0, versionChecks: 0 };
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ role: fc.constantFrom(...ROLES), op: fc.constantFrom(...OPS), pick: fc.nat(30), perm: fc.shuffledSubarray([...Array(20).keys()], { minLength: 20, maxLength: 20 }) }), { minLength: 10, maxLength: 40 }),
        async (steps) => {
          counts.runs++;
          await resetDb();
          const { ids, tripId } = await world();
          let editorIsMember = true;
          for (const s of steps) {
            counts.steps++;
            const userId = ids[s.role];
            // The owner removing the editor ends that role for the rest of the run; skip it so the editor keeps being tested.
            if (s.role === "owner" && s.op === "removeEditor") continue;
            if (s.op === "deleteTrip" && s.role === "owner") continue;
            const before = await snapshot(tripId);
            const versionBefore = await getTripVersion(ids.owner, tripId);
            let r: unknown;
            if (s.op === "deleteTrip") {
              try { r = await deleteTrip(userId, tripId); } catch (e) { r = e instanceof HttpError ? { status: e.status } : (() => { throw e; })(); }
            } else r = await run(s.op, userId, tripId, ids.editor, s.pick, s.perm);
            const after = await snapshot(tripId);
            expect(after).not.toBe("null"); // nobody but the owner deletes the trip
            const text = JSON.stringify(r) ?? "";

            if (s.role === "stranger" || s.role === "removed" || (s.role === "editor" && !editorIsMember)) {
              // Exactly what a missing trip gives: null/false/empty, never 403 and never data.
              expect(notFound(r) || (s.op === "deleteTrip" && r === null)).toBe(true);
              expect(after).toBe(before);
            } else if (s.role === "editor") {
              // Never the photo URL, the share token or an invitation token/id.
              // deleteStop hands the removed stop's photo URL to its caller (the route deletes the file and never returns it).
              if (s.op !== "deleteStop") expect(text).not.toMatch(/\/api\/uploads\//);
              const share = await prisma.trip.findUnique({ where: { id: tripId }, select: { shareToken: true } });
              if (share?.shareToken) expect(text).not.toContain(share.shareToken);
              const invites = await prisma.tripInvite.findMany({ where: { tripId }, select: { id: true, tokenHash: true } });
              for (const i of invites) { expect(text).not.toContain(i.id); expect(text).not.toContain(i.tokenHash); }
              if (OWNER_ONLY.has(s.op) && s.op !== "ownedStop") {
                expect(r).toEqual({ status: 403 });
                expect(after).toBe(before);
              }
              if (s.op === "ownedStop") expect(r).toBeNull();
            }

            // Stop order is always a permutation of 0..n-1.
            const orders = (await prisma.stop.findMany({ where: { tripId }, select: { order: true } })).map((x) => x.order);
            assertOrderPermutation(orders);

            // Any change to the trip or its stops changes the version string.
            if (MUTATING.has(s.op) && after !== before) {
              const tripStopsChanged = JSON.stringify(JSON.parse(after).stops) !== JSON.stringify(JSON.parse(before).stops) || JSON.parse(after).name !== JSON.parse(before).name;
              if (tripStopsChanged) {
                counts.versionChecks++;
                expect(await getTripVersion(ids.owner, tripId)).not.toBe(versionBefore);
              }
            }
            if (s.role === "owner" && s.op === "removeEditor") editorIsMember = false;
          }
        },
      ),
      { numRuns: 200, seed: 20261207, endOnFailure: true },
    );
  }, 900_000);

  // R2-4 (info): updatedAt has millisecond precision, so two edits in one millisecond leave the version string unchanged.
  it.fails("version changes when two edits of one stop land in the same millisecond", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const s = (await addStop(owner.id, trip.id, pin("x")))!;
    const now = new Date("2026-12-07T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      await updateStopCascade(owner.id, s.id, { name: "first" });
      const v1 = await getTripVersion(owner.id, trip.id);
      await updateStopCascade(owner.id, s.id, { name: "second" });
      const v2 = await getTripVersion(owner.id, trip.id);
      // Recorded for the report: with an unchanged clock the version cannot change (updatedAt has millisecond precision).
      expect(v2).not.toBe(v1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SEC2 guard with no earlier test (mutation M16)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  // The routes check getOwnedStop before swapping, so this guard is defence in depth; no test failed when it was widened to editors.
  it("swapStopPhoto by an editor, a removed editor or a stranger never changes the owner's photo", async () => {
    const { ids, tripId } = await world();
    const stop = (await prisma.stop.findFirst({ where: { tripId, photoUrl: { not: null } } }))!;
    for (const who of ["editor", "removed", "stranger"] as const) {
      const r = await swapStopPhoto(ids[who], stop.id, stop.photoUrl, null);
      expect(r).toEqual({ status: "gone" });
      const r2 = await swapStopPhoto(ids[who], stop.id, stop.photoUrl, "/api/uploads/11111111-1111-4111-8111-111111111111.jpg");
      expect(r2).toEqual({ status: "gone" });
    }
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))!.photoUrl).toBe(stop.photoUrl);
  });
});
