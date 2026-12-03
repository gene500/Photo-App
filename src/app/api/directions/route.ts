import { enforcePaidLimit } from "@/server/shared-limit";
import { directionsRequestSchema } from "@/lib/validation";
import { ExternalServiceError, getDirections } from "@/server/external/mapbox";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { clientIp } from "@/server/rate-limit";

export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  const { coordinates } = directionsRequestSchema.parse(await readJson(req));
  await enforcePaidLimit("directions", userId);
  try {
    // The monthly limits (user and address) are charged inside, only when a paid call is really made (not on a cached route).
    const route = await getDirections(coordinates, undefined, { payer: { userId, address: clientIp(req.headers) } });
    return Response.json({ route }, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch (e) {
    if (e instanceof ExternalServiceError) throw new HttpError(502, e.message);
    throw e;
  }
});
