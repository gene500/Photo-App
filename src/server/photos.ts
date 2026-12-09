import { BlobNotFoundError, del, get, head, put } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkPhotoFile, isUnknownPhotoType, type PhotoType } from "@/lib/photo-rules";
import { prisma } from "./db";
import { sanitizePhoto } from "./photo-sanitize";

export const PHOTO_URL_PREFIX = "/api/uploads/";

const EXT: Record<PhotoType, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const TYPE_BY_EXT: Record<string, PhotoType> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// On Vercel there is no persistent disk, so photos live in a private Blob store
// (enabled by BLOB_READ_WRITE_TOKEN). Locally they stay in UPLOAD_DIR.
const blobEnabled = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const blobPath = (name: string) => `photos/${name}`;

function uploadDir(): string {
  return path.resolve(process.env.UPLOAD_DIR ?? "uploads");
}

export function sniffImageType(bytes: Uint8Array): PhotoType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && PNG_MAGIC.every((b, i) => bytes[i] === b)) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** `bytes` is the cleaned file to store: structure checked, size limits applied, EXIF/GPS and other metadata removed. */
type PhotoCheck = { ok: true; type: PhotoType; bytes: Uint8Array } | { ok: false; error: string };

export function validatePhoto(file: { type: string; size: number }, bytes: Uint8Array): PhotoCheck {
  // Some browsers report no type (or application/octet-stream) for a file with an unknown extension: the contents decide then. A declared image type is never trusted alone: it must match the bytes.
  const sniffed = sniffImageType(bytes);
  const declared = isUnknownPhotoType(file.type) && sniffed ? sniffed : file.type;
  const error = checkPhotoFile({ type: declared, size: bytes.length });
  if (error) return { ok: false, error };
  if (!sniffed || sniffed !== declared) {
    return { ok: false, error: "File contents don't match an allowed image type" };
  }
  const clean = sanitizePhoto(bytes, sniffed);
  if (!clean.ok) return clean;
  return { ok: true, type: sniffed, bytes: clean.bytes };
}

/** The address a new photo will be stored under, known before anything is stored so its space can be reserved. */
export const newPhotoUrl = (type: PhotoType): string => `${PHOTO_URL_PREFIX}${randomUUID()}.${EXT[type]}`;

export async function savePhoto(bytes: Uint8Array, type: PhotoType, photoUrl = newPhotoUrl(type)): Promise<string> {
  const name = photoUrl.slice(PHOTO_URL_PREFIX.length);
  if (blobEnabled()) {
    await put(blobPath(name), Buffer.from(bytes), { access: "private", contentType: type, addRandomSuffix: false });
    return photoUrl;
  }
  await mkdir(uploadDir(), { recursive: true });
  await writeFile(path.join(uploadDir(), name), bytes);
  return photoUrl;
}

export function isValidPhotoName(name: string): boolean {
  return NAME_RE.test(name);
}

/** The storage could not be read (an outage or an error), as opposed to the file not existing. */
export class PhotoStorageError extends Error {
  constructor(cause: unknown) {
    super("The photo storage could not be read", { cause });
    this.name = "PhotoStorageError";
  }
}

/**
 * A stored photo ready to send. From Blob the body is the download stream itself, so the file is never held in memory.
 * Null when there is no such file; throws PhotoStorageError when the storage fails (R7B-1).
 */
export async function readPhoto(
  name: string,
): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>; contentType: PhotoType } | null> {
  if (!isValidPhotoName(name)) return null;
  const contentType = TYPE_BY_EXT[name.slice(name.lastIndexOf(".") + 1)];
  if (blobEnabled()) {
    try {
      const result = await get(blobPath(name), { access: "private" });
      if (!result?.stream) return null;
      return { body: result.stream, contentType };
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw new PhotoStorageError(e);
    }
  }
  try {
    return { body: new Uint8Array(await readFile(path.join(uploadDir(), name))), contentType };
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return null;
    throw new PhotoStorageError(e);
  }
}

/**
 * The size in bytes of a stored photo, without reading it: 0 when there is no such file, null when the storage could
 * not say (an error, or `signal` ended first).
 */
export async function storedPhotoSize(photoUrl: string, signal?: AbortSignal): Promise<number | null> {
  if (!photoUrl.startsWith(PHOTO_URL_PREFIX)) return 0;
  const name = photoUrl.slice(PHOTO_URL_PREFIX.length);
  if (!isValidPhotoName(name)) return 0;
  if (signal?.aborted) return null;
  try {
    const found = blobEnabled() ? head(blobPath(name), { abortSignal: signal }) : stat(path.join(uploadDir(), name));
    // The Blob client keeps retrying an unreachable service, so the signal is also watched here.
    const late = new Promise<null>((resolve) => signal?.addEventListener("abort", () => resolve(null), { once: true }));
    const result = await Promise.race([found, late]);
    return result ? result.size : null;
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT" || (blobEnabled() && e instanceof BlobNotFoundError)) return 0;
    return null;
  }
}

