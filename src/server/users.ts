import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "./db";
import { hasPrismaCode, photoUrlsOf } from "./prisma-helpers";
import { TtlCache } from "./suggestions/cache";

const BCRYPT_COST = 10;

export class DuplicateEmailError extends Error {
  constructor() {
    super("An account with that email already exists");
    this.name = "DuplicateEmailError";
  }
}

export class SignupTokenUsedError extends Error {
  constructor() {
    super("This form has already been used. Please wait a moment and try again");
    this.name = "SignupTokenUsedError";
  }
}

/** The sign-up form token an account uses up (see signupTokenRecord): kept in the rate-limit counter table until it expires. */
type SignupTicket = { key: string; expiresAt: number };

export async function isSignupTicketUsed(ticket: SignupTicket): Promise<boolean> {
  return (await prisma.rateLimitCounter.findUnique({ where: { key: ticket.key }, select: { key: true } })) !== null;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Creates the account. With a `ticket`, the account and the spending of the ticket happen together or not at all. */
export async function createUser(
  email: string,
  password: string,
  ticket?: SignupTicket,
): Promise<{ id: string; email: string }> {
  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
  const data = { email: normalizeEmail(email), passwordHash };
  try {
    // One transaction: of two requests with the same ticket only one can insert its row, and a taken email rolls the row back.
    const user = ticket
      ? (await prisma.$transaction([
          prisma.rateLimitCounter.create({ data: { key: ticket.key, count: 1, resetAt: BigInt(ticket.expiresAt) } }),
          prisma.user.create({ data }),
        ]))[1]
      : await prisma.user.create({ data });
    return { id: user.id, email: user.email };
  } catch (e) {
    if (!hasPrismaCode(e, "P2002")) throw e;
    // Which of the two was already there? A rolled-back attempt leaves no ticket row of its own behind.
    if (ticket && (await isSignupTicketUsed(ticket))) throw new SignupTokenUsedError();
    throw new DuplicateEmailError();
  }
}

// A hash to compare against when the email is unknown, so "no such user" costs the same bcrypt time as "wrong
// password" and response timing doesn't reveal which emails have accounts. Computed once per instance.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= bcrypt.hash("not-a-real-password", BCRYPT_COST));

/**
 * Whether the password matches the hash. bcrypt only reads the first 72 bytes (signup refuses longer ones), so a longer
 * password that merely starts with the right 72 is wrong. The compare runs first so the timing does not change.
 */
async function passwordMatches(password: string, hash: string): Promise<boolean> {
  const ok = await bcrypt.compare(password, hash);
  return ok && new TextEncoder().encode(password).length <= 72;
}

/**
 * The account for an email and password, or null. `sessionVersion` comes from the same row as the hash that was
 * checked: the sign-in token must carry that value, so a password change that commits during the check ends this
 * sign-in too.
 */
export async function verifyCredentials(
  email: string,
  password: string,
): Promise<{ id: string; email: string; sessionVersion: number } | null> {
  const user = await prisma.user.findUnique({ where: { email: normalizeEmail(email) } });
  // A Google-only account has no password: compare against the dummy so the timing matches, and refuse.
  const usable = user?.passwordSet ? user.passwordHash : undefined;
  const ok = await passwordMatches(password, usable ?? (await getDummyHash()));
  return user && usable && ok ? { id: user.id, email: user.email, sessionVersion: user.sessionVersion } : null;
}

export const EMAIL_IN_USE = "email-in-use";

/**
 * The account for a verified Google identity, created on first use. An existing account that has the same email but
 * was not made with this Google identity is never taken over: the caller refuses the sign-in (EMAIL_IN_USE).
 */
export async function findOrCreateGoogleUser(sub: string, email: string): Promise<{ id: string; email: string } | typeof EMAIL_IN_USE> {
  const bySub = await prisma.user.findUnique({ where: { googleSub: sub } });
  if (bySub) return { id: bySub.id, email: bySub.email };
  const normalized = normalizeEmail(email);
  if (await prisma.user.findUnique({ where: { email: normalized } })) return EMAIL_IN_USE;
  // The password is random and never shown: this account signs in with Google only.
  const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), BCRYPT_COST);
  try {
    const user = await prisma.user.create({ data: { email: normalized, passwordHash, passwordSet: false, googleSub: sub } });
    return { id: user.id, email: user.email };
  } catch (e) {
    if (hasPrismaCode(e, "P2002")) return EMAIL_IN_USE; // lost a race with a concurrent signup of the same email
    throw e;
  }
}

/** Whether this account has a password (false for Google-only accounts). */
export async function hasPassword(userId: string): Promise<boolean> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { passwordSet: true } });
  return row?.passwordSet ?? true;
}

// Every signed-in request checks the session version, which is a database round trip. Remember the answer briefly per
// server instance; revoking clears it on the instance that handled the revoke, and other instances see it within the TTL.
const SESSION_VERSION_TTL_MS = 15_000;
// Next bundles route handlers and pages as separate module instances, so the cache lives on globalThis: a revoke made
// in a route handler must clear the entry the page-side check reads, or the old session stays valid for the whole TTL.
const globalForVersions = globalThis as unknown as { __sessionVersions?: TtlCache<number | null> };
const versions = (globalForVersions.__sessionVersions ??= new TtlCache<number | null>(SESSION_VERSION_TTL_MS, 2000));
export const clearSessionVersionCache = () => versions.clear();

