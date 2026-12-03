import { pointQuerySchema } from "@/lib/validation";
import { ExternalServiceError, reverseGeocode } from "@/server/external/mapbox";
import { handle, HttpError, requireUserId, refuseCrossSite } from "@/server/http";
import { clientIp } from "@/server/rate-limit";
import { enforcePaidLimit } from "@/server/shared-limit";

export const GET = handle(async (req: Request) => {
  // A GET that spends the user's limits: another site must not be able to trigger it by sending the browser here.
  refuseCrossSite(req);
  const userId = await requireUserId();
  const params = new URL(req.url).searchParams;
  const point = pointQuerySchema.parse({ lat: params.get("lat") ?? undefined, lng: params.get("lng") ?? undefined });
  // Malformed requests are refused before they count against the paid limit.
  await enforcePaidLimit("reverse-geocode", userId);
  try {
    // The monthly limits (user and address) are charged inside, only when a paid call is really made (not on a cached answer).
    return Response.json({ place: await reverseGeocode(point, undefined, { payer: { userId, address: clientIp(req.headers) } }) });
  } catch (e) {
    if (e instanceof ExternalServiceError) throw new HttpError(502, e.message);
    throw e;
  }
});
