import { handle, HttpError, requireUserId } from "@/server/http";
import { removeMember } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string; userId: string }> };

/** Owner only: removes an editor from the trip. */
export const DELETE = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  const { id, userId: memberId } = await params;
  if (!(await removeMember(userId, id, memberId))) throw new HttpError(404, "Member not found");
  return new Response(null, { status: 204 });
});
