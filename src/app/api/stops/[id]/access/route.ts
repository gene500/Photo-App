import { after } from "next/server";
import { handle, HttpError, requireUserId } from "@/server/http";
import { clientIp, enforceLimit } from "@/server/rate-limit";
import { resolveStopAccess } from "@/server/stop-access";

type Ctx = { params: Promise<{ id: string }> };

/** Finds and saves the parking lot a stop's hike starts from; returns the updated stop. Owner or editor. */
export const POST = handle(async (req: Request, { params }: Ctx) => {
  const userId = await requireUserId();
  enforceLimit("access", userId);
  const { id } = await params;
  // A lookup that outlasts the response still saves its result: `after` keeps the function running until it has.
  // A walking-path call it needs is charged to this account and the address asking, even if it finishes after the answer.
  const stop = await resolveStopAccess({ userId, address: clientIp(req.headers) }, id, undefined, (work) => after(() => work));
  if (!stop) throw new HttpError(404, "Stop not found");
  return Response.json({ stop });
});
