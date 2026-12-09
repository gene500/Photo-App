import { pinVisitedFirst } from "@/lib/visited-run";
import type { ShotItem, Stop } from "@/lib/types";
import type { NewStopInput, StopPatch } from "@/lib/validation";
import { MAX_ROUTE_WAYPOINTS, MAX_SHOT_ITEMS } from "@/lib/validation";
import { prisma } from "./db";
import { parseShotChecklist, toStopDto } from "./mappers";
import { hasPrismaCode } from "./prisma-helpers";
import { accessibleTrip } from "./trip-access";
import { recordActivity } from "./trip-activity";

export class InvalidReorderError extends Error {
  constructor() {
    super("stopIds must list every stop in the trip exactly once");
    this.name = "InvalidReorderError";
  }
}

export class StopsChangedError extends Error {
  constructor() {
    super("Someone else added or removed a stop. Reload to see the latest list.");
    this.name = "StopsChangedError";
  }
}

/** The stop changed (by someone else) since the editor last saw it; `stop` is its current state. */
export class StopConflictError extends Error {
  constructor(readonly stop: Stop) {
    super("Someone else changed this stop. Reload to see it");
    this.name = "StopConflictError";
  }
}

export class TooManyStopsError extends Error {
  constructor() {
    super(`A trip can have at most ${MAX_ROUTE_WAYPOINTS} stops`);
    this.name = "TooManyStopsError";
  }
}

/** Photo files are served to the trip's owner only, so every stop an editor receives carries no photo URL (see getTrip). */
function forViewer(dto: Stop, isOwner: boolean): Stop {
  return isOwner ? dto : { ...dto, photoUrl: null };
}

type StopUpdate = Omit<StopPatch, "photoUrl"> & { photoUrl?: string | null };

/** Shot notes are stored trimmed; whitespace-only becomes null. */
const cleanShotNotes = (v: string | null): string | null => (v === null || v.trim() === "" ? null : v.trim());

/** Notes keep their text as typed; whitespace-only becomes null. */
const cleanNotes = (v: string | null): string | null => (v === null || v.trim() === "" ? null : v);

/** The checklist column holds JSON text; shot notes are trimmed; everything else in a patch maps straight to columns. */
function toStopData({ shotChecklist, shotNotes, notes, ...rest }: StopUpdate) {
  return {
    ...rest,
    ...(notes === undefined ? {} : { notes: cleanNotes(notes) }),
    ...(shotNotes === undefined ? {} : { shotNotes: cleanShotNotes(shotNotes) }),
    ...(shotChecklist === undefined ? {} : { shotChecklist: JSON.stringify(shotChecklist) }),
  };
}

/**
 * Three-way merge of the shot list by shot text, for a save made from a stale copy: `base` is what the editor started from,
 * `incoming` what it now sends, `stored` what is in the database. A tick the editor did not touch takes the stored value
 * (so another tab's ticks are not undone), a shot added elsewhere is kept, a shot the editor removed stays removed.
 */
export function mergeShotChecklist(saved: ShotItem[], base: ShotItem[], incoming: ShotItem[]): ShotItem[] {
  // `base` and `incoming` were normalised to NFC on the way in; a row saved before that may not be, and would look like another shot.
  const stored = saved.map((i) => ({ text: i.text.normalize("NFC"), done: i.done }));
  const done = (list: ShotItem[]) => new Map(list.map((i) => [i.text, i.done] as const).reverse());
  const baseDone = done(base);
  const storedDone = done(stored);
  const merged = incoming.map((i) => {
    const b = baseDone.get(i.text);
    const s = storedDone.get(i.text);
    return b !== undefined && s !== undefined && i.done === b && s !== b ? { text: i.text, done: s } : i;
  });
  const known = new Set([...baseDone.keys(), ...incoming.map((i) => i.text)]);
  for (const s of stored) if (!known.has(s.text)) merged.push(s);
  return merged.slice(0, MAX_SHOT_ITEMS);
}

type StopBase = NonNullable<StopPatch["base"]>;

