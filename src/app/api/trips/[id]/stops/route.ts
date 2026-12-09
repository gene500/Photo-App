import { enforceLimit } from "@/server/rate-limit";
import { enforceSharedLimit, releaseShared } from "@/server/shared-limit";
import { tripRole } from "@/server/trip-access";
import { newStopSchema } from "@/lib/validation";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { addStop, TooManyStopsError } from "@/server/stops";

type Ctx = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  const input = newStopSchema.parse(await readJson(req));
  // A new stop has no parking lookup yet, so it costs every open copy of the trip the same lookups as a move: one shared count (R5S-3). Strangers get no key.
  // The slot is taken up front (parallel adds stay atomic) and given back when the add is refused (the 25-stop cap).
  const key = (await tripRole(userId, id)) ? `${userId}:${id}` : null;
  if (key) await enforceSharedLimit("stop-move", key);
  let stop;
  try {
    stop = await addStop(userId, id, input);
  } catch (e) {
    if (key) await releaseShared("stop-move", key);
    if (e instanceof TooManyStopsError) throw new HttpError(400, e.message);
    throw e;
  }
  if (!stop) {
    if (key) await releaseShared("stop-move", key);
    throw new HttpError(404, "Trip not found");
  }
  return Response.json({ stop }, { status: 201 });
});
