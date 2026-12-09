import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { createTrip, getTrip } from "./trips";
import {
  addStop, deleteStop, findStopByPhotoUrl, getEditableStop, getOwnedStop, InvalidReorderError, reorderStops, StopsChangedError, updateStop, updateStopCascade,
} from "./stops";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

const pin = (name: string) => ({ name, lat: 37, lng: -119.5, source: "manual" as const });

async function tripWithStops(names: string[]) {
  const user = await createTestUser();
  const trip = await createTrip(user.id, sampleTripInput);
  const stops = [];
  for (const n of names) stops.push((await addStop(user.id, trip.id, pin(n)))!);
  return { user, trip, stops };
}

/** Records every write made inside the next transactions; `raw` replaces the raw statement when given. */
function countWrites(raw?: () => Promise<number>) {
  const calls: string[] = [];
  const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  type Fn = (...a: unknown[]) => unknown;
  const watch = (name: string, target: object, key: string): Fn => (...a) => {
    calls.push(name);
    if (raw && key === "$executeRaw") return raw();
    return (Reflect.get(target, key) as Fn).apply(target, a);
  };
  const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((work: (tx: unknown) => unknown, options?: unknown) =>
    original((tx: Record<string, object>) => {
      const stop = new Proxy(tx.stop, { get: (t, k) => (k === "update" || k === "updateMany" || k === "delete" ? watch(`stop.${k}`, t, k) : Reflect.get(t, k)) });
      return work(new Proxy(tx, { get: (t, k) => (k === "stop" ? stop : k === "$executeRaw" ? watch("$executeRaw", t, k) : Reflect.get(t, k)) }));
    }, options)) as never);
  return { calls, restore: () => spy.mockRestore() };
}

