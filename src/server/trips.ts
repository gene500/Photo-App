import { solarDateAt } from "@/lib/best-time";
import { dateOnlyToUtc, utcToDateOnly } from "@/lib/dates";
import type { Trip, TripSummary, TripWithStops } from "@/lib/types";
import { inYearRange, type TripCreateInput, type TripPatch } from "@/lib/validation";
import { prisma } from "./db";
import { HttpError } from "./http-error";
import { displayName } from "./display-name";
import { toStopDto, toTripDto } from "./mappers";
import { hasPrismaCode, photoUrlsOf } from "./prisma-helpers";
import { createHash } from "node:crypto";
import { accessibleTrip, refuseEditor, type TripRole } from "./trip-access";
import { recordActivity } from "./trip-activity";

const HOUR_MS = 3_600_000;

/** The start time sent for a trip's day does not fall on that day. */
export class DepartAtMismatchError extends Error {
  constructor(plannedDate: string) {
    super(`Start time must be on the planned day (${plannedDate}) at the trip's first stop`);
    this.name = "DepartAtMismatchError";
  }
}

/**
 * A start time belongs to the trip's day: the solar day at the first stop's longitude (as the editor picks it). With no
 * stop yet there is no longitude, so any instant that is that day somewhere on Earth (UTC-12 to UTC+12 solar time) passes.
 */
function assertOnPlannedDay(departAt: Date, plannedDate: string, firstLng: number | null): void {
  const t = departAt.getTime();
  const day = dateOnlyToUtc(plannedDate).getTime();
  const ok = firstLng === null ? t >= day - 12 * HOUR_MS && t < day + 36 * HOUR_MS : solarDateAt(departAt, firstLng) === plannedDate;
  if (!ok) throw new DepartAtMismatchError(plannedDate);
}

/**
 * The start time for a date change when the request sends only `plannedDate`: the same UTC time of day on the new date (whole
 * UTC days). UTC arithmetic keeps the result independent of the server's time zone, and it is always on the new planned day
 * (a whole-day shift of a start on the old day). The editor, which knows the viewer's zone, sends its own start time with the
 * date: the same local clock time (DST-safe), or this same shift when the clock time would land off the new day. A sent
 * `departAt` equal to this shift is never rechecked; any other must be on the new planned day.
 */
function shiftedDeparture(departAt: Date | null, from: Date, to: Date): Date | null {
  if (!departAt) return null;
  const shifted = new Date(departAt.getTime() + (to.getTime() - from.getTime()));
  // A start time pushed outside the years the API accepts is dropped (the editor then starts at "now").
  return inYearRange(shifted.getTime()) ? shifted : null;
}

function patchData(patch: TripPatch, shiftedDepartAt: Date | null | undefined) {
  return {
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.plannedDate && { plannedDate: dateOnlyToUtc(patch.plannedDate) }),
    // Changing the date moves a saved start time to the same time of day on the new date.
    ...(shiftedDepartAt !== undefined && patch.departAt === undefined && { departAt: shiftedDepartAt }),
    ...(patch.routeOptimizedFor !== undefined && { routeOptimizedFor: patch.routeOptimizedFor }),
    ...(patch.departAt !== undefined && { departAt: patch.departAt === null ? null : new Date(patch.departAt) }),
  };
}

const MAX_TRIPS_PER_USER = 100;

export class TooManyTripsError extends Error {
  constructor() {
    super(`You can have at most ${MAX_TRIPS_PER_USER} trips. Delete one to add another.`);
    this.name = "TooManyTripsError";
  }
}

export async function createTrip(userId: string, input: TripCreateInput): Promise<Trip> {
  if (input.departAt) assertOnPlannedDay(new Date(input.departAt), input.plannedDate, null);
  // Count and create together, so parallel requests cannot slip past the cap.
  let row;
  try {
    row = await prisma.$transaction(async (tx) => {
      if ((await tx.trip.count({ where: { userId } })) >= MAX_TRIPS_PER_USER) throw new TooManyTripsError();
      return tx.trip.create({
        data: {
          userId,
          name: input.name,
          plannedDate: dateOnlyToUtc(input.plannedDate),
          ...(input.departAt && { departAt: new Date(input.departAt) }),
        },
      });
    });
  } catch (e) {
    // The account was deleted after the session check passed (foreign key violation): signed out, not a server error.
    if (hasPrismaCode(e, "P2003")) throw new HttpError(401, "Not signed in");
    throw e;
  }
  return toTripDto(row);
}

