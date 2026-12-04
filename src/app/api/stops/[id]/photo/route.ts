import { MAX_PHOTO_BYTES } from "@/lib/photo-rules";
import { enforceLimit } from "@/server/rate-limit";
import { handle, HttpError, readBodyBytes, requireUserId } from "@/server/http";
import { reservePhotoSpace } from "@/server/photo-quota";
import { enforceSharedLimit } from "@/server/shared-limit";
import { deletePhotoFile, newPhotoUrl, savePhoto, validatePhoto } from "@/server/photos";
import { getOwnedStop, swapStopPhoto } from "@/server/stops";

type Ctx = { params: Promise<{ id: string }> };

/** Multipart framing around the file; anything bigger than file cap + this is refused before it is buffered. */
const FORM_OVERHEAD_BYTES = 64 * 1024;

export const POST = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  await enforceSharedLimit("photo-upload", userId); // counted in the database: it must hold across server instances
  const { id } = await params;
  const stop = await getOwnedStop(userId, id);
  if (!stop) throw new HttpError(404, "Stop not found");

  let form: FormData;
  // The size cap is checked on the raw bytes (Content-Length first, then while streaming), before any parsing.
  const raw = await readBodyBytes(req, MAX_PHOTO_BYTES + FORM_OVERHEAD_BYTES);
  try {
    form = await new Response(raw as BodyInit, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    throw new HttpError(400, "Expected a multipart form upload");
  }
  const file = form.get("photo");
  if (!(file instanceof File)) throw new HttpError(400, "No photo provided");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = validatePhoto(file, bytes);
  if (!check.ok) throw new HttpError(400, check.error);

  const photoUrl = newPhotoUrl(check.type);
  // Counted against the account's storage limit (or refused) before anything is stored.
  await reservePhotoSpace(userId, photoUrl, check.bytes.length, stop.photoUrl);
  try {
    await savePhoto(check.bytes, check.type, photoUrl);
  } catch (e) {
    // Give the space back and clear away anything half stored (queued for a retry if the storage is down).
    await deletePhotoFile(photoUrl).catch(() => undefined);
    throw e;
  }
  let swap: Awaited<ReturnType<typeof swapStopPhoto>>;
  try {
    swap = await swapStopPhoto(userId, id, stop.photoUrl, photoUrl);
  } catch (e) {
    // The reply may have been lost after the database committed (timeout): if the stop already points at the new file, keep it.
    const now = await getOwnedStop(userId, id).catch(() => "unknown" as const);
    if (now === "unknown") throw e; // cannot tell: keeping a possible orphan is safer than deleting a file the stop may use
    if (now?.photoUrl === photoUrl) {
      await deletePhotoFile(stop.photoUrl);
      return Response.json({ stop: now });
    }
    // Not committed: remove the new file (best effort) so no orphan remains.
    await deletePhotoFile(photoUrl).catch(() => undefined);
    throw e;
  }
  if (swap.status === "gone") {
    // The stop was deleted while we were saving: don't leave the new file orphaned.
    await deletePhotoFile(photoUrl);
    throw new HttpError(404, "Stop not found");
  }
  if (swap.status === "conflict") {
    // A concurrent upload/removal won the swap: discard our file and report the current stop.
    await deletePhotoFile(photoUrl);
    return Response.json({ stop: swap.stop });
  }
  await deletePhotoFile(stop.photoUrl);
  if (!swap.stop) throw new HttpError(404, "Stop not found"); // deleted right after our swap
  return Response.json({ stop: swap.stop });
});

export const DELETE = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  const stop = await getOwnedStop(userId, id);
  if (!stop) throw new HttpError(404, "Stop not found");
  const swap = await swapStopPhoto(userId, id, stop.photoUrl, null);
  if (swap.status === "gone") throw new HttpError(404, "Stop not found");
  // Only delete the old file if our swap won; otherwise someone else already owns its cleanup.
  if (swap.status === "swapped") await deletePhotoFile(stop.photoUrl);
  if (!swap.stop) throw new HttpError(404, "Stop not found");
  return Response.json({ stop: swap.stop });
});