describe("stops data access", () => {
  beforeEach(resetDb);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("appends stops at the next order position", async () => {
    const { stops } = await tripWithStops(["a", "b", "c"]);
    expect(stops.map((s) => s.order)).toEqual([0, 1, 2]);
    expect(stops[0]).toMatchObject({ name: "a", source: "manual", visited: false, notes: null });
  });

  it("defaults to any light and 30 minutes, and stores and patches both", async () => {
    const { user, trip, stops } = await tripWithStops(["a"]);
    expect(stops[0]).toMatchObject({ lightPref: "any", dwellMinutes: 30 });
    const b = await addStop(user.id, trip.id, { ...pin("b"), lightPref: "sunset", dwellMinutes: 90 });
    expect(b).toMatchObject({ lightPref: "sunset", dwellMinutes: 90 });
    const patched = await updateStop(user.id, stops[0].id, { lightPref: "golden", dwellMinutes: 0 });
    expect(patched).toMatchObject({ lightPref: "golden", dwellMinutes: 0 });
  });

  it("stores shot notes and checklist, defaulting to empty, and round-trips patches", async () => {
    const { user, trip, stops } = await tripWithStops(["a"]);
    expect(stops[0]).toMatchObject({ shotNotes: null, shotChecklist: [] });
    const list = [{ text: "Reflection shot", done: false }, { text: "Long exposure", done: true }];
    const b = await addStop(user.id, trip.id, { ...pin("b"), shotNotes: "Tripod", shotChecklist: list });
    expect(b).toMatchObject({ shotNotes: "Tripod", shotChecklist: list });
    const patched = await updateStop(user.id, stops[0].id, { shotChecklist: list, shotNotes: "ND filter" });
    expect(patched).toMatchObject({ shotNotes: "ND filter", shotChecklist: list });
    expect((await getOwnedStop(user.id, stops[0].id))?.shotChecklist).toEqual(list);
    // Patching other fields leaves the checklist alone; null clears the notes.
    expect(await updateStop(user.id, stops[0].id, { visited: true, shotNotes: null })).toMatchObject({ shotNotes: null, shotChecklist: list });
    expect((await updateStop(user.id, stops[0].id, { shotChecklist: [] }))?.shotChecklist).toEqual([]);
  });

  it("trims shot notes and stores null for whitespace-only", async () => {
    const { user, trip, stops } = await tripWithStops(["a"]);
    expect(await updateStop(user.id, stops[0].id, { shotNotes: "  Tripod \n" })).toMatchObject({ shotNotes: "Tripod" });
    expect(await updateStop(user.id, stops[0].id, { shotNotes: "   \n " })).toMatchObject({ shotNotes: null });
    expect(await addStop(user.id, trip.id, { ...pin("b"), shotNotes: "  " })).toMatchObject({ shotNotes: null });
  });

  it("stores null for whitespace-only notes and leaves other notes as typed", async () => {
    const { user, trip, stops } = await tripWithStops(["a"]);
    expect(await updateStop(user.id, stops[0].id, { notes: "  \n " })).toMatchObject({ notes: null });
    expect(await updateStop(user.id, stops[0].id, { notes: " keep " })).toMatchObject({ notes: " keep " });
    expect(await addStop(user.id, trip.id, { ...pin("b"), notes: "   " })).toMatchObject({ notes: null });
  });

  it("does not let another user patch a stop's shot list", async () => {
    const { stops } = await tripWithStops(["a"]);
    const intruder = await createTestUser();
    expect(await updateStop(intruder.id, stops[0].id, { shotChecklist: [{ text: "x", done: false }] })).toBeNull();
  });

  it("refuses to add a stop to another user's trip", async () => {
    const { trip } = await tripWithStops([]);
    const intruder = await createTestUser();
    expect(await addStop(intruder.id, trip.id, pin("x"))).toBeNull();
  });

  it("updates visited and notes, and refuses non-owners", async () => {
    const { user, stops } = await tripWithStops(["a"]);
    const intruder = await createTestUser();
    const updated = await updateStop(user.id, stops[0].id, { visited: true, notes: "tripod" });
    expect(updated).toMatchObject({ visited: true, notes: "tripod" });
    expect(await updateStop(intruder.id, stops[0].id, { visited: false })).toBeNull();
    expect(await getOwnedStop(intruder.id, stops[0].id)).toBeNull();
  });

  it("deletes a stop, renumbers the rest, and returns its photo URL", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c"]);
    await updateStop(user.id, stops[0].id, { photoUrl: "/api/uploads/a.png" });
    expect(await deleteStop(user.id, stops[0].id)).toEqual({ photoUrl: "/api/uploads/a.png" });
    const remaining = (await getTrip(user.id, trip.id))!.stops;
    expect(remaining.map((s) => [s.name, s.order])).toEqual([["b", 0], ["c", 1]]);
  });

  it("applies a new order", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c"]);
    const result = await reorderStops(user.id, trip.id, [stops[2].id, stops[0].id, stops[1].id]);
    expect(result!.map((s) => s.name)).toEqual(["c", "a", "b"]);
    expect(result!.map((s) => s.order)).toEqual([0, 1, 2]);
  });

  it("keeps the visited run first and orders only the unvisited stops", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d"]);
    await updateStopCascade(user.id, stops[1].id, { visited: true });
    const result = await reorderStops(user.id, trip.id, [stops[3].id, stops[2].id, stops[1].id, stops[0].id]);
    expect(result!.map((s) => s.name)).toEqual(["a", "b", "d", "c"]);
    expect(result!.map((s) => s.visited)).toEqual([true, true, false, false]);
    expect(result!.map((s) => s.order)).toEqual([0, 1, 2, 3]);
  });

  it("rejects reorders that are not a permutation of the trip's stops", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b"]);
    const ids = stops.map((s) => s.id);
    await expect(reorderStops(user.id, trip.id, [ids[0], ids[0]])).rejects.toBeInstanceOf(InvalidReorderError);
  });

  it("raises StopsChangedError when the list is well-formed but no longer matches the trip's stops", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b"]);
    const ids = stops.map((s) => s.id);
    await expect(reorderStops(user.id, trip.id, [ids[0]])).rejects.toBeInstanceOf(StopsChangedError);
    await expect(reorderStops(user.id, trip.id, [ids[0], "foreign"])).rejects.toBeInstanceOf(StopsChangedError);
    await expect(reorderStops(user.id, trip.id, [...ids, "extra"])).rejects.toBeInstanceOf(StopsChangedError);
  });

  it("raises StopsChangedError when a stop vanishes mid-reorder", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b"]);
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...a: unknown[]) => {
      await prisma.stop.delete({ where: { id: stops[1].id } });
      return original(...a);
    }) as never);
    await expect(reorderStops(user.id, trip.id, [stops[1].id, stops[0].id])).rejects.toBeInstanceOf(StopsChangedError);
    spy.mockRestore();
  });

  it("renumbers a reorder with one statement, however many stops move", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d", "e"]);
    const before = await prisma.stop.findUniqueOrThrow({ where: { id: stops[4].id } });
    const tripBefore = await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } });
    await new Promise((r) => setTimeout(r, 5));
    const writes = countWrites();
    const rows = await reorderStops(user.id, trip.id, [...stops].reverse().map((s) => s.id));
    writes.restore();
    expect(rows!.map((s) => [s.name, s.order])).toEqual([["e", 0], ["d", 1], ["c", 2], ["b", 3], ["a", 4]]);
    expect(writes.calls).toEqual(["$executeRaw"]);
    // A new order is a change of the trip, not an edit of a stop's content: the stop keeps its updatedAt (so another editor's
    // save of it is not refused as stale) and the trip's updatedAt moves instead, which is what tells the other editors.
    const after = await prisma.stop.findUniqueOrThrow({ where: { id: stops[4].id } });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } })).updatedAt.getTime()).toBeGreaterThan(tripBefore.updatedAt.getTime());
  });

  it("leaves a stop that keeps its place untouched, and writes nothing for the same order", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c"]);
    const first = await prisma.stop.findUniqueOrThrow({ where: { id: stops[0].id } });
    await new Promise((r) => setTimeout(r, 5));
    await reorderStops(user.id, trip.id, [stops[0].id, stops[2].id, stops[1].id]);
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: stops[0].id } })).updatedAt).toEqual(first.updatedAt);
    const writes = countWrites();
    await reorderStops(user.id, trip.id, [stops[0].id, stops[2].id, stops[1].id]);
    writes.restore();
    expect(writes.calls).toEqual([]);
  });

  it("raises StopsChangedError when fewer rows are renumbered than expected", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b"]);
    const writes = countWrites(async () => 1);
    await expect(reorderStops(user.id, trip.id, [stops[1].id, stops[0].id])).rejects.toBeInstanceOf(StopsChangedError);
    writes.restore();
  });

  it("renumbers after a delete with one statement and leaves other trips alone", async () => {
    const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d", "e"]);
    const other = await tripWithStops(["x", "y"]);
    const writes = countWrites();
    await deleteStop(user.id, stops[0].id);
    writes.restore();
    expect(writes.calls).toEqual(["stop.delete", "$executeRaw"]);
    expect((await getTrip(user.id, trip.id))!.stops.map((s) => [s.name, s.order])).toEqual([["b", 0], ["c", 1], ["d", 2], ["e", 3]]);
    expect((await getTrip(other.user.id, other.trip.id))!.stops.map((s) => s.order)).toEqual([0, 1]);
  });

  it("returns null when reordering another user's trip", async () => {
    const { trip, stops } = await tripWithStops(["a"]);
    const intruder = await createTestUser();
    expect(await reorderStops(intruder.id, trip.id, [stops[0].id])).toBeNull();
  });

  it("finds a stop by photo URL only for its owner", async () => {
    const { user, stops } = await tripWithStops(["a"]);
    const intruder = await createTestUser();
    await updateStop(user.id, stops[0].id, { photoUrl: "/api/uploads/p.png" });
    expect((await findStopByPhotoUrl(user.id, "/api/uploads/p.png"))!.id).toBe(stops[0].id);
    expect(await findStopByPhotoUrl(intruder.id, "/api/uploads/p.png")).toBeNull();
  });

  it("moves a stop", async () => {
    const { user, stops } = await tripWithStops(["a"]);
    const moved = await updateStop(user.id, stops[0].id, { lat: 38.25, lng: -118.5 });
    expect(moved).toMatchObject({ lat: 38.25, lng: -118.5, name: "a" });
  });

  describe("visited run rule", () => {
    const flags = async (userId: string, tripId: string) => (await getTrip(userId, tripId))!.stops.map((s) => s.visited);

    it("checking a stop checks every earlier one, in one update", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d"]);
      const res = await updateStopCascade(user.id, stops[2].id, { visited: true });
      expect(res!.stop.visited).toBe(true);
      expect(res!.cascaded.map((s) => s.name)).toEqual(["a", "b"]);
      expect(await flags(user.id, trip.id)).toEqual([true, true, true, false]);
    });

    it("unchecking a stop unchecks every later one", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d"]);
      await updateStopCascade(user.id, stops[3].id, { visited: true });
      const res = await updateStopCascade(user.id, stops[1].id, { visited: false });
      expect(res!.cascaded.map((s) => s.name)).toEqual(["c", "d"]);
      expect(await flags(user.id, trip.id)).toEqual([true, false, false, false]);
    });

    it("a stale client cannot leave a gap: unchecking from a view that shows less still clears every later stop", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b", "c", "d", "e"]);
      await updateStop(user.id, stops[2].id, { visited: true }); // another tab: a b c visited
      await updateStop(user.id, stops[4].id, { visited: true }); // this tab checks e: everything before it follows
      await updateStop(user.id, stops[0].id, { visited: false }); // the stale tab unchecks only a (it saw nothing else)
      expect(await flags(user.id, trip.id)).toEqual([false, false, false, false, false]);
    });

    it("applies a swap-style patch (visited:false with other fields) through the same rule", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b", "c"]);
      await updateStop(user.id, stops[2].id, { visited: true });
      const res = await updateStopCascade(user.id, stops[1].id, { name: "b2", visited: false });
      expect(res!.stop).toMatchObject({ name: "b2", visited: false });
      expect(await flags(user.id, trip.id)).toEqual([true, false, false]);
    });

    it("does not touch other trips or report anything when nothing else changes", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b"]);
      const other = await tripWithStops(["x", "y"]);
      const res = await updateStopCascade(user.id, stops[0].id, { visited: true });
      expect(res!.cascaded).toEqual([]);
      await updateStopCascade(other.user.id, other.stops[1].id, { visited: true });
      expect(await flags(user.id, trip.id)).toEqual([true, false]);
    });

    it("refuses a stop of another user and leaves the run alone", async () => {
      const { user, trip, stops } = await tripWithStops(["a", "b"]);
      const intruder = await createTestUser();
      expect(await updateStopCascade(intruder.id, stops[1].id, { visited: true })).toBeNull();
      expect(await flags(user.id, trip.id)).toEqual([false, false]);
    });
  });
});