/** True when a field this patch changes was changed by someone else since the editor opened the stop (stored differs from both the base and the new value). */
function changesDivergedField(row: Parameters<typeof toStopDto>[0], patch: StopUpdate, base: StopBase): boolean {
  // The client's base comes from the DTO (cleaned text, mapped lightPref), so compare against that same view, not the raw column.
  const stored = toStopDto(row);
  const next: Record<keyof StopBase, unknown> = {
    name: patch.name,
    notes: patch.notes === undefined ? undefined : cleanNotes(patch.notes),
    lightPref: patch.lightPref,
    dwellMinutes: patch.dwellMinutes,
    shotNotes: patch.shotNotes === undefined ? undefined : cleanShotNotes(patch.shotNotes),
  };
  return (Object.keys(base) as (keyof StopBase)[]).some((k) => next[k] !== undefined && stored[k] !== base[k] && stored[k] !== next[k]);
}

export async function addStop(
  userId: string,
  tripId: string,
  input: NewStopInput,
): Promise<Stop | null> {
  return prisma.$transaction(async (tx) => {
    const trip = await tx.trip.findFirst({ where: { id: tripId, ...accessibleTrip(userId) }, select: { id: true } });
    if (!trip) return null;
    const agg = await tx.stop.aggregate({ where: { tripId }, _count: { _all: true }, _max: { order: true } });
    if (agg._count._all >= MAX_ROUTE_WAYPOINTS) throw new TooManyStopsError();
    const row = await tx.stop.create({
      data: {
        tripId,
        order: (agg._max.order ?? -1) + 1,
        name: input.name,
        lat: input.lat,
        lng: input.lng,
        source: input.source,
        notes: cleanNotes(input.notes ?? null),
        lightPref: input.lightPref,
        priority: input.priority,
        dwellMinutes: input.dwellMinutes,
        shotNotes: cleanShotNotes(input.shotNotes ?? null),
        shotChecklist: JSON.stringify(input.shotChecklist ?? []),
        updatedById: userId,
      },
    });
    const by = await recordActivity(tx, { tripId, userId, kind: "stop_added", stopName: row.name });
    return toStopDto(row, by ?? undefined);
  });
}

/** The stop when its trip is the user's own (the photo routes: uploader only). Editors use getEditableStop. */
export async function getOwnedStop(userId: string, stopId: string): Promise<Stop | null> {
  const row = await prisma.stop.findFirst({ where: { id: stopId, trip: { userId } } });
  return row ? toStopDto(row) : null;
}

/** The stop when the user owns its trip or is an editor of it. */
export async function getEditableStop(userId: string, stopId: string): Promise<Stop | null> {
  const row = await prisma.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) }, include: { trip: { select: { userId: true } } } });
  return row ? forViewer(toStopDto(row), row.trip.userId === userId) : null;
}

type StopUpdateResult = {
  stop: Stop;
  /** Other stops whose visited flag changed to keep the checks one run from the start. */
  cascaded: Stop[];
  /** Set when an editor's change of place removed the owner's photo: the file the caller must delete. */
  clearedPhotoUrl?: string;
};

/**
 * Updates a stop. Visited stops always form one run from the start of the trip, so a visited change is applied
 * together with its cascade in one transaction (checking a stop checks every earlier one, unchecking it unchecks
 * every later one). Enforced here so a stale tab cannot leave a gap.
 */
