import { z } from "zod";
import { MIN_SEARCH_CHARS } from "@/lib/limits";
import { sessionSchema } from "@/lib/validation";
import { ExternalServiceError, searchPlaces } from "@/server/external/mapbox";
import { DEADLINE_FAST_MS, handle, HttpError, requireUserId, withDeadline, refuseCrossSite } from "@/server/http";
import { clientIp } from "@/server/rate-limit";
import { enforcePaidLimit } from "@/server/shared-limit";

const querySchema = z.string().trim().min(MIN_SEARCH_CHARS, `Type at least ${MIN_SEARCH_CHARS} characters`).max(200, "Search text must be at most 200 characters");
const proximitySchema = z
  .string()
  .regex(/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/, "proximity must be lng,lat")
  .transform((s) => {
    const [lng, lat] = s.split(",").map(Number);
    return { lng, lat };
  })
  .pipe(z.object({ lng: z.number().min(-180).max(180), lat: z.number().min(-90).max(90) }));

export const GET = handle(async (req: Request) => {
  // A GET that spends the user's limits: another site must not be able to trigger it by sending the browser here.
  refuseCrossSite(req);
  const userId = await requireUserId();
  const params = new URL(req.url).searchParams;
  const q = querySchema.parse(params.get("q") ?? "");
  const sessionToken = sessionSchema.parse(params.get("session") ?? "");
  const rawProximity = params.get("proximity");
  const proximity = rawProximity === null ? undefined : proximitySchema.parse(rawProximity);
  // Malformed requests are refused before they count against the paid limit.
  await enforcePaidLimit("geocode", userId);
  try {
    // The monthly limits (user and address) are charged inside, for each paid call really made (the fallback geocoder is a second one).
    const payer = { userId, address: clientIp(req.headers) };
    const suggestions = await withDeadline(searchPlaces(q, { proximity, sessionToken, payer }), DEADLINE_FAST_MS, () => {
      throw new ExternalServiceError("Couldn't reach the place search service");
    });
    return Response.json({ suggestions });
  } catch (e) {
    if (e instanceof ExternalServiceError) throw new HttpError(502, e.message);
    throw e;
  }
});
