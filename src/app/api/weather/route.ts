import { weatherQuerySchema } from "@/lib/validation";
import { handle, requireUserId, refuseCrossSite } from "@/server/http";
import { enforceLimit } from "@/server/rate-limit";
import { getForecast } from "@/server/external/weather";

export const GET = handle(async (req: Request) => {
  // A GET that spends the user's limits: another site must not be able to trigger it by sending the browser here.
  refuseCrossSite(req);
  enforceLimit("weather", await requireUserId());
  const params = new URL(req.url).searchParams;
  const q = weatherQuerySchema.parse({
    lat: params.get("lat") ?? undefined,
    lng: params.get("lng") ?? undefined,
    date: params.get("date") ?? undefined,
  });
  // Weather is decorative: failures are a 200 "unavailable". Browser cache: 30 min for a forecast (a day for typical weather), 5 min for a settled "out of range", 1 min for a failure.
  const forecast = await getForecast(q.lat, q.lng, q.date);
  return Response.json({ forecast }, { headers: { "Cache-Control": `private, max-age=${forecast.available ? (forecast.typical ? 86400 : 1800) : forecast.reason === "out_of_range" ? 300 : 60}` } });
});