/**
 * The user's current session version, or null when the account no longer exists. `atLeast` is the version the caller's
 * token carries: versions only go up, so a remembered value below it is out of date (changed on another instance).
 */
export async function getSessionVersion(userId: string, atLeast = 0): Promise<number | null> {
  const cached = versions.get(userId);
  if (cached !== undefined && !(cached !== null && cached < atLeast)) return cached;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { sessionVersion: true } });
  const version = row?.sessionVersion ?? null;
  versions.set(userId, version);
  return version;
}

/** Invalidates every sign-in token issued so far for this user ("sign out everywhere"). */
export async function revokeAllSessions(userId: string): Promise<void> {
  // The invitations this account sent go with its sessions: a link taken with a stolen session must not outlive it.
  await prisma.$transaction([
    prisma.user.updateMany({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } }),
    prisma.tripInvite.deleteMany({ where: { createdById: userId } }),
  ]);
  versions.delete(userId);
}

/**
 * Sets a new password after checking the current one, and ends every session, this one included.
 * Returns false for a wrong current password and "conflict" when another change got in first (the current password was right).
 */
export async function changePassword(userId: string, currentPassword: string, newPassword: string): Promise<boolean | "conflict"> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.passwordSet || !(await passwordMatches(currentPassword, user.passwordHash))) return false;
  // Compare-and-swap on the hash that was just checked: of several simultaneous changes only one wins.
  const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
  const count = await prisma.$transaction(async (tx) => {
    const r = await tx.user.updateMany({
      where: { id: userId, passwordHash: user.passwordHash },
      data: { passwordHash: newHash, sessionVersion: { increment: 1 } },
    });
    // Same as "sign out everywhere": invitations sent from this account (possibly by someone holding it) are cancelled.
    if (r.count === 1) await tx.tripInvite.deleteMany({ where: { createdById: userId } });
    return r.count;
  });
  versions.delete(userId);
  return count === 1 ? true : "conflict";
}

/** The account's display name (null = the part of the email before "@") and how many trips it owns that other people are members of. */
export async function getAccountProfile(userId: string): Promise<{ name: string | null; sharedOwnedTrips: number }> {
  const [user, sharedOwnedTrips] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    prisma.trip.count({ where: { userId, members: { some: {} } } }),
  ]);
  return { name: user?.name ?? null, sharedOwnedTrips };
}

/** Saves the name other members see (null clears it). */
export async function setDisplayName(userId: string, name: string | null): Promise<void> {
  await prisma.user.updateMany({ where: { id: userId }, data: { name } });
}

/** A Google-only account may be deleted only this long after the user last signed in. */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;
/** Returned by deleteAccount when a Google-only account's sign-in is too old: sign in again, then retry. */
export const REAUTH_REQUIRED = "reauth-required";

/** Returned by deleteAccount when the account no longer exists (e.g. a concurrent delete won): nothing left to do. */
export const ACCOUNT_GONE = "account-gone";

/**
 * Permanently deletes the account after checking the password (or, for a Google-only account, the typed email
 * plus a sign-in within REAUTH_WINDOW_MS; `authTime` is the epoch ms of that sign-in). Trips and stops go with it
 * (cascade); the stops' photo URLs are returned so the caller can remove the files.
 * null = wrong password/email; ACCOUNT_GONE = no such account (already deleted); REAUTH_REQUIRED = the sign-in is too old.
 */
export async function deleteAccount(
  userId: string,
  proof: { password?: string; confirmEmail?: string; authTime?: number },
): Promise<{ photoUrls: string[] } | typeof REAUTH_REQUIRED | typeof ACCOUNT_GONE | null> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return ACCOUNT_GONE;
  // The email is not a secret to whoever holds the session, so a Google-only account also needs a fresh sign-in.
  // A token without a sign-in time (issued before this check existed) counts as stale.
  if (!user.passwordSet && !(proof.authTime !== undefined && Date.now() - proof.authTime <= REAUTH_WINDOW_MS)) return REAUTH_REQUIRED;
  // Password accounts confirm with the password; Google-only accounts (no password) by typing their email address.
  const confirmed = user.passwordSet
    ? proof.password !== undefined && (await passwordMatches(proof.password, user.passwordHash))
    : proof.confirmEmail !== undefined && normalizeEmail(proof.confirmEmail) === user.email;
  if (!confirmed) return null;
  // One transaction, so a photo attached between the read and the delete cannot be left behind.
  let stops: { photoUrl: string | null }[];
  try {
    stops = await prisma.$transaction(async (tx) => {
      const rows = await tx.stop.findMany({ where: { trip: { userId } }, select: { photoUrl: true } });
      // Files that only an upload record points at (an upload that died before its stop was updated) would be orphaned
      // by the cascade below, so their addresses are collected too.
      const files = await tx.photoFile.findMany({ where: { userId }, select: { photoUrl: true } });
      // Invitations addressed to this email go too, but only when Google verified the address for this account: an
      // unverified sign-up must not be able to wipe other owners' invitations to an address it merely typed.
      if (user.googleSub) await tx.tripInvite.deleteMany({ where: { email: user.email.toLowerCase() } });
      await tx.user.delete({ where: { id: userId } });
      return [...rows, ...files];
    });
  } catch (e) {
    // A concurrent delete removed the user between the read and ours (Prisma P2025: record not found).
    if (hasPrismaCode(e, "P2025")) return ACCOUNT_GONE;
    throw e;
  }
  versions.delete(userId);
  return { photoUrls: [...new Set(photoUrlsOf(stops))] };
}