describe("moving a stop clears its access point", () => {
  beforeEach(resetDb);

  const withAccess = async () => {
    const { user, stops } = await tripWithStops(["a"]);
    await prisma.stop.update({ where: { id: stops[0].id }, data: { accessLat: 1, accessLng: 2, accessName: "Lot", accessWalkMeters: 900, accessKind: "road-end", accessTrail: "[[1,2],[3,4]]", accessResolvedAt: new Date() } });
    return { user, id: stops[0].id };
  };

  it("clears all seven columns when lat/lng is patched", async () => {
    const { user, id } = await withAccess();
    const moved = await updateStop(user.id, id, { lat: 37.1, lng: -119.6 });
    expect(moved).toMatchObject({ access: null, accessResolvedAt: null });
    expect(await prisma.stop.findUnique({ where: { id } })).toMatchObject({ accessLat: null, accessLng: null, accessName: null, accessWalkMeters: null, accessKind: null, accessTrail: null, accessResolvedAt: null });
  });

  it("leaves them when only the name changes", async () => {
    const { user, id } = await withAccess();
    const out = await updateStop(user.id, id, { name: "renamed" });
    expect(out?.access).toEqual({ lat: 1, lng: 2, name: "Lot", walkMeters: 900, kind: "road-end", trail: [[1, 2], [3, 4]] });
    expect(out?.accessResolvedAt).not.toBeNull();
  });
});

