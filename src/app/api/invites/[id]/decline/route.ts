import { handle, HttpError, requireUserId } from "@/server/http";
import { declineInvite } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Declines an invitation addressed to the account's email. */
export const POST = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-accept", userId);
  const { id } = await params;
  if (!(await declineInvite(userId, id))) throw new HttpError(404, "Invitation not found");
  return new Response(null, { status: 204 });
});
