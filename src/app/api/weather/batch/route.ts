import { weatherBatchSchema } from "@/lib/validation";
import { getForecasts } from "@/server/external/weather";
import { handle, readJson, requireUserId } from "@/server/http";
import { forProviderUser } from "@/server/provider-limits";
import { enforceLimit } from "@/server/rate-limit";

/** Weather for up to 10 places on one date (suggestion cards); one upstream request serves the whole batch. */
export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  // Malformed requests are refused before they count against the limit.
  const { date, points } = weatherBatchSchema.parse(await readJson(req, 4 * 1024));
  enforceLimit("weather-batch", userId);
  return Response.json({ forecasts: await forProviderUser(userId, () => getForecasts(points, date)) });
});
