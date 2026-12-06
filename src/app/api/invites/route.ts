import { handle, requireUserId } from "@/server/http";
import { listMyInvitations } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

/** Invitations addressed to the signed-in account's email. */
export const GET = handle(async () => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  return Response.json({ invitations: await listMyInvitations(userId) });
});
