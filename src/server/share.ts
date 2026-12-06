import { randomBytes } from "node:crypto";
import type { PublicTrip, ShareStatus } from "@/lib/types";
import { mapLoadState, type MapLoadState } from "./budget";
import { prisma } from "./db";
import { toPublicTripDto } from "./mappers";
import { POLICIES } from "./rate-limit";
import { peekShared } from "./shared-limit";
import { refuseEditor } from "./trip-access";
import { tokenKeyOf } from "./usage-pass";

/** 32 random bytes as base64url is exactly 43 characters. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const newShareToken = () => randomBytes(32).toString("base64url");

/** The owner's share token, creating it on first use. Null when the trip is not theirs; an editor is refused with a 403. */
export async function createShareToken(userId: string, tripId: string): Promise<string | null> {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, userId }, select: { shareToken: true } });
  if (!trip) return refuseEditor(userId, tripId);
  if (trip.shareToken) return trip.shareToken;
  // Only fills an empty slot, so two concurrent requests settle on one token.
  await prisma.trip.updateMany({ where: { id: tripId, userId, shareToken: null }, data: { shareToken: newShareToken() } });
  const row = await prisma.trip.findFirst({ where: { id: tripId, userId }, select: { shareToken: true } });
  return row?.shareToken ?? null;
}

/** Revokes the link. False when the trip is not the user's. */
export async function revokeShareToken(userId: string, tripId: string): Promise<boolean> {
  const { count } = await prisma.trip.updateMany({ where: { id: tripId, userId }, data: { shareToken: null } });
  if (count > 0) return true;
  await refuseEditor(userId, tripId);
  return false;
}

/**
 * Where a link stands today, and whether its page starts the live map. Anyone can open a share page and use up its daily
 * map loads, so that alone does not switch the map off: only together with a month's total that is already at warn. From
 * 80% (shared-off) no share page starts one.
 */
export async function linkMapStatus(token: string): Promise<{ loadsUsedUp: boolean; liveMap: boolean }> {
  const [state, loads]: [MapLoadState, number] = await Promise.all([mapLoadState(), peekShared("usage-ping-token-day", tokenKeyOf(token))]);
  const loadsUsedUp = loads >= POLICIES["usage-ping-token-day"].limit;
  return { loadsUsedUp, liveMap: state === "ok" || (state === "warn" && !loadsUsedUp) };
}

/** What the owner's share panel is told about the trip's link. Null when the trip is not theirs; all quiet with no link. */
export async function shareStatus(userId: string, tripId: string): Promise<ShareStatus | null> {
  const trip = await prisma.trip.findFirst({ where: { id: tripId, userId }, select: { shareToken: true } });
  if (!trip) return refuseEditor(userId, tripId);
  if (!trip.shareToken) return { mapLoadsUsedUp: false, liveMapShown: true, mapImagesUsedUp: false };
  const [{ loadsUsedUp, liveMap }, images] = await Promise.all([linkMapStatus(trip.shareToken), peekShared("usage-ping-token-static-day", tokenKeyOf(trip.shareToken))]);
  return { mapLoadsUsedUp: loadsUsedUp, liveMapShown: liveMap, mapImagesUsedUp: images >= POLICIES["usage-ping-token-static-day"].limit };
}

/** The sanitized trip plus its owner's id (for per-owner limits only; never sent to the page). Null for an unknown, malformed or revoked token. */
export async function loadSharedTrip(token: string): Promise<{ trip: PublicTrip; ownerId: string } | null> {
  if (!TOKEN_RE.test(token)) return null;
  const row = await prisma.trip.findUnique({ where: { shareToken: token }, include: { stops: true } });
  return row ? { trip: toPublicTripDto(row), ownerId: row.userId } : null;
}
