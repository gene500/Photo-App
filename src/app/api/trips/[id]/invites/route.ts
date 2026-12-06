import { inviteCreateSchema } from "@/lib/validation";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { createInvite, listInvites } from "@/server/invites";
import { enforceLimit } from "@/server/rate-limit";

type Ctx = { params: Promise<{ id: string }> };

/** Owner only: creates an invitation by email or by link. The token is in this answer only; it is never stored or listed. */
export const POST = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  const { id } = await params;
  const input = inviteCreateSchema.parse(await readJson(req));
  const created = await createInvite(userId, id, input);
  if (!created) throw new HttpError(404, "Trip not found");
  return Response.json(created, { status: 201 });
});

/** Owner only: the trip's pending invitations. */
export const GET = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("invite-write", userId);
  const { id } = await params;
  const invites = await listInvites(userId, id);
  if (!invites) throw new HttpError(404, "Trip not found");
  return Response.json({ invites });
});