export async function updateStopCascade(
  userId: string,
  stopId: string,
  patch: StopUpdate,
  /** The checklist the editor started from; see mergeShotChecklist. */
  shotBase?: ShotItem[],
  /** The stop's `updatedAt` as the editor last saw it: if someone else changed the stop since, nothing is saved (StopConflictError). */
  expectedUpdatedAt?: Date,
  /** An editor's change of place drops the owner's reference photo (it belongs to the old place), as the owner's own swap does. */
  opts?: { clearPhotoIfEditor?: boolean },
  /** The content fields as the editor opened them (see stopPatchSchema.base): a field it changes whose stored value differs from its base is a conflict, whoever wrote last. */
  base?: StopBase,
): Promise<StopUpdateResult | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) }, include: { trip: { select: { userId: true } } } });
      if (!row) return null;
      const isOwner = row.trip.userId === userId;
      // Changed since the editor looked, by another account. A change by the same account (an earlier save of this tab that
      // is still on its way back, or another of their tabs) is not a conflict, so rapid saves never trip over each other.
      if (expectedUpdatedAt && row.updatedAt.getTime() !== expectedUpdatedAt.getTime() && row.updatedById !== userId) {
        throw new StopConflictError(forViewer(toStopDto(row), isOwner));
      }
      if (base && changesDivergedField(row, patch, base)) throw new StopConflictError(forViewer(toStopDto(row), isOwner));
      // The place changed only when a sent coordinate differs from the stored one (the same value sent again is no move).
      const moved = (patch.lat !== undefined && patch.lat !== row.lat) || (patch.lng !== undefined && patch.lng !== row.lng);
      const clearPhoto = !isOwner && opts?.clearPhotoIfEditor === true && row.photoUrl !== null && moved;
      const data = {
        updatedById: userId,
        ...(clearPhoto ? { photoUrl: null } : {}),
        ...toStopData(shotBase && patch.shotChecklist ? { ...patch, shotChecklist: mergeShotChecklist(parseShotChecklist(row.shotChecklist), shotBase, patch.shotChecklist) } : patch),
        // A moved stop's parking lot is stale: forget it so it is looked up again.
        ...(moved ? { accessLat: null, accessLng: null, accessName: null, accessWalkMeters: null, accessKind: null, accessTrail: null, accessResolvedAt: null } : {}),
      };
      const updated = await tx.stop.update({ where: { id: stopId }, data });
      const cascaded: Stop[] = [];
      if (patch.visited !== undefined) {
        const visited = patch.visited;
        const others = await tx.stop.findMany({
          where: visited
            ? { tripId: row.tripId, order: { lt: updated.order }, visited: false }
            : { tripId: row.tripId, order: { gt: updated.order }, visited: true },
          orderBy: { order: "asc" },
        });
        if (others.length > 0) {
          await tx.stop.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { visited, updatedById: userId } });
          // Read back so the answer carries each stop's new updatedAt (the editor sends it with its next save).
          const fresh = await tx.stop.findMany({ where: { id: { in: others.map((o) => o.id) } }, orderBy: { order: "asc" } });
          for (const o of fresh) cascaded.push(forViewer(toStopDto(o), isOwner));
        }
      }
      const by = await recordActivity(tx, { tripId: row.tripId, userId, kind: "stop_changed", stopName: updated.name });
      if (by !== null) for (const c of cascaded) c.updatedByName = by;
      return { stop: forViewer(toStopDto(updated, by ?? undefined), isOwner), cascaded, ...(clearPhoto && row.photoUrl ? { clearedPhotoUrl: row.photoUrl } : {}) };
    });
  } catch (e) {
    // Deleted between the ownership check and the update (Prisma "record not found").
    if (hasPrismaCode(e, "P2025")) return null;
    throw e;
  }
}

export async function updateStop(userId: string, stopId: string, patch: StopUpdate): Promise<Stop | null> {
  return (await updateStopCascade(userId, stopId, patch))?.stop ?? null;
}

type PhotoSwap =
  | { status: "swapped"; stop: Stop | null } // null: swapped, then the stop was deleted before we re-read it
  | { status: "conflict"; stop: Stop }
  | { status: "gone" };

/**
 * Compare-and-swap of a stop's photoUrl: only updates if it still equals `expected`.
 * "conflict" means another request changed it first (stop = the current state).
 */
export async function swapStopPhoto(
  userId: string,
  stopId: string,
  expected: string | null,
  next: string | null,
): Promise<PhotoSwap> {
  const { count } = await prisma.stop.updateMany({
    where: { id: stopId, trip: { userId }, photoUrl: expected },
    data: { photoUrl: next },
  });
  const current = await getOwnedStop(userId, stopId);
  if (count === 1) return { status: "swapped", stop: current };
  return current ? { status: "conflict", stop: current } : { status: "gone" };
}

