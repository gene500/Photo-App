import { handle, HttpError, requireUserId } from "@/server/http";
import { leaveTrip } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** An editor leaves the trip. */
export const POST = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  const { id } = await params;
  if (!(await leaveTrip(userId, id))) throw new HttpError(404, "Trip not found");
  return new Response(null, { status: 204 });
});
