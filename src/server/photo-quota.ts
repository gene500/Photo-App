import { ACCOUNT_PHOTO_LIMIT_BYTES, LEGACY_MAX_PHOTO_BYTES, PHOTO_LIMIT_LABEL, PHOTO_LIMIT_MESSAGE } from "@/lib/photo-rules";
import { Prisma } from "@/generated/prisma/client";
import { isOwner } from "./budget";
import { prisma } from "./db";
import { HttpError } from "./http-error";
import { storedPhotoSize } from "./photos";

/**
 * The per-account photo storage limit. What an account uses is worked out from the database each time (no running total
 * that could drift): the recorded size of every photo its stops point at, plus uploads still being saved. So removing a
 * photo, stop, trip or account frees the space by itself. There is also a ceiling for all accounts together (accounts are
 * free, so a per-account limit alone does not bound what is stored): the sum of every recorded size. The app owner is not
 * held to that ceiling (only to the per-account limit), though their photos count in the sum.
 */

/** How long an upload counts before a stop points at it; far longer than a request can run. */
export const PENDING_UPLOAD_MS = 15 * 60_000;
/** Older photos (stored before sizes were recorded) measured per upload, at most, and how that work is bounded. */
export const MEASURE_BATCH = 200;
const MEASURE_PARALLEL = 10;
const MEASURE_DEADLINE_MS = 8_000;
const MEASURE_MAX_FAILURES = 10;

const RETRY_S = 30;
const TAKE_ATTEMPTS = 3;

/** The ceiling for all accounts together when APP_PHOTO_LIMIT_GB is unset or is not a number of 0 or more. */
const APP_PHOTO_LIMIT_DEFAULT_GB = 5;
const APP_PHOTO_FULL_MESSAGE = "Photo uploads are paused because the app's photo storage is full. Your photo was not uploaded.";

function appPhotoLimitGb(): number {
  const raw = process.env.APP_PHOTO_LIMIT_GB?.trim();
  const set = raw ? Number(raw) : NaN;
  return Number.isFinite(set) && set >= 0 ? set : APP_PHOTO_LIMIT_DEFAULT_GB;
}

/** The account's stops that point at a photo with no recorded size. */
const unmeasured = (userId: string) => Prisma.sql`
  FROM "Stop" s JOIN "Trip" t ON t."id" = s."tripId"
  WHERE t."userId" = ${userId} AND s."photoUrl" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "PhotoFile" f WHERE f."photoUrl" = s."photoUrl")`;

/**
 * Asks the storage for the size of some older photos and saves the answers. A photo it could not ask about stays
 * unmeasured and is asked about again on a later upload. Returns whether the storage failed to answer.
 */
async function measureOlderPhotos(userId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ photoUrl: string }[]>`
    SELECT DISTINCT s."photoUrl" AS "photoUrl" ${unmeasured(userId)} LIMIT ${MEASURE_BATCH}`;
  if (rows.length === 0) return false;
  const deadline = Date.now() + MEASURE_DEADLINE_MS;
  const found: [string, number][] = [];
  let next = 0;
  let failures = 0;
  const worker = async () => {
    while (next < rows.length && failures < MEASURE_MAX_FAILURES && Date.now() < deadline) {
      const { photoUrl } = rows[next++]!;
      // A signal of its own for each lookup (one shared by hundreds would collect listeners), ending with the batch's time.
      const bytes = await storedPhotoSize(photoUrl, AbortSignal.timeout(Math.max(0, deadline - Date.now())));
      if (bytes === null) failures++;
      else found.push([photoUrl, bytes]);
    }
  };
  await Promise.all(Array.from({ length: MEASURE_PARALLEL }, worker));
  if (found.length > 0) {
    // One statement for the whole batch, and only for photos a stop still points at.
    await prisma.$executeRaw`
      INSERT OR IGNORE INTO "PhotoFile" ("photoUrl", "userId", "bytes")
      SELECT json_extract(j."value", '$[0]'), ${userId}, json_extract(j."value", '$[1]')
      FROM json_each(${JSON.stringify(found)}) j
      WHERE EXISTS (
        SELECT 1 FROM "Stop" s JOIN "Trip" t ON t."id" = s."tripId"
        WHERE s."photoUrl" = json_extract(j."value", '$[0]') AND t."userId" = ${userId})`;
  }
  return failures > 0;
}

/**
 * Takes `bytes` of the account's storage for a photo about to be saved as `photoUrl`, in place of `replacing` (the
 * stop's current photo). Throws, and takes nothing, when it does not fit: 413 at the limit, or 503 when the only reason
 * is that some older photos have no known size yet (each is then counted as the largest it could be, never as free),
 * or 507 when the account has room but all accounts together are at the app's ceiling (logged for the owner; the owner's
 * own uploads are not held to the ceiling).
 * A replacement no bigger than the photo it replaces is always allowed. The record is removed by deletePhotoFile, and
 * one that nothing uses any more by the daily clean-up (removeUnusedPhotos), so it does not fill the ceiling for good.
 */
