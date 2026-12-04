import { enforcePaidLimit } from "@/server/shared-limit";
import { clampToSolarDay, daylightInterval, departureTime } from "@/lib/best-time";
import { orderWithoutOrigin, stopIndexWithoutOrigin, withOrigin } from "@/lib/optimize-origin";
import { optimizeScheduleAsync, scheduleMisses } from "@/lib/optimize-schedule";
import { roundMissMinutes } from "@/lib/light-windows";
import { walkMs } from "@/lib/walk-time";
import { optimizeRequestSchema } from "@/lib/validation";
import { collectPlaceNotices } from "@/server/external/place-notices";
import type { LngLat } from "@/lib/types";
import { ExternalServiceError, getDurationMatrix } from "@/server/external/mapbox";
import { optimizeBudgetMs, withOptimizeSlot } from "@/server/optimize-slots";
import { handle, HttpError, readJson, requireUserId } from "@/server/http";
import { forProviderUser, limitError, refusalFor } from "@/server/provider-limits";
import { clientIp } from "@/server/rate-limit";

/** Missed minutes below this are rounding noise when comparing two start times. */
const ADDED_EPS = 1e-6;

/**
 * Best visiting order for the submitted coordinates; the first one stays the start.
 * With per-stop light preferences it also picks the departure time (`departAt`) and
 * lists the stops whose light cannot be met (`misses`, by submitted index) and the ones visited in the dark (`dark`).
 */
