import { handle, HttpError, requireUserId } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { getTripVersion } from "@/server/trips";

type Ctx = { params: Promise<{ id: string }> };

/** A short string that changes when the trip or its stops change: the shared-trip editor polls it to know when to reload. Owner or editor. */
export const GET = handle(async (_req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("trip-version", userId);
  const { id } = await params;
  const version = await getTripVersion(userId, id);
  if (!version) throw new HttpError(404, "Trip not found");
  return Response.json({ version });
});
