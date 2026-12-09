import { handle, HttpError, requireUserId } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { tripRole } from "@/server/trip-access";
import { listActivity } from "@/server/trip-activity";

type Ctx = { params: Promise<{ id: string }> };

/** Who changed what on this trip (up to 110: the newest of each kind, see listActivity). Owner or editor; anyone else gets the same 404 as for a missing trip. */
export const GET = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-activity", userId);
  const { id } = await params;
  if (!(await tripRole(userId, id))) throw new HttpError(404, "Trip not found");
  return Response.json({ activity: await listActivity(id) });
});