describe("an editor never receives the owner's photo URL (SEC2-B1)", () => {
  beforeEach(resetDb);

  async function sharedWithPhoto() {
    const { user, trip, stops } = await tripWithStops(["a", "b"]);
    await updateStop(user.id, stops[0].id, { photoUrl: "/api/uploads/o.png" });
    const editor = await createTestUser();
    await prisma.tripMember.create({ data: { tripId: trip.id, userId: editor.id, role: "editor", invitedById: user.id } });
    return { owner: user, editor, trip, stops };
  }

  it("strips it from an editor's update, cascaded stops and conflict body, but not the owner's", async () => {
    const { owner, editor, stops } = await sharedWithPhoto();
    await updateStop(owner.id, stops[1].id, { photoUrl: "/api/uploads/p.png" });
    const done = await updateStopCascade(editor.id, stops[1].id, { visited: true });
    expect(done!.stop.photoUrl).toBeNull();
    expect(done!.cascaded.map((s) => s.photoUrl)).toEqual([null]);
    const mine = await updateStopCascade(owner.id, stops[0].id, { notes: "x" });
    expect(mine!.stop.photoUrl).toBe("/api/uploads/o.png");
    await expect(updateStopCascade(editor.id, stops[0].id, { notes: "y" }, undefined, new Date(0))).rejects.toMatchObject({ stop: { photoUrl: null } });
  });

  it("strips it from a reorder answer and getEditableStop for an editor", async () => {
    const { owner, editor, trip, stops } = await sharedWithPhoto();
    const asEditor = await reorderStops(editor.id, trip.id, stops.map((s) => s.id));
    expect(asEditor!.every((s) => s.photoUrl === null)).toBe(true);
    const asOwner = await reorderStops(owner.id, trip.id, stops.map((s) => s.id));
    expect(asOwner![0].photoUrl).toBe("/api/uploads/o.png");
    expect((await getEditableStop(editor.id, stops[0].id))!.photoUrl).toBeNull();
    expect((await getEditableStop(owner.id, stops[0].id))!.photoUrl).toBe("/api/uploads/o.png");
  });

  it("an editor moving the stop to another place clears the owner's photo and gets the old file back to delete", async () => {
    const { editor, stops } = await sharedWithPhoto();
    const done = await updateStopCascade(editor.id, stops[0].id, { lat: 38, lng: -118 }, undefined, undefined, { clearPhotoIfEditor: true });
    expect(done!.clearedPhotoUrl).toBe("/api/uploads/o.png");
    const row = await prisma.stop.findUnique({ where: { id: stops[0].id } });
    expect(row!.photoUrl).toBeNull();
  });

  it("an editor sending the stop's own coordinates again moves nothing: photo and parking lookup stay", async () => {
    const { editor, stops } = await sharedWithPhoto();
    const at = new Date();
    await prisma.stop.update({ where: { id: stops[0].id }, data: { accessResolvedAt: at, accessName: "Lot" } });
    const before = (await prisma.stop.findUnique({ where: { id: stops[0].id } }))!;
    const done = await updateStopCascade(editor.id, stops[0].id, { lat: before.lat, lng: before.lng }, undefined, undefined, { clearPhotoIfEditor: true });
    expect(done!.clearedPhotoUrl).toBeUndefined();
    const row = (await prisma.stop.findUnique({ where: { id: stops[0].id } }))!;
    expect(row.photoUrl).toBe("/api/uploads/o.png");
    expect(row.accessName).toBe("Lot");
    expect(row.accessResolvedAt).not.toBeNull();
  });

  it("an editor changing only a note keeps the photo", async () => {
    const { editor, stops } = await sharedWithPhoto();
    const done = await updateStopCascade(editor.id, stops[0].id, { notes: "n" }, undefined, undefined, { clearPhotoIfEditor: true });
    expect(done!.clearedPhotoUrl).toBeUndefined();
    expect((await prisma.stop.findUnique({ where: { id: stops[0].id } }))!.photoUrl).toBe("/api/uploads/o.png");
  });
});
