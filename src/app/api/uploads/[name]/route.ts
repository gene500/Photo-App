import { handle, HttpError, requireUserId } from "@/server/http";
import { prisma } from "@/server/db";
import { enforceLimit, POLICIES } from "@/server/rate-limit";
import { enforceSharedLimit, giveBackSharedUnits, takeShared } from "@/server/shared-limit";
import { isValidPhotoName, PHOTO_URL_PREFIX, PhotoStorageError, readPhoto } from "@/server/photos";
import { findStopByPhotoUrl } from "@/server/stops";

/** The unit of the daily photo budget (see the `photo-read-bytes` policy). */
const PHOTO_READ_UNIT_BYTES = 100_000;

type Ctx = { params: Promise<{ name: string }> };

/**
 * HEAD does the same access checks as GET and answers with the validator headers, but never reads the file and charges no
 * bytes (nothing is sent, so there is nothing to bill).
 */
export const HEAD = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("photo-read", userId);
  await enforceSharedLimit("photo-read-shared", userId);
  const { name } = await params;
  if (!isValidPhotoName(name)) throw new HttpError(404, "Not found");
  if (!(await findStopByPhotoUrl(userId, `${PHOTO_URL_PREFIX}${name}`))) throw new HttpError(404, "Not found");
  return new Response(null, { headers: { "Cache-Control": "private, no-cache", ETag: `"${name}"` } });
});

export const GET = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("photo-read", userId);
  // Also counted in the database, so spreading requests over serverless instances does not multiply the cap (R3-I1).
  await enforceSharedLimit("photo-read-shared", userId);
  const { name } = await params;
  if (!isValidPhotoName(name)) throw new HttpError(404, "Not found");
  if (!(await findStopByPhotoUrl(userId, `${PHOTO_URL_PREFIX}${name}`))) {
    throw new HttpError(404, "Not found");
  }
  // The name never changes its content, so it is the validator. The access check above has already passed: a matching
  // If-None-Match answers 304 without reading the file or charging bytes.
  const etag = `"${name}"`;
  const headers = { "Cache-Control": "private, no-cache", ETag: etag };
  const sent = req.headers.get("If-None-Match");
  if (sent && (sent.trim() === "*" || sent.split(",").some((t) => t.trim().replace(/^W\//, "") === etag))) {
    return new Response(null, { status: 304, headers });
  }
  // Charge the file's size against the account's daily budget; one unit when it was never measured, so an owner cannot lock themselves out of older photos.
  const stored = await prisma.photoFile.findUnique({ where: { photoUrl: `${PHOTO_URL_PREFIX}${name}` }, select: { bytes: true } }).catch(() => null);
  const units = Math.max(1, Math.ceil((stored?.bytes ?? 0) / PHOTO_READ_UNIT_BYTES));
  // Reserved in one atomic statement BEFORE the file is read, so parallel requests cannot all pass a nearly spent budget (R6S-1).
  const taken = await takeShared([{ name: "photo-read-bytes", key: userId }], units);
  // The database could not count: busy, not a spent budget (the same answer as paid-service limits).
  if ("unavailable" in taken) throw new HttpError(503, "The service is busy right now. Try again in a moment.", taken.retryAfter);
  if (!taken.ok) throw new HttpError(429, POLICIES["photo-read-bytes"].message, taken.retryAfter);
  let photo;
  try {
    photo = await readPhoto(name);
  } catch (e) {
    if (!(e instanceof PhotoStorageError)) throw e;
    // A storage outage must not use up the owner's day: give the bytes back and ask to retry (R7B-1).
    await giveBackSharedUnits("photo-read-bytes", userId, units);
    throw new HttpError(503, "The photo storage is busy right now. Try again in a moment.", 5);
  }
  if (!photo) {
    await giveBackSharedUnits("photo-read-bytes", userId, units);
    throw new HttpError(404, "Not found");
  }
  return new Response(photo.body, { headers: { "Content-Type": photo.contentType, ...headers } });
});
