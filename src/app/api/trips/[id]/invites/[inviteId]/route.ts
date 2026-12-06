import { handle, HttpError, requireUserId } from "@/server/http";
import { revokeInvite } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string; inviteId: string }> };

/** Owner only: withdraws an invitation. */
export const DELETE = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  const { id, inviteId } = await params;
  if (!(await revokeInvite(userId, id, inviteId))) throw new HttpError(404, "Invitation not found");
  return new Response(null, { status: 204 });
});