/** The trip as the viewer may see it: the share link belongs to the owner, so an editor's copy has none. */
function toTripDtoFor(row: Parameters<typeof toTripDto>[0], role: TripRole): Trip {
  return { ...toTripDto(row), role, ...(role === "owner" ? {} : { shareToken: null }) };
}

/** The account's own trips plus those it edits, newest change first, each with the account's `role`. */
export async function listTrips(userId: string): Promise<TripSummary[]> {
  const rows = await prisma.trip.findMany({
    where: accessibleTrip(userId),
    orderBy: { updatedAt: "desc" },
    include: { _count: { select: { stops: true } } },
  });
  return rows.map((row) => ({
    ...toTripDtoFor(row, row.userId === userId ? "owner" : "editor"),
    stopCount: row._count.stops,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function getTrip(userId: string, tripId: string): Promise<TripWithStops | null> {
  const row = await prisma.trip.findFirst({
    where: { id: tripId, ...accessibleTrip(userId) },
    include: {
      stops: { orderBy: { order: "asc" }, include: { updatedBy: { select: { email: true, name: true } } } },
      user: { select: { id: true, email: true, name: true, googleSub: true } },
      members: { orderBy: { createdAt: "asc" }, select: { role: true, user: { select: { id: true, email: true, name: true, googleSub: true } } } },
    },
  });
  if (!row) return null;
  const role: TripRole = row.userId === userId ? "owner" : "editor";
  // emailVerified: Google confirmed the address. Password sign-ups never confirm it, so others see it marked as unproven.
  const person = (u: { id: string; email: string; name: string | null; googleSub: string | null }, r: "owner" | "editor") => ({ id: u.id, name: displayName(u), email: u.email, role: r, emailVerified: u.googleSub !== null });
  const members = [person(row.user, "owner"), ...row.members.map((m) => person(m.user, "editor"))];
  // "Last changed by" is shown only on trips that have other people on them.
  const shared = row.members.length > 0;
  // Photo files are served to the owner only, so an editor's copy carries no photo URL (it would be a broken image).
  const stops = row.stops.map(({ updatedBy, ...s }) => {
    const dto = toStopDto(s, shared ? (updatedBy ? displayName(updatedBy) : null) : undefined);
    return role === "owner" ? dto : { ...dto, photoUrl: null };
  });
  return { ...toTripDtoFor(row, role), stops, members };
}

export { displayName };

export async function updateTrip(userId: string, tripId: string, patch: TripPatch): Promise<Trip | null> {
  // The start time is derived from the stored date and start time, so the write only lands if those are still what was
  // read (compare-and-swap; no transaction needed). If another request changed them in between, read again and retry.
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await tryUpdateTrip(userId, tripId, patch);
    if (r !== "stale") return r;
  }
  throw new HttpError(409, "Someone else changed this trip. Reload to see it");
}

async function tryUpdateTrip(userId: string, tripId: string, patch: TripPatch): Promise<Trip | null | "stale"> {
  let guard: { plannedDate: Date; departAt: Date | null } | undefined;
  // Only a different day moves the start time: saving the same date again (a rename) must keep it.
  // An existing start time that no longer matches its day is never checked here: only a different one sent now is.
  let shiftedDepartAt: Date | null | undefined;
  if (patch.plannedDate || patch.departAt) {
    const current = await prisma.trip.findFirst({
      where: { id: tripId, ...accessibleTrip(userId) },
      select: { plannedDate: true, departAt: true, stops: { orderBy: { order: "asc" }, take: 1, select: { lng: true } } },
    });
    if (!current) return null;
    guard = { plannedDate: current.plannedDate, departAt: current.departAt };
    // The start time is validated only when it is different from the stored one AND on a day different from both the
    // stored one's day and the planned day. So Undo or a rename that resends a legacy off-day value (or another time on
    // that same day) still saves, while a start time moved to some new wrong day is refused. On a date change the server
    // derives the shifted start itself, so a sent value that merely equals it is not validated either.
    if (patch.departAt) {
      const sent = new Date(patch.departAt);
      const lng = current.stops[0]?.lng ?? null;
      const dayOf = (d: Date) => (lng === null ? d.toISOString().slice(0, 10) : solarDateAt(d, lng));
      const planned = patch.plannedDate ?? utcToDateOnly(current.plannedDate);
      const next = patch.plannedDate ? dateOnlyToUtc(patch.plannedDate) : null;
      const shifted = next && current.plannedDate.getTime() !== next.getTime() ? shiftedDeparture(current.departAt, current.plannedDate, next) : null;
      const unchanged = current.departAt?.getTime() === sent.getTime();
      const sameStoredDay = current.departAt !== null && dayOf(current.departAt) === dayOf(sent);
      // With a date change in the same PATCH only the server's own shift is exempt (stored/same-day values would leave the
      // trip planned on a new day with a start months away); anything else must be on the new day.
      const dateChanged = next !== null && current.plannedDate.getTime() !== next.getTime();
      const exempt = dateChanged ? shifted?.getTime() === sent.getTime() : unchanged || sameStoredDay;
      if (!exempt) assertOnPlannedDay(sent, planned, lng);
    }
    if (patch.plannedDate) {
      const next = dateOnlyToUtc(patch.plannedDate);
      if (current.plannedDate.getTime() !== next.getTime()) shiftedDepartAt = shiftedDeparture(current.departAt, current.plannedDate, next);
    }
  }
  const { count } = await prisma.$transaction(async (tx) => {
    // Read before the write: a PATCH that sends the stored values is not an edit and must not take a slot in the activity list.
    const before = await tx.trip.findFirst({ where: { id: tripId, ...accessibleTrip(userId) }, select: { name: true, plannedDate: true, departAt: true } });
    const r = await tx.trip.updateMany({
      where: { id: tripId, ...accessibleTrip(userId), ...guard },
      data: patchData(patch, shiftedDepartAt),
    });
    // The optimize signature is saved quietly by the app itself: not something a person did.
    const edited = before !== null && (
      (patch.name !== undefined && patch.name !== before.name) ||
      (patch.plannedDate !== undefined && dateOnlyToUtc(patch.plannedDate).getTime() !== before.plannedDate.getTime()) ||
      (patch.departAt !== undefined && (patch.departAt === null ? before.departAt !== null : before.departAt?.getTime() !== new Date(patch.departAt).getTime()))
    );
    if (r.count > 0 && edited) await recordActivity(tx, { tripId, userId, kind: "trip_changed" });
    return r;
  });
  if (count === 0) {
    // Nothing matched: the trip is gone (or not theirs), or its date / start time moved since the read.
    if (guard && (await prisma.trip.findFirst({ where: { id: tripId, ...accessibleTrip(userId) }, select: { id: true } }))) return "stale";
    return null;
  }
  const updated = await prisma.trip.findFirst({ where: { id: tripId, ...accessibleTrip(userId) } });
  return updated ? toTripDtoFor(updated, updated.userId === userId ? "owner" : "editor") : null; // deleted between the update and this read
}

export async function deleteTrip(
  userId: string,
  tripId: string,
): Promise<{ photoUrls: string[] } | null> {
  // One transaction, so a photo attached between the read and the delete cannot be left behind.
  const row = await prisma.$transaction(async (tx) => {
    const found = await tx.trip.findFirst({
      where: { id: tripId, userId },
      include: { stops: { select: { photoUrl: true } } },
    });
    if (found) await tx.trip.delete({ where: { id: tripId } });
    return found;
  });
  if (!row) return refuseEditor(userId, tripId);
  return {
    photoUrls: photoUrlsOf(row.stops),
  };
}

/**
 * A short string that changes whenever the trip or any of its stops changes: from the trip's updatedAt, the stop count and
 * the newest stop updatedAt, read in one query. Null when the trip is missing or not the caller's.
 */
export async function getTripVersion(userId: string, tripId: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ t: unknown; n: unknown; s: unknown }[]>`
    SELECT "t"."updatedAt" AS "t",
           (SELECT COUNT(*) FROM "Stop" WHERE "tripId" = "t"."id") AS "n",
           (SELECT MAX("updatedAt") FROM "Stop" WHERE "tripId" = "t"."id") AS "s"
    FROM "Trip" "t"
    WHERE "t"."id" = ${tripId}
      AND ("t"."userId" = ${userId} OR EXISTS (SELECT 1 FROM "TripMember" "m" WHERE "m"."tripId" = "t"."id" AND "m"."userId" = ${userId}))`;
  const r = rows[0];
  if (!r) return null;
  // The driver may hand back dates as Date objects (whose text form drops the milliseconds) or as stored text.
  const part = (v: unknown) => (v instanceof Date ? String(v.getTime()) : String(v));
  return createHash("sha256").update(`${part(r.t)}|${part(r.n)}|${part(r.s)}`).digest("hex").slice(0, 12);
}
