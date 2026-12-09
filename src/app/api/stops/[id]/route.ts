import { enforceLimit } from "@/server/rate-limit";
import { enforceSharedLimit, releaseShared } from "@/server/shared-limit";
import { stopPatchSchema } from "@/lib/validation";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { deletePhotoFile } from "@/server/photos";
import { stopRole } from "@/server/trip-access";
import { deleteStop, getEditableStop, getOwnedStop, StopConflictError, swapStopPhoto, updateStopCascade } from "@/server/stops";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  const { photoUrl, shotChecklistBase, expectedUpdatedAt, base, ...patch } = stopPatchSchema.parse(await readJson(req));
  // A move clears the stop's parking lookup, which every open copy of the trip then redoes at its own cost: counted per account and trip.
  // Only a coordinate that differs from the stored one is a move (the same value sent again costs nothing); the slot is taken
  // up front (so parallel moves stay atomic) and given back when the save turns out to be refused as a conflict.
  let moveKey: string | null = null;
  if (patch.lat !== undefined || patch.lng !== undefined) {
    const where = await stopRole(userId, id);
    if (where && ((patch.lat !== undefined && patch.lat !== where.lat) || (patch.lng !== undefined && patch.lng !== where.lng))) {
      moveKey = `${userId}:${where.tripId}`;
      await enforceSharedLimit("stop-move", moveKey);
    }
  }
  // Removing the reference photo stays with the trip's owner (photos are the uploader's); an editor's request to clear it changes nothing.
  const before = photoUrl === null ? await getOwnedStop(userId, id) : null;
  let result;
  try {
    result = Object.keys(patch).length > 0
      ? await updateStopCascade(userId, id, patch, shotChecklistBase, expectedUpdatedAt ? new Date(expectedUpdatedAt) : undefined, { clearPhotoIfEditor: photoUrl === null }, base)
      : await getEditableStop(userId, id).then((stop) => (stop ? { stop, cascaded: [] } : null));
  } catch (e) {
    // Someone else changed this stop since the editor looked: nothing was saved; the answer carries the current stop.
    if (moveKey) await releaseShared("stop-move", moveKey);
    if (e instanceof StopConflictError) return Response.json({ error: e.message, stop: e.stop }, { status: 409 });
    throw e;
  }
  if (!result) {
    if (moveKey) await releaseShared("stop-move", moveKey);
    throw new HttpError(404, "Stop not found");
  }
  // An editor's change of place dropped the owner's photo from the row: remove its file too.
  if ("clearedPhotoUrl" in result && result.clearedPhotoUrl) await deletePhotoFile(result.clearedPhotoUrl);
  // Other stops whose visited flag changed with this one (the visited run rule), so the client can show them without guessing.
  const extra = result.cascaded.length > 0 ? { stops: result.cascaded } : {};
  if (photoUrl !== null || !before?.photoUrl) return Response.json({ stop: result.stop, ...extra });
  // Clearing the photo goes through the same compare-and-swap as the photo route, so the old file
  // is deleted exactly when our swap won and never leaked or double-deleted.
  const swap = await swapStopPhoto(userId, id, before.photoUrl, null);
  if (swap.status === "gone" || !swap.stop) throw new HttpError(404, "Stop not found");
  if (swap.status === "swapped") await deletePhotoFile(before.photoUrl);
  return Response.json({ stop: swap.stop, ...extra });
});

export const DELETE = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  const result = await deleteStop(userId, id);
  if (!result) throw new HttpError(404, "Stop not found");
  await deletePhotoFile(result.photoUrl);
  return new Response(null, { status: 204 });
});
