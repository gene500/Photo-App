export const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
/** The largest a stored photo could ever be (the upload cap was once 5 MB): what an older photo of unknown size counts as. */
export const LEGACY_MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** The most one account's stored photos may add up to. */
export const ACCOUNT_PHOTO_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const PHOTO_LIMIT_LABEL = `${ACCOUNT_PHOTO_LIMIT_BYTES / 1024 ** 3} GB`;
export const PHOTO_LIMIT_MESSAGE = `You have reached your ${PHOTO_LIMIT_LABEL} photo storage limit. Remove a photo to make room.`;
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoType = (typeof PHOTO_TYPES)[number];

/** Browsers report no type, or application/octet-stream, for a file whose extension they do not know: the server reads the bytes to decide. */
export const isUnknownPhotoType = (type: string) => type === "" || type === "application/octet-stream";

/** Shared by the upload input (client) and the upload route (server). */
export function checkPhotoFile(file: { type: string; size: number }): string | null {
  if (!(PHOTO_TYPES as readonly string[]).includes(file.type)) {
    return "Photo must be a JPEG, PNG, or WebP image";
  }
  if (file.size === 0) return "Photo file is empty";
  if (file.size > MAX_PHOTO_BYTES) return "Photo must be 4 MB or smaller";
  return null;
}
