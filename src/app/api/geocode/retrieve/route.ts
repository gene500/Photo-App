import { z } from "zod";
import { sessionSchema } from "@/lib/validation";
import { ExternalServiceError, retrievePlace } from "@/server/external/mapbox";
import { handle, HttpError, requireUserId, refuseCrossSite } from "@/server/http";
import { clientIp } from "@/server/rate-limit";
import { enforcePaidLimit } from "@/server/shared-limit";

// The id goes into an upstream URL path, so only URL-safe characters are let through.
const idSchema = z.string().min(1, "id is required").max(300).regex(/^[A-Za-z0-9_\-=.:]+$/, "invalid id")
  .refine((id) => /[A-Za-z0-9]/.test(id), "invalid id"); // not just dots: ".." would be normalised out of the upstream path

export const GET = handle(async (req: Request) => {
  // A GET that spends the user's limits: another site must not be able to trigger it by sending the browser here.
  refuseCrossSite(req);
  const userId = await requireUserId();
  const params = new URL(req.url).searchParams;
  const id = idSchema.parse(params.get("id") ?? "");
  const session = sessionSchema.parse(params.get("session") ?? "");
  // Malformed requests are refused before they count against the paid limit.
  await enforcePaidLimit("geocode-retrieve", userId);
  try {
    // The monthly limits (user and address) are charged inside, only when a paid call is really made (not on a cached answer).
    return Response.json({ place: await retrievePlace(id, session, undefined, { payer: { userId, address: clientIp(req.headers) } }) });
  } catch (e) {
    if (e instanceof ExternalServiceError) throw new HttpError(502, e.message);
    throw e;
  }
});
