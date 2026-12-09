import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { InviteCreateInput } from "@/lib/validation";
import { prisma } from "./db";
import { enforceSharedLimit } from "./shared-limit";
import { HttpError } from "./http-error";
import { hasPrismaCode } from "./prisma-helpers";
import { displayName } from "./trips";
import { refuseEditor } from "./trip-access";
import { recordActivity } from "./trip-activity";

export const MAX_MEMBERS = 10;
export const MAX_PENDING_INVITES = 20;
const DEFAULT_MAX_USES = 5;
const DEFAULT_DAYS = 7;
const DAY_MS = 86_400_000;

/** 32 random bytes as base64url is exactly 43 characters (the same shape as the share token). */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** One answer for every way an invitation can fail (unknown, expired, revoked, used up, meant for another account), so nothing is learned from it. */
const invalid = () => new HttpError(404, "This invitation is not valid");

export type InviteDto = { id: string; email: string | null; createdAt: string; expiresAt: string; maxUses: number; uses: number };
/** The inviter's display name is free text anyone can set, so their email is shown next to it (to a Google-verified recipient only). */
export type MyInvitation = { id: string; tripId: string; tripName: string; from: { name: string; email: string; emailVerified: boolean }; expiresAt: string };

/** At most this many pending email invitations may be addressed to one address by one inviting account. */
export const MAX_PENDING_PER_ADDRESS = 5;
const ADDRESS_REFUSED = "You can't send another invitation to that address right now. Send a link instead.";
/** Longest list of invitations one account is shown (the newest; the rest can be reached by declining these). */
const MAX_LISTED_INVITATIONS = 10;
/** Used-up or expired invitations (and the addresses in them) are deleted by the daily cleanup this long after expiry. */
const INVITE_KEEP_AFTER_EXPIRY_MS = 30 * DAY_MS;

/**
 * Whether the account signed in with Google, which verifies its email. Sign-up with a password does not, so only
 * Google accounts may see, accept or decline an invitation by its email address; everyone else uses a link.
 */
async function isGoogleVerified(db: { user: { findUnique: typeof prisma.user.findUnique } }, userId: string): Promise<string | null> {
  const me = await db.user.findUnique({ where: { id: userId }, select: { email: true, googleSub: true } });
  return me?.googleSub ? me.email.toLowerCase() : null;
}

const toInviteDto = (r: { id: string; email: string | null; createdAt: Date; expiresAt: Date; maxUses: number; uses: number }): InviteDto => ({
  id: r.id, email: r.email, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(), maxUses: r.maxUses, uses: r.uses,
});

/** An invitation that can still be accepted. */
const usable = (now: Date) => ({ expiresAt: { gt: now } });

/**
 * The owner's new invitation and its token, which is returned this once (only its hash is stored).
 * Null when the trip is not theirs; an editor is refused with 403. 409 at 20 pending invitations; 429 past the daily
 * cap of new email invitations per account.
 */
export async function createInvite(ownerId: string, tripId: string, input: InviteCreateInput): Promise<{ invite: InviteDto; token: string } | null> {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const email = input.email?.trim().toLowerCase() || null;
  const data = {
    tripId,
    tokenHash: hashToken(token),
    email,
    createdById: ownerId,
    expiresAt: new Date(now.getTime() + (input.expiresInDays ?? DEFAULT_DAYS) * DAY_MS),
    maxUses: email ? 1 : (input.maxUses ?? DEFAULT_MAX_USES),
  };
  if (email) await enforceSharedLimit("invite-email-day", ownerId);
  const row = await prisma.$transaction(async (tx) => {
    if (!(await tx.trip.findFirst({ where: { id: tripId, userId: ownerId }, select: { id: true } }))) return null;
    // Dead invitations (expired or used up) are cleaned out, and a new one for the same email replaces the old.
    await tx.tripInvite.deleteMany({ where: { tripId, OR: [{ expiresAt: { lte: now } }, ...(email ? [{ email }] : [])] } });
    if (email) {
      // Email invitations have one use, so an unused, unexpired one is pending. Other trips only: this trip's was just replaced.
      // The cap counts this inviter's own invitations only, so no other account can use up this owner's slots (there is
      // no app-wide ceiling: free accounts could use it to block an address). The recipient's list shows the newest few.
      const live = { email, uses: 0, expiresAt: { gt: now } };
      const mine = await tx.tripInvite.count({ where: { ...live, createdById: ownerId } });
      if (mine >= MAX_PENDING_PER_ADDRESS) throw new HttpError(409, ADDRESS_REFUSED);
    }
    const pending = (await tx.tripInvite.findMany({ where: { tripId }, select: { uses: true, maxUses: true } })).filter((i) => i.uses < i.maxUses).length;
    if (pending >= MAX_PENDING_INVITES) throw new HttpError(409, `A trip can have at most ${MAX_PENDING_INVITES} pending invitations`);
    return tx.tripInvite.create({ data });
  });
  if (!row) return refuseEditor(ownerId, tripId);
  return { invite: toInviteDto(row), token };
}

