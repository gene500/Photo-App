import type { Prisma } from "@/generated/prisma/client";
import type { ActivityEntry, ActivityKind } from "@/lib/types";
import { prisma } from "./db";
import { displayName } from "./display-name";
import { logUnexpected } from "./http";

/** The newest ordinary rows (trip and stop edits) kept per trip. */
export const MAX_ACTIVITY_PER_TRIP = 50;
/** The newest stop_deleted rows kept per trip, apart from the ordinary ones, so edits and junk add/delete pairs cannot flush the member rows. */
export const MAX_PROTECTED_ACTIVITY_PER_TRIP = 30;
/** The newest member_* rows kept per trip: a class only membership events can trim (they need the owner or an invite; a flood that evicts another person's row needs many distinct accounts, about one per invite use). */
export const MAX_MEMBER_ACTIVITY_PER_TRIP = 30;

type Tx = Prisma.TransactionClient;

/** Three classes, each trimmed on its own: ordinary edits, deleted stops, and membership changes. */
const classOf = (kind: string): "member" | "deleted" | "other" => (kind.startsWith("member_") ? "member" : kind === "stop_deleted" ? "deleted" : "other");

/**
 * Which `n` member rows (oldest first) to drop. One account that leaves and rejoins over and over must not flush other people's rows
 * (R6S-2): the row to go is always the oldest of whoever has the most rows, so the newest row of every account is kept as long as
 * the cap allows; only when every account has a single row does the oldest overall go.
 */
export function pickMemberDrops<T extends { id: string; userId: string | null }>(own: T[], n: number): T[] {
  const left = [...own];
  const dropped: T[] = [];
  while (dropped.length < n && left.length > 0) {
    const counts = new Map<string | null, number>();
    for (const r of left) counts.set(r.userId, (counts.get(r.userId) ?? 0) + 1);
    const most = Math.max(...counts.values());
    const victim = most > 1 ? left.findIndex((r) => counts.get(r.userId) === most) : 0;
    dropped.push(left.splice(victim, 1)[0]!);
  }
  return dropped;
}

/**
 * Writes one "who did what" row for a change made through the API, inside the caller's transaction, and keeps the newest
 * MAX_ACTIVITY_PER_TRIP ordinary rows and the newest MAX_PROTECTED_ACTIVITY_PER_TRIP stop_deleted and MAX_MEMBER_ACTIVITY_PER_TRIP member_* ones (each class trimmed on its own, oldest first, so the row just written is never the one dropped). Trips with no members get nothing (returns null: nobody to tell). Returns the actor's display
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
    const rows = await tx.tripActivity.findMany({
      where: { tripId: entry.tripId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, kind: true, userId: true },
    });
    const trim = async (cls: ReturnType<typeof classOf>, cap: number) => {
      const own = rows.filter((r) => classOf(r.kind) === cls); // oldest first
      if (own.length <= cap) return;
      const drop = cls === "member" ? pickMemberDrops(own, own.length - cap) : own.slice(0, own.length - cap);
      await tx.tripActivity.deleteMany({ where: { id: { in: drop.map((r) => r.id) } } });
    };
    await trim("other", MAX_ACTIVITY_PER_TRIP);
    await trim("deleted", MAX_PROTECTED_ACTIVITY_PER_TRIP);
    await trim("member", MAX_MEMBER_ACTIVITY_PER_TRIP);
    return userName;
  } catch (e) {
    logUnexpected(e);
    return null;
  }
}

const KINDS: ReadonlySet<string> = new Set<ActivityKind>(["stop_added", "stop_changed", "stop_deleted", "stops_reordered", "trip_changed", "member_joined", "member_left", "member_removed"]);

/** The newest activity of a trip (up to 110, newest first); the caller has already checked access. */
export async function listActivity(tripId: string): Promise<ActivityEntry[]> {
  const rows = await prisma.tripActivity.findMany({
    where: { tripId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_ACTIVITY_PER_TRIP + MAX_PROTECTED_ACTIVITY_PER_TRIP + MAX_MEMBER_ACTIVITY_PER_TRIP,
  });
  return rows.map((r) => ({
    id: r.id,
    userName: r.userName,
    kind: KINDS.has(r.kind) ? (r.kind as ActivityKind) : "trip_changed",
    stopName: r.stopName,
    createdAt: r.createdAt.toISOString(),
  }));
}