export const POST = handle(async (req: Request) => {
  const userId = await requireUserId();
  // The body is read before the slot is taken, so a client that sends it slowly cannot hold a slot (and starve everyone else).
  const input = optimizeRequestSchema.parse(await readJson(req));
  // The concurrency slot comes before the limit: a busy 503 must neither call Mapbox nor use up the user's per-minute allowance.
  const { body, noticeArgs } = await withOptimizeSlot(async () => {
    stopIfGone(req.signal);
    await enforcePaidLimit("optimize", userId);
    const { coordinates, stops: prefs, plannedDate, departAt, focus, fixDeparture } = input;
    try {
      // The origin only ever helps: if the road network has no route from it to the chosen first stop, optimize without it.
      return (await compute(input.origin)) ?? (await compute(undefined))!;
    } catch (e) {
      if (e instanceof ExternalServiceError) throw new HttpError(502, e.message);
      throw e;
    }
    async function compute(origin: { lat: number; lng: number } | undefined) {
      // With the owner's position, it is index 0 of the same Matrix call (one more waypoint, one call, same cost in kind),
      // so the search chooses the first stop by origin -> first + the rest. It is never logged or cached (the drive times between the stops are).
      const searchCoords = origin ? withOrigin(coordinates, origin) : coordinates;
      // The monthly limits (user and address) are charged inside, only for a paid call really made: stops already asked about
      // (a re-plan after a Visited tick, the fallback without the origin) are answered from the drive times kept there.
      const durations = await getDurationMatrix(searchCoords, undefined, { liveStart: !!origin, payer: { userId, address: clientIp(req.headers) } });
      const date = plannedDate ?? new Date().toISOString().slice(0, 10);
      const shift = origin ? 1 : 0;
      const stops = searchCoords.map(([lng, lat], k) => {
        // The origin (search index 0) is only a place to drive from: no light rule, no time spent.
        if (origin && k === 0) return { lat, lng, lightPref: "any" as const, dwellMinutes: 0, walkMinutes: 0, priority: "normal" as const };
        const i = k - shift;
        return {
          lat,
          lng,
          // A stop with no sunrise or sunset that day has no light to chase, so it must not make the start time move.
          lightPref: daylightInterval(lat, lng, date) ? (prefs?.[i]?.lightPref ?? ("any" as const)) : ("any" as const),
          dwellMinutes: prefs?.[i]?.dwellMinutes ?? 30,
          walkMinutes: prefs?.[i]?.walkMinutes ?? 0,
          priority: prefs?.[i]?.priority ?? ("normal" as const),
        };
      });
      // Yields to other requests while it works, and stops at a time budget.
      const preferredMs = departAt ? new Date(departAt).getTime() - (origin ? nearestLegMs(durations) : 0) : undefined;
      const scheduleInput = {
          durations,
          stops,
          plannedDate: date,
          defaultDeparture: departureTime(stops[0]!, date),
          // The saved start is the time at the first stop, which is not known until the order is. With an origin the search departs
          // from the origin, so the saved start is taken back by the shortest drive from it: the dark/daylight check and the kept
          // start then still follow the time the trip is shown to begin.
          preferredDeparture: preferredMs !== undefined ? new Date(preferredMs) : undefined,
          focus,
          fixedDeparture: fixDeparture,
        };
      stopIfGone(req.signal);
      const result = await optimizeScheduleAsync(scheduleInput, { budgetMs: optimizeBudgetMs(), signal: req.signal }).catch((e: unknown) => {
        stopIfGone(req.signal);
        throw e;
      });
      // A kept start time stays as saved; a new one is floored to the minute, as the Start time field shows it (sunrise has seconds).
      // With an origin the search kept the preferred departure (saved start minus the nearest drive), which is not the saved start itself,
      // and the first leg it chose may differ from the nearest one: compare against the preferred departure and keep the saved start as is.
      const keptSaved = departAt !== undefined && result.departAt.getTime() === preferredMs;
      let departMs = keptSaved ? new Date(departAt!).getTime() : Math.floor(result.departAt.getTime() / 60_000) * 60_000;
      // The search departs from the origin; the trip's start time is the time at its first stop, one drive later.
      const order = origin ? orderWithoutOrigin(result.order) : result.order;
      // Drive seconds from the origin to the first stop; Infinity when the road network has no route (Mapbox null).
      const firstLeg = origin && result.order[1] !== undefined ? durations[0]![result.order[1]] : undefined;
      if (origin && firstLeg !== undefined && !Number.isFinite(firstLeg)) return null;
      if (origin && result.timed && firstLeg !== undefined && !keptSaved) {
        departMs = Math.floor((result.departAt.getTime() + firstLeg * 1000) / 60_000) * 60_000;
      }
      // Flooring to the minute can turn a met light window into a (sub-minute) miss. Compare the exact, unrounded misses: the whole-minute
      // start (floor, else the next minute) that adds no missed time to any stop; if both add some, the one that adds less.
      // What the client then shows as met or missed uses the same half-minute tolerance (isLightMiss), so the two agree.
      if (result.timed && !keptSaved) {
        const lead = origin && firstLeg !== undefined ? firstLeg * 1000 : 0;
        const baseMiss = new Map(result.misses.map((m) => [m.stopIndex, m.minutes]));
        // Missed minutes this start adds beyond what the searched (unrounded) start already missed, stop by stop.
        const added = (ms: number) =>
          scheduleMisses(scheduleInput, result.order, new Date(ms - lead)).reduce((sum, m) => sum + Math.max(0, m.minutes - (baseMiss.get(m.stopIndex) ?? 0)), 0);
        if (departMs % 60_000 === 0 && departMs !== result.departAt.getTime() + lead) {
          const floorAdds = added(departMs);
          if (floorAdds > ADDED_EPS) {
            const later = departMs + 60_000;
            const laterAdds = added(later);
            if (laterAdds <= ADDED_EPS || laterAdds < floorAdds) departMs = later;
          }
        }
      }
      const reindex = <T extends { stopIndex: number }>(rows: T[]) =>
        rows.flatMap((m) => {
          const k = origin ? stopIndexWithoutOrigin(m.stopIndex) : m.stopIndex;
          return k === null ? [] : [{ ...m, stopIndex: k }];
        });
      const first = stops[(origin ? (order[0] ?? 0) + 1 : (order[0] ?? 0))]!;
      // The trip refuses a start time that is not on its planned (solar) day, so the answer never leaves it (checked at the first stop of the new order).
      const answerDepartAt = result.timed ? clampToSolarDay(new Date(departMs), date, first.lng).toISOString() : null;
      // Estimated start of the search path: the new departure when it was chosen, else the saved start (which the client keeps;
      // with an origin that is the time at the first stop, so the drive from the origin comes before it).
      const savedMs = departAt ? new Date(departAt).getTime() : undefined;
      const noticeStartMs =
        result.timed || savedMs === undefined ? result.departAt.getTime() : savedMs - (origin && Number.isFinite(firstLeg) ? (firstLeg ?? 0) * 1000 : 0);
      // The misses are those of the start the client gets (whole minute, clamped), so the numbers match what the editor computes from it.
      const reportedMisses =
        result.timed && !keptSaved && answerDepartAt
          ? scheduleMisses(scheduleInput, result.order, new Date(new Date(answerDepartAt).getTime() - (origin && firstLeg !== undefined ? firstLeg * 1000 : 0)))
          : result.misses;
      const body = {
        order,
        complete: result.complete !== false,
        departAt: answerDepartAt,
        misses: reindex(reportedMisses)
          .map((m) => ({ stopIndex: m.stopIndex, minutes: roundMissMinutes(m.minutes), priority: m.priority }))
          .filter((m) => m.minutes > 0),
        dark: reindex(result.dark)
          .map((m) => ({ stopIndex: m.stopIndex, minutes: roundMissMinutes(m.minutes), priority: m.priority }))
          .filter((m) => m.minutes > 0),
        // Stops where the sun does not rise and set on that date: no daylight rule applies to them.
        polar: stops.flatMap((s, i) => (i < shift || daylightInterval(s.lat, s.lng, date) ? [] : [i - shift])),
      };
      return { body, noticeArgs: { searchOrder: result.order, coords: searchCoords, durations, stops, startMs: noticeStartMs, date, shift } };
    }
  });
  // Heads-ups from free public data (NPS alerts, OSM opening hours): fetched after the optimize slot is released, never blocks or fails the optimization.
  const a = noticeArgs;
  const { notices, noticeLimits } = await forProviderUser(userId, async () => {
    const found = await placeNoticesFor(a.searchOrder, a.coords, a.durations, a.stops, a.startMs, a.date, a.shift);
    return { notices: found, noticeLimits: reachedNoticeLimits() };
  });
  return Response.json({ ...body, ...(notices.length ? { notices } : {}), ...(noticeLimits.length ? { noticeLimits } : {}) });
});

