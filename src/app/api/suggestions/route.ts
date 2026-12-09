import { after } from "next/server";
import { enforceLimit } from "@/server/rate-limit";
import { enforceSharedLimit } from "@/server/shared-limit";
import { suggestionsRequestSchema } from "@/lib/validation";
import { DEADLINE_SUGGESTIONS_MS, handle, HttpError, readJson, requireUserId, withDeadline } from "@/server/http";
import { CorridorError } from "@/server/suggestions/corridor";
import { forProviderUser, limitError } from "@/server/provider-limits";
import { OverpassError, OverpassLimitError } from "@/server/suggestions/overpass";
import { findSuggestions, findSuggestionsAround } from "@/server/suggestions/service";

export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  // Malformed requests are refused before they count against the limits.
  const { coordinates, around, radiusKm, enrich } = suggestionsRequestSchema.parse(await readJson(req, 192 * 1024));
  enforceLimit("suggestions", userId);
  await enforceSharedLimit("suggestions-shared", userId);
  const defer = (work: Promise<unknown>) => after(() => work);
  // true when only a stand-in was ready in time (the full answer is still coming), so a caller must not treat it as final.
  let degraded = false;
  const onResult = (info: { degraded: boolean }) => { degraded = info.degraded; };
  try {
    // One deadline over the whole search so sequential upstream timeouts finish inside DEADLINE_SUGGESTIONS_MS (25 s), well before the client's 60 s timeout.
    // Giving up also cancels the upstream calls, which would otherwise keep running with nobody to answer.
    const gaveUp = new AbortController();
    const deps = { enrich, defer, onResult, signal: gaveUp.signal };
    const tooSlow = (): never => { gaveUp.abort(); throw new OverpassError("Suggestions took too long"); };
    if (coordinates) return Response.json({ suggestions: await withDeadline(forProviderUser(userId, () => findSuggestions(coordinates, deps)), DEADLINE_SUGGESTIONS_MS, tooSlow), degraded });
    // Without a radius the service default applies (and keeps the call shape of a plain "around" search).
    const search = forProviderUser(userId, () => (radiusKm === undefined ? findSuggestionsAround(around!, deps) : findSuggestionsAround(around!, deps, radiusKm)));
    return Response.json({ suggestions: await withDeadline(search, DEADLINE_SUGGESTIONS_MS, tooSlow), degraded });
  } catch (e) {
    // The route itself can't be searched along: retrying never helps.
    if (e instanceof CorridorError) throw new HttpError(400, "Route is too complex to search along. Try a shorter or simpler route.");
    // A reached limit is said in plain words: retrying before it resets cannot help.
    const limit = e instanceof OverpassLimitError ? limitError(e.refusal, "new suggestions are") : null;
    if (limit) throw limit;
    if (e instanceof OverpassError) throw new HttpError(502, "Couldn't load suggestions. Please retry.");
    throw e;
  }
});
