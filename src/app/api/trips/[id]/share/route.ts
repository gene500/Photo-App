import { handle, HttpError, requireUserId } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { createShareToken, revokeShareToken, shareStatus } from "@/server/share";

type Ctx = { params: Promise<{ id: string }> };

/** Creates the trip's read-only share link, or returns the existing one. */
export const POST = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  const shareToken = await createShareToken(userId, id);
  if (!shareToken) throw new HttpError(404, "Trip not found");
  return Response.json({ shareToken });
});

/** Whether the link has used its daily map loads or map images, for the owner's share panel. */
export const GET = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("share-status", userId);
  const { id } = await params;
  const status = await shareStatus(userId, id);
  if (!status) throw new HttpError(404, "Trip not found");
  return Response.json(status);
});

/** Revokes the link; the old URL stops working immediately. */
export const DELETE = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-write", userId);
  const { id } = await params;
  if (!(await revokeShareToken(userId, id))) throw new HttpError(404, "Trip not found");
  return new Response(null, { status: 204 });
});