/** Removes the stored file. True when it is gone (including already gone); false when removal failed. */
async function removeStoredPhoto(photoUrl: string | null | undefined): Promise<boolean> {
  if (!photoUrl?.startsWith(PHOTO_URL_PREFIX)) return true;
  const name = photoUrl.slice(PHOTO_URL_PREFIX.length);
  if (!isValidPhotoName(name)) return true;
  try {
    if (blobEnabled()) await del(blobPath(name));
    else await unlink(path.join(uploadDir(), name));
    return true;
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return true; // already gone
    console.error(`photo ${name} could not be removed`);
    return false;
  }
}

/**
 * Removes a stored photo and its size record. When removing the file fails, the photo is queued in the database so a
 * later retry can finish the job instead of leaving the file in storage for good (it no longer counts against the
 * account's limit). Resolves false when the file could not be removed right now. `recordGone`: the record is already
 * deleted (with the account), so there is nothing to look for.
 */
export async function deletePhotoFile(photoUrl: string | null | undefined, { recordGone = false } = {}): Promise<boolean> {
  if (photoUrl && !recordGone) {
    try {
      await prisma.photoFile.deleteMany({ where: { photoUrl } });
    } catch {
      console.error("photo size record could not be removed");
    }
  }
  const ok = await removeStoredPhoto(photoUrl);
  if (!ok && photoUrl) {
    try {
      await prisma.pendingPhotoDeletion.upsert({ where: { photoUrl }, create: { photoUrl }, update: {} });
    } catch {
      console.error("photo cleanup could not be queued");
    }
  }
  return ok;
}

/** Most unused photos removed per clean-up run. */
const UNUSED_BATCH = 100;

/**
 * Removes photos that have a size record but that no stop uses and no upload is still saving: left behind when a request
 * died between storing a file and using it, or between dropping it and removing it. Until then they take up the app's
 * storage ceiling. Resolves to how many were taken off the record (a file that would not delete is queued for retry).
 */
export async function removeUnusedPhotos(now = Date.now()): Promise<number> {
  const rows = await prisma.$queryRaw<{ photoUrl: string }[]>`
    SELECT f."photoUrl" AS "photoUrl" FROM "PhotoFile" f
    WHERE (f."pendingUntil" IS NULL OR f."pendingUntil" <= ${now})
      AND NOT EXISTS (SELECT 1 FROM "Stop" s WHERE s."photoUrl" = f."photoUrl")
    LIMIT ${UNUSED_BATCH}`;
  for (const { photoUrl } of rows) await deletePhotoFile(photoUrl);
  return rows.length;
}

export const MAX_CLEANUP_ATTEMPTS = 8;
const RETRY_BATCH = 25;

/** Retries queued photo removals (oldest first). Safe to run repeatedly: a photo that is already gone counts as done. */
export async function retryPendingDeletions(): Promise<{ removed: number; failed: number; gaveUp: number }> {
  const rows = await prisma.pendingPhotoDeletion.findMany({
    where: { attempts: { lt: MAX_CLEANUP_ATTEMPTS } },
    orderBy: { createdAt: "asc" },
    take: RETRY_BATCH,
  });
  let removed = 0;
  let failed = 0;
  let newlyGaveUp = 0;
  for (const row of rows) {
    if (await removeStoredPhoto(row.photoUrl)) {
      await prisma.pendingPhotoDeletion.deleteMany({ where: { photoUrl: row.photoUrl } });
      removed++;
    } else {
      await prisma.pendingPhotoDeletion.update({ where: { photoUrl: row.photoUrl }, data: { attempts: { increment: 1 } } });
      failed++;
      if (row.attempts + 1 >= MAX_CLEANUP_ATTEMPTS) newlyGaveUp++;
    }
  }
  const gaveUp = await prisma.pendingPhotoDeletion.count({ where: { attempts: { gte: MAX_CLEANUP_ATTEMPTS } } });
  // Logged once, on the run where a row reaches the cap; rows past the cap stay (for the owner to inspect) but are not retried or re-logged.
  if (newlyGaveUp > 0) console.error(`photo cleanup: ${newlyGaveUp} file(s) could not be removed after ${MAX_CLEANUP_ATTEMPTS} tries and will not be retried (${gaveUp} in total)`);
  return { removed, failed, gaveUp };
}