/** The trip's pending invitations (never their tokens). Null when not theirs; 403 for an editor. */
export async function listInvites(ownerId: string, tripId: string): Promise<InviteDto[] | null> {
  const trip = await prisma.trip.findFirst({
    where: { id: tripId, userId: ownerId },
    select: { invites: { where: usable(new Date()), orderBy: { createdAt: "desc" } } },
  });
  if (!trip) return refuseEditor(ownerId, tripId);
  return trip.invites.filter((i) => i.uses < i.maxUses).map(toInviteDto);
}

/** Withdraws an invitation; its link stops working at once. False when there is none (or the trip is not theirs); 403 for an editor. */
export async function revokeInvite(ownerId: string, tripId: string, inviteId: string): Promise<boolean> {
  const { count } = await prisma.tripInvite.deleteMany({ where: { id: inviteId, tripId, trip: { userId: ownerId } } });
  if (count > 0) return true;
  await refuseEditor(ownerId, tripId);
  return false;
}

/** The invitations addressed to this Google-verified account's email, newest first. Anyone else gets an empty list. */
export async function listMyInvitations(userId: string): Promise<MyInvitation[]> {
  const email = await isGoogleVerified(prisma, userId);
  if (!email) return [];
  const rows = await prisma.tripInvite.findMany({
    where: { email, uses: 0, ...usable(new Date()), trip: { userId: { not: userId }, members: { none: { userId } } } }, // not for a trip this account owns or is already on
    orderBy: { createdAt: "desc" },
    take: MAX_LISTED_INVITATIONS,
    select: { id: true, tripId: true, expiresAt: true, trip: { select: { name: true, user: { select: { email: true, name: true, googleSub: true } } } } },
  });
  return rows.map((r) => ({ id: r.id, tripId: r.tripId, tripName: r.trip.name, from: { name: displayName(r.trip.user), email: r.trip.user.email, emailVerified: r.trip.user.googleSub !== null }, expiresAt: r.expiresAt.toISOString() }));
}

/** Declines (deletes) an email invitation addressed to this Google-verified account. False when there is none, or for any other account. */
export async function declineInvite(userId: string, inviteId: string): Promise<boolean> {
  const email = await isGoogleVerified(prisma, userId);
  if (!email) return false;
  const { count } = await prisma.tripInvite.deleteMany({ where: { id: inviteId, email } });
  return count > 0;
}

/**
 * Joins the trip as an editor. By link token (an email-bound invitation also needs the account's email to match) or, for
 * an email invitation, by the id from the account's own list. Every failure to find a usable invitation is the same 404.
 * The use is counted by one guarded UPDATE inside the transaction, so maxUses cannot be exceeded by parallel accepts.
 * Joining a trip one is already on (member or owner) changes and uses nothing (`joined: false`).
 */