export async function reservePhotoSpace(userId: string, photoUrl: string, bytes: number, replacing: string | null, now = Date.now()): Promise<void> {
  const unreachable = await measureOlderPhotos(userId);
  // Recorded photos: those a stop points at, and uploads still being saved.
  const known = Prisma.sql`(
    SELECT COALESCE(SUM(f."bytes"), 0) FROM "PhotoFile" f
    WHERE f."userId" = ${userId} AND f."photoUrl" IS NOT ${replacing} AND (
      f."pendingUntil" > ${now} OR EXISTS (
        SELECT 1 FROM "Stop" s JOIN "Trip" t ON t."id" = s."tripId"
        WHERE s."photoUrl" = f."photoUrl" AND t."userId" = ${userId})))`;
  const unknownCount = Prisma.sql`(SELECT COUNT(DISTINCT s."photoUrl") ${unmeasured(userId)} AND s."photoUrl" IS NOT ${replacing})`;
  const appGb = appPhotoLimitGb();
  const appLimit = Math.floor(appGb * 1024 ** 3);
  const everyone = Prisma.sql`(SELECT COALESCE(SUM(a."bytes"), 0) FROM "PhotoFile" a WHERE a."photoUrl" IS NOT ${replacing})`;
  // Other accounts filling the app's storage must not pause the owner's uploads. Unknown counts as not the owner.
  const owner = await isOwner(userId).catch(() => false);
  const underCeiling = owner ? Prisma.empty : Prisma.sql`AND ${everyone} + ${bytes} <= ${appLimit}`;
  // Asked again when the reason for a refusal has gone by the time it is looked up (space was freed in between).
  for (let attempt = 1; attempt <= TAKE_ATTEMPTS; attempt++) {
    // Check and take in one statement: the database runs writes one at a time, so two uploads cannot both fit into the
    // same space, on one server instance or several.
    const taken = await prisma.$executeRaw`
      INSERT INTO "PhotoFile" ("photoUrl", "userId", "bytes", "pendingUntil")
      SELECT ${photoUrl}, ${userId}, ${bytes}, ${now + PENDING_UPLOAD_MS}
      WHERE EXISTS (SELECT 1 FROM "User" WHERE "id" = ${userId}) AND (
        (${known} + ${unknownCount} * ${LEGACY_MAX_PHOTO_BYTES} + ${bytes} <= ${ACCOUNT_PHOTO_LIMIT_BYTES}
          ${underCeiling})
        OR EXISTS (SELECT 1 FROM "PhotoFile" o WHERE o."photoUrl" = ${replacing} AND o."userId" = ${userId} AND o."bytes" >= ${bytes}))`;
    if (taken === 1) return;

    const [why] = await prisma.$queryRaw<{ users: bigint | number; known: bigint | number; unknown: bigint | number; everyone: bigint | number }[]>`
      SELECT (SELECT COUNT(*) FROM "User" WHERE "id" = ${userId}) AS "users", ${known} AS "known", ${unknownCount} AS "unknown", ${everyone} AS "everyone"`;
    // The account was deleted after the session check passed.
    if (!Number(why!.users)) throw new HttpError(401, "Not signed in");
    if (Number(why!.known) + bytes > ACCOUNT_PHOTO_LIMIT_BYTES) throw new HttpError(413, PHOTO_LIMIT_MESSAGE);
    if (Number(why!.known) + Number(why!.unknown) * LEGACY_MAX_PHOTO_BYTES + bytes > ACCOUNT_PHOTO_LIMIT_BYTES) {
      throw new HttpError(
        503,
        unreachable
          ? `The photo was not uploaded: photo storage could not be reached to check how much of your ${PHOTO_LIMIT_LABEL} limit is used. Try again in a few minutes.`
          : `The photo was not uploaded: your older photos are still being added up against the ${PHOTO_LIMIT_LABEL} limit. Try again in a moment.`,
        RETRY_S,
      );
    }
    if (!owner && Number(why!.everyone) + bytes > appLimit) {
      // No account or photo details in the log.
      console.error(`photo storage: an upload was refused because all accounts together are at the ceiling of ${appGb} GB. Free space or raise APP_PHOTO_LIMIT_GB.`);
      throw new HttpError(507, APP_PHOTO_FULL_MESSAGE);
    }
  }
  throw new HttpError(503, "The photo was not uploaded: photo storage is busy. Try again in a moment.", RETRY_S);
}
