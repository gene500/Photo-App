import type { Prisma } from "@/generated/prisma/client";
import type { ActivityEntry, ActivityKind } from "@/lib/types";
import { prisma } from "./db";
import { displayName } from "./display-name";
import { logUnexpected } from "./http";

/** The newest rows kept per trip. */
export const MAX_ACTIVITY_PER_TRIP = 50;

type Tx = Prisma.TransactionClient;


/**
 * Writes one "who did what" row for a change made through the API, inside the caller's transaction, and keeps the newest
 * MAX_ACTIVITY_PER_TRIP rows. Trips with no members get nothing (returns null: nobody to tell). Returns the actor's display
 * name for a trip that has members, so the caller can show "last edited by" without another lookup. Best effort: a failure
 * here never fails the change itself.
 */
export async function recordActivity(
  tx: Tx,
  entry: { tripId: string; userId: string; kind: ActivityKind; stopName?: string | null },
): Promise<string | null> {
  try {
    if (!(await tx.tripMember.findFirst({ where: { tripId: entry.tripId }, select: { id: true } }))) return null;
    const user = await tx.user.findUnique({ where: { id: entry.userId }, select: { email: true, name: true } });
    if (!user) return null;
    const userName = displayName(user);
    await tx.tripActivity.create({
      data: { tripId: entry.tripId, userId: entry.userId, userName, kind: entry.kind, stopName: entry.stopName ?? null },
    });
    const old = await tx.tripActivity.findMany({
      where: { tripId: entry.tripId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: MAX_ACTIVITY_PER_TRIP,
      select: { id: true },
    });
    if (old.length > 0) await tx.tripActivity.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    return userName;
  } catch (e) {
    logUnexpected(e);
    return null;
  }
}

const KINDS: ReadonlySet<string> = new Set<ActivityKind>(["stop_added", "stop_changed", "stop_deleted", "stops_reordered", "trip_changed"]);

/** The newest activity of a trip (up to 50, newest first); the caller has already checked access. */
export async function listActivity(tripId: string): Promise<ActivityEntry[]> {
  const rows = await prisma.tripActivity.findMany({
    where: { tripId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_ACTIVITY_PER_TRIP,
  });
  return rows.map((r) => ({
    id: r.id,
    userName: r.userName,
    kind: KINDS.has(r.kind) ? (r.kind as ActivityKind) : "trip_changed",
    stopName: r.stopName,
    createdAt: r.createdAt.toISOString(),
  }));
}