export async function acceptInvite(userId: string, by: { token: string } | { inviteId: string }): Promise<{ tripId: string; joined: boolean }> {
  if ("token" in by && !TOKEN_RE.test(by.token)) throw invalid();
  try {
    return await prisma.$transaction(async (tx) => {
      const now = new Date();
      const invite = "token" in by
        ? await tx.tripInvite.findUnique({ where: { tokenHash: hashToken(by.token) } })
        : await tx.tripInvite.findUnique({ where: { id: by.inviteId } });
      if (!invite) throw invalid();
      if ("token" in by) {
        const a = Buffer.from(invite.tokenHash);
        const b = Buffer.from(hashToken(by.token));
        if (a.length !== b.length || !timingSafeEqual(a, b)) throw invalid();
      } else if (!invite.email) {
        throw invalid(); // by id only works for an invitation addressed to an email (a link's id is not a secret)
      }
      const me = await tx.user.findUnique({ where: { id: userId }, select: { email: true, googleSub: true } });
      if (!me) throw new HttpError(401, "Not signed in");
      if (invite.email && invite.email !== me.email.toLowerCase()) throw invalid();
      // An email-bound invitation (by id or by token) needs an account whose email Google verified; a password account's
      // email is unproven. A link invitation has no email and needs nothing. (By id, only email invitations get here.)
      if (invite.email && !me.googleSub) throw invalid();
      const trip = await tx.trip.findUnique({ where: { id: invite.tripId }, select: { userId: true } });
      if (!trip) throw invalid();
      if (trip.userId === userId) return { tripId: invite.tripId, joined: false };
      if (await tx.tripMember.findUnique({ where: { tripId_userId: { tripId: invite.tripId, userId } }, select: { id: true } })) return { tripId: invite.tripId, joined: false };
      if (invite.expiresAt <= now) throw invalid();
      // The single guarded statement: it only counts a use while the invitation is unexpired and not used up.
      const { count } = await tx.tripInvite.updateMany({
        where: { id: invite.id, expiresAt: { gt: now }, uses: { lt: invite.maxUses } },
        data: { uses: { increment: 1 } },
      });
      if (count !== 1) throw invalid();
      // Insert first, then count in the same transaction: a parallel accept that pushes the trip over the cap throws and
      // rolls back its member row and its use. (SQLite runs one writer at a time, and the use update above already took the lock.)
      await tx.tripMember.create({ data: { tripId: invite.tripId, userId, role: "editor", invitedById: invite.createdById } });
      if ((await tx.tripMember.count({ where: { tripId: invite.tripId } })) > MAX_MEMBERS) throw new HttpError(409, `A trip can have at most ${MAX_MEMBERS} editors`);
      await recordActivity(tx, { tripId: invite.tripId, userId, kind: "member_joined" });
      return { tripId: invite.tripId, joined: true };
    });
  } catch (e) {
    // The same account joined in parallel: the other request won and this one rolled back (its use too); it is already a member.
    if (hasPrismaCode(e, "P2002")) {
      const invite = "token" in by
        ? await prisma.tripInvite.findUnique({ where: { tokenHash: hashToken(by.token) }, select: { tripId: true } })
        : await prisma.tripInvite.findUnique({ where: { id: by.inviteId }, select: { tripId: true } });
      if (invite) return { tripId: invite.tripId, joined: false };
      throw invalid();
    }
    throw e;
  }
}

/**
 * The owner removes an editor, and every open invitation of that trip is cancelled with it (otherwise the removed
 * person could rejoin with the old link). False when that account is not a member (or the trip is not theirs); 403 for an editor.
 */
export async function removeMember(ownerId: string, tripId: string, memberUserId: string): Promise<boolean> {
  const removed = await prisma.$transaction(async (tx) => {
    const gone = await tx.user.findUnique({ where: { id: memberUserId }, select: { email: true, name: true } });
    const { count } = await tx.tripMember.deleteMany({ where: { tripId, userId: memberUserId, trip: { userId: ownerId } } });
    if (count > 0) {
      await tx.tripInvite.deleteMany({ where: { tripId } });
      // The row names the removed person; the actor is the owner. (Nothing is written when no member is left.)
      await recordActivity(tx, { tripId, userId: ownerId, kind: "member_removed", stopName: gone ? displayName(gone) : null });
    }
    return count > 0;
  });
  if (removed) return true;
  await refuseEditor(ownerId, tripId);
  return false;
}

/** The daily cleanup: deletes invitations (and the email addresses in them) that are used up, or that expired 30 days ago. Returns how many went. */
export async function purgeOldInvites(now = new Date()): Promise<number> {
  const old = await prisma.tripInvite.deleteMany({ where: { expiresAt: { lte: new Date(now.getTime() - INVITE_KEEP_AFTER_EXPIRY_MS) } } });
  // "Used up" compares two columns, which the query builder cannot; the candidates are the rows with at least one use.
  const used = (await prisma.tripInvite.findMany({ where: { uses: { gt: 0 } }, select: { id: true, uses: true, maxUses: true } })).filter((i) => i.uses >= i.maxUses).map((i) => i.id);
  const spent = used.length ? await prisma.tripInvite.deleteMany({ where: { id: { in: used } } }) : { count: 0 };
  return old.count + spent.count;
}

/** An editor leaves. False when the account is not a member; 400 for the owner. */
export async function leaveTrip(userId: string, tripId: string): Promise<boolean> {
  const count = await prisma.$transaction(async (tx) => {
    const r = await tx.tripMember.deleteMany({ where: { tripId, userId } });
    if (r.count > 0) await recordActivity(tx, { tripId, userId, kind: "member_left" });
    return r.count;
  });
  if (count > 0) return true;
  if (await prisma.trip.findFirst({ where: { id: tripId, userId }, select: { id: true } })) throw new HttpError(400, "The owner cannot leave the trip");
  return false;
}
