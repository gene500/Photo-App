import { pointQuerySchema } from "@/lib/validation";
import { DEADLINE_FAST_MS, handle, requireUserId, withDeadline, refuseCrossSite } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { getHike } from "@/server/hike/service";
import { forProviderUser, limitError, refusalFor, TRAIL_LOOKUPS_PAUSED } from "@/server/provider-limits";

export const GET = handle(async (req: Request) => {
  // A GET that spends the user's limits: another site must not be able to trigger it by sending the browser here.
  refuseCrossSite(req);
  const userId = await requireUserId();
  const params = new URL(req.url).searchParams;
  // Malformed requests are refused before they count against the limit.
  const q = pointQuerySchema.parse({ lat: params.get("lat") ?? undefined, lng: params.get("lng") ?? undefined });
  enforceLimit("hike", userId);
  // Decorative: a failed lookup is just "no hike". Browser cache: an hour for a hike, a minute for none (it may be a
  // failed lookup, which the client retries after a minute).
  // A reached limit is the exception: it is answered with the reason, so the user can be told.
  const find = async () => {
    const found = await getHike(q.lat, q.lng);
    const limit = found ? null : limitError(refusalFor("overpass-app"), TRAIL_LOOKUPS_PAUSED);
    if (limit) throw limit;
    return found;
  };
  const hike = await withDeadline(forProviderUser(userId, find), DEADLINE_FAST_MS, () => null);
  return Response.json({ hike }, { headers: { "Cache-Control": `private, max-age=${hike ? 3600 : 60}` } });
});
