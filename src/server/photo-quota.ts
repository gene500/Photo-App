import { ACCOUNT_PHOTO_LIMIT_BYTES, LEGACY_MAX_PHOTO_BYTES, PHOTO_LIMIT_LABEL, PHOTO_LIMIT_MESSAGE } from "@/lib/photo-rules";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "./db";
import { HttpError } from "./http-error";
import { storedPhotoSize } from "./photos";

/**
 * The per-account photo storage limit. What an account uses is worked out from the database each time (no running total
 * that could drift): the recorded size of every photo its stops point at, plus uploads still being saved. So removing a
 * photo, stop, trip or account frees the space by itself.
 */

/** How long an upload counts before a stop points at it; far longer than a request can run. */
export const PENDING_UPLOAD_MS = 15 * 60_000;
/** Older photos (stored before sizes were recorded) measured per upload, at most, and how that work is bounded. */
export const MEASURE_BATCH = 200;
const MEASURE_PARALLEL = 10;
const MEASURE_DEADLINE_MS = 8_000;
const MEASURE_MAX_FAILURES = 10;

const RETRY_S = 30;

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
 * is that some older photos have no known size yet (each is then counted as the largest it could be, never as free).
 * A replacement no bigger than the photo it replaces is always allowed. The record is removed by deletePhotoFile.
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
  // Check and take in one statement: the database runs writes one at a time, so two uploads cannot both fit into the
  // same space, on one server instance or several.
  const taken = await prisma.$executeRaw`
    INSERT INTO "PhotoFile" ("photoUrl", "userId", "bytes", "pendingUntil")
    SELECT ${photoUrl}, ${userId}, ${bytes}, ${now + PENDING_UPLOAD_MS}
    WHERE EXISTS (SELECT 1 FROM "User" WHERE "id" = ${userId}) AND (
      ${known} + ${unknownCount} * ${LEGACY_MAX_PHOTO_BYTES} + ${bytes} <= ${ACCOUNT_PHOTO_LIMIT_BYTES}
      OR EXISTS (SELECT 1 FROM "PhotoFile" o WHERE o."photoUrl" = ${replacing} AND o."userId" = ${userId} AND o."bytes" >= ${bytes}))`;
  if (taken === 1) return;

  const [why] = await prisma.$queryRaw<{ users: bigint | number; known: bigint | number; unknown: bigint | number }[]>`
    SELECT (SELECT COUNT(*) FROM "User" WHERE "id" = ${userId}) AS "users", ${known} AS "known", ${unknownCount} AS "unknown"`;
  // The account was deleted after the session check passed.
  if (!Number(why!.users)) throw new HttpError(401, "Not signed in");
  if (Number(why!.unknown) === 0 || Number(why!.known) + bytes > ACCOUNT_PHOTO_LIMIT_BYTES) throw new HttpError(413, PHOTO_LIMIT_MESSAGE);
  throw new HttpError(
    503,
    unreachable
      ? `The photo was not uploaded: photo storage could not be reached to check how much of your ${PHOTO_LIMIT_LABEL} limit is used. Try again in a few minutes.`
      : `The photo was not uploaded: your older photos are still being added up against the ${PHOTO_LIMIT_LABEL} limit. Try again in a moment.`,
    RETRY_S,
  );
}
