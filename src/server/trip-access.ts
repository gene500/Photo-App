import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./db";
import { HttpError } from "./http-error";

/** `owner` = Trip.userId; `editor` = a TripMember row. No role = no access (and the caller answers 404, as for a missing trip). */
export type TripRole = "owner" | "editor";

/** Prisma filter for the trips this account may open and edit: its own plus those it is a member of. Use as `where: { ...,  ...accessibleTrip(userId) }` or `trip: accessibleTrip(userId)`. */
export const accessibleTrip = (userId: string): Prisma.TripWhereInput => ({
  OR: [{ userId }, { members: { some: { userId } } }],
});

/** The caller's role for a trip, in one query; null when the trip is missing or not theirs (the two are never told apart). */
export async function tripRole(userId: string, tripId: string, db: Pick<typeof prisma, "trip"> = prisma): Promise<TripRole | null> {
  const row = await db.trip.findFirst({ where: { id: tripId, ...accessibleTrip(userId) }, select: { userId: true } });
  return row ? (row.userId === userId ? "owner" : "editor") : null;
}

/** The role of the caller for the trip a stop belongs to, with that trip's id and the stop's stored position; null when the stop is missing or not theirs. */
export async function stopRole(userId: string, stopId: string): Promise<{ role: TripRole; tripId: string; lat: number; lng: number } | null> {
  const row = await prisma.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) }, select: { tripId: true, lat: true, lng: true, trip: { select: { userId: true } } } });
  return row ? { role: row.trip.userId === userId ? "owner" : "editor", tripId: row.tripId, lat: row.lat, lng: row.lng } : null;
}

/** May read the trip (owner or editor). */
export const mayView = (role: TripRole | null): role is TripRole => role === "owner" || role === "editor";
/** May add, change, delete, reorder and optimize stops, and edit the trip's name, date and start time. */
export const mayEditStops = (role: TripRole | null): role is TripRole => role === "owner" || role === "editor";
/** Delete the trip, the share link, invitations and removing members. */
export const isOwner = (role: TripRole | null): role is "owner" => role === "owner";

export const FORBIDDEN_OWNER_ONLY = "Only the trip's owner can do this";

/**
 * For an owner-only action whose owner-scoped query found nothing: an editor learns they may not (403: they already
 * know the trip exists); anyone else gets null so the caller answers 404 exactly as for a missing trip.
 */
export async function refuseEditor(userId: string, tripId: string): Promise<null> {
  if ((await tripRole(userId, tripId)) === "editor") throw new HttpError(403, FORBIDDEN_OWNER_ONLY);
  return null;
}