export async function deleteStop(
  userId: string,
  stopId: string,
): Promise<{ photoUrl: string | null } | null> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) } });
    if (!row) return null;
    await tx.stop.delete({ where: { id: stopId } });
    await recordActivity(tx, { tripId: row.tripId, userId, kind: "stop_deleted", stopName: row.name });
    // Closes the gap in one statement. The other stops' updatedAt is left alone on purpose: a renumber is not an edit of their
    // content, and bumping it would make another editor's save of one of them look stale (the stop count tells others it changed).
    await tx.$executeRaw`
      UPDATE "Stop" SET "order" = "ranked"."position"
      FROM (SELECT "id", ROW_NUMBER() OVER (ORDER BY "order") - 1 AS "position" FROM "Stop" WHERE "tripId" = ${row.tripId}) AS "ranked"
      WHERE "Stop"."id" = "ranked"."id" AND "Stop"."tripId" = ${row.tripId} AND "Stop"."order" <> "ranked"."position"`;
    return { photoUrl: row.photoUrl };
  });
}

export async function reorderStops(
  userId: string,
  tripId: string,
  stopIds: string[],
): Promise<Stop[] | null> {
  // The read and the writes share one transaction, so a stop deleted (and the rest renumbered) at the same moment cannot
  // leave two stops with the same order.
  try {
    return await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...accessibleTrip(userId) },
        include: { stops: { select: { id: true, visited: true, order: true }, orderBy: { order: "asc" } } },
      });
      if (!trip) return null;
      const existing = new Set(trip.stops.map((s) => s.id));
      const given = new Set(stopIds);
      if (given.size !== stopIds.length) throw new InvalidReorderError();
      // Well-formed but not this trip's stops any more: one was added or deleted elsewhere.
      if (given.size !== existing.size || stopIds.some((id) => !existing.has(id))) throw new StopsChangedError();
      // Visited stops are behind the owner: they stay first, in their current order; the request only orders the rest.
      const finalIds = pinVisitedFirst(trip.stops, stopIds);
      const was = new Map(trip.stops.map((s) => [s.id, s.order]));
      const moved = finalIds.filter((id, order) => was.get(id) !== order).length;
      if (moved > 0) {
        // One statement: each id's index in the JSON list is its new position.
        const count = await tx.$executeRaw`
          UPDATE "Stop" SET "order" = "wanted"."key"
          FROM json_each(${JSON.stringify(finalIds)}) AS "wanted"
          WHERE "Stop"."id" = "wanted"."value" AND "Stop"."tripId" = ${tripId} AND "Stop"."order" <> "wanted"."key"`;
        // Fewer rows than expected: a stop went away since the read. Throwing rolls the statement back.
        if (count !== moved) throw new StopsChangedError();
        // A new order is a change of the trip, not an edit of the stops' content (that would make another editor's save of one look stale): the trip's updatedAt carries it to the others.
        await tx.trip.update({ where: { id: tripId }, data: { updatedAt: new Date() } });
      }
      const by = moved > 0 ? await recordActivity(tx, { tripId, userId, kind: "stops_reordered" }) : null;
      const rows = await tx.stop.findMany({ where: { tripId }, orderBy: { order: "asc" } });
      return rows.map((r) => forViewer(toStopDto(r, by ?? undefined), trip.userId === userId));
    }, { timeout: 20_000, maxWait: 5_000 }); // longer than the 5 s default: a remote database can be slow
  } catch (e) {
    if (hasPrismaCode(e, "P2025")) throw new StopsChangedError();
    throw e;
  }
}

export async function findStopByPhotoUrl(userId: string, photoUrl: string): Promise<Stop | null> {
  const row = await prisma.stop.findFirst({ where: { photoUrl, trip: { userId } } });
  return row ? toStopDto(row) : null;
}