/** Says which heads-ups a reached limit left out, so a quiet answer is not read as "nothing to report". */
function reachedNoticeLimits(): string[] {
  return ([["nps-app", "park alerts are"], ["overpass-app", "opening-hours notes are"]] as const).flatMap(([provider, paused]) => {
    const e = limitError(refusalFor(provider), paused);
    return e ? [e.message] : [];
  });
}

/** Nobody is waiting for an abandoned request: spend and compute nothing more for it, and free its slot. */
function stopIfGone(signal: AbortSignal) {
  if (signal.aborted) throw new HttpError(400, "The request was cancelled.");
}

/** Estimated arrival at each submitted stop in the chosen order (search order, so an origin is index 0), then the notices for them. */
async function placeNoticesFor(
  searchOrder: number[],
  coords: LngLat[],
  durations: number[][],
  stops: { dwellMinutes: number; walkMinutes?: number }[],
  startMs: number,
  date: string,
  shift: number,
) {
  try {
    const arrival = new Map<number, number>();
    let t = startMs;
    searchOrder.forEach((k, n) => {
      if (n > 0) t += (durations[searchOrder[n - 1]!]?.[k] ?? 0) * 1000;
      // Opening hours matter at the subject: one walk after the lot; the lot is left dwell + 2 walks after arriving at it.
      arrival.set(k, t + walkMs(stops[k]?.walkMinutes));
      t += (stops[k]?.dwellMinutes ?? 0) * 60_000 + 2 * walkMs(stops[k]?.walkMinutes);
    });
    const points = coords.slice(shift).map(([lng, lat], i) => ({ lat, lng, arrivalMs: arrival.get(i + shift) }));
    return await collectPlaceNotices(points, date);
  } catch {
    return [];
  }
}

/** Shortest drive (ms) from the origin (search index 0) to any stop; 0 when none is reachable. */
function nearestLegMs(durations: number[][]): number {
  const row = durations[0] ?? [];
  const legs = row.slice(1).filter((d) => Number.isFinite(d) && d > 0);
  return legs.length ? Math.min(...legs) * 1000 : 0;
}
