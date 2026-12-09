import type { Stop } from "@/lib/types";
import { cleanLine } from "@/lib/text";
import type { LngLat } from "@/lib/types";
import { serializeAccessTrail } from "@/lib/access-trail";
import type { PaidBy } from "@/server/budget";
import { getWalkingTrail } from "@/server/external/mapbox";
import { prisma } from "./db";
import { capTrail, lookupRoadEnd } from "./hike/road-end-lookup";
import { lookupHikeStatus } from "./hike/service";
import { logUnexpected, withDeadline } from "./http";
import { forProviderUser, limitError, refusalFor, TRAIL_LOOKUPS_PAUSED } from "./provider-limits";
import { toStopDto } from "./mappers";
import { accessibleTrip } from "./trip-access";
import { HttpError } from "./http-error";

const MAX_NAME = 120;
/** Overall limit for the lookup: shorter than the browser's 20 s request timeout, so the answer ("not finished, retry later") still arrives. */
export const ACCESS_DEADLINE_MS = 17_000;
/** Overall limit for one lookup: past it its slot is freed even if a step never settles, so a retry starts a new one. */
export const ACCESS_MAX_MS = 40_000;
const cleanName = (n: string | null): string | null => cleanLine(n, MAX_NAME);

type AccessData = {
  accessKind: string | null; accessLat: number | null; accessLng: number | null; accessName: string | null;
  accessWalkMeters: number | null; accessTrail: string | null; accessResolvedAt: Date;
};
const NO_ACCESS = { accessKind: null, accessLat: null, accessLng: null, accessName: null, accessWalkMeters: null, accessTrail: null };
const round10 = (m: number) => Math.round(m / 10) * 10;

/** Concurrent resolutions of the same stop (double tap, two tabs) share one lookup, so one spend and one walking call. True once an answer is saved. */
const inFlight = new Map<string, Promise<boolean>>();

/** A refusal the client should hear about and back off from (429 over a limit or share, 503 store down). */
const isRefusal = (e: unknown): boolean => e instanceof HttpError && (e.status === 429 || e.status === 503);

/** A lookup that came back empty-handed: throws when a reached limit is why, else nothing is saved and it is retried. */
function unanswered(): null {
  const limit = limitError(refusalFor("overpass-app"), TRAIL_LOOKUPS_PAUSED);
  if (limit) throw limit;
  return null;
}

/** What to save, or null when the lookup failed (or has no answer yet) and nothing should be written. Throws only for a 429 or 503 refusal. */
async function compute(payer: PaidBy, row: { lat: number; lng: number }): Promise<AccessData | null> {
  try {
    const { hike, failed } = await lookupHikeStatus(row.lat, row.lng);
    if (failed) return unanswered();
    const lot = hike?.access ?? null;
    if (lot && hike) {
      return { ...NO_ACCESS, accessLat: lot.lat, accessLng: lot.lng, accessName: cleanName(lot.name), accessWalkMeters: Math.round(hike.distanceMeters), accessResolvedAt: new Date() };
    }
    const road = await lookupRoadEnd(row.lat, row.lng);
    if (road.failed || !road.result) return unanswered();
    const r = road.result;
    if (r.kind !== "road-end") return { ...NO_ACCESS, accessResolvedAt: new Date() };
    // With no OpenStreetMap trail the point is only the nearest road, not a place where a road is known to end at a walk.
    const name = r.trail === null ? "Nearest road" : "Road end";
    let trail = r.trail;
    // Without a trail this is the straight-line distance, which the park text calls "at least".
    let walk: number | null = r.walkMeters;
    if (trail === null) {
      // The monthly limits are charged inside, only when a paid call is really made (not on a cached answer or a recent failure).
      const found = await getWalkingTrail(r.point, [row.lng, row.lat], undefined, { payer });
      if (found && "noRoute" in found) {
        walk = null; // no walk short enough exists as far as the service knows: a straight line must not stand in for it
      } else if (found) {
        trail = capTrail(found.geometry, row);
        walk = found.distanceMeters;
      }
    }
    const accessTrail = serializeAccessTrail(trail as LngLat[] | null);
    return { accessKind: "road-end", accessLat: r.point[1], accessLng: r.point[0], accessName: name, accessWalkMeters: walk === null ? null : round10(walk), accessTrail, accessResolvedAt: new Date() };
  } catch (e) {
    if (isRefusal(e)) throw e;
    if (!(e instanceof HttpError)) logUnexpected(e); // a database error's message can embed query text; this logs only its first line
    return null;
  }
}

/** Looks the stop up and saves what was found; false when there is nothing to save. The write only lands if the stop has not moved (or been finished) since it was read. */
async function lookupAndSave(payer: PaidBy, stopId: string, row: { lat: number; lng: number; updatedAt: Date }): Promise<boolean> {
  const { userId } = payer;
  const data = await forProviderUser(userId, () => compute(payer, row));
  if (!data) return false;
  try {
    await prisma.stop.updateMany({ where: { id: stopId, trip: accessibleTrip(userId), lat: row.lat, lng: row.lng, accessResolvedAt: null, updatedAt: row.updatedAt },
      // A looked-up parking lot is derived data, not an edit: keep updatedAt so another editor's copy does not look out of date (and a stop edited meanwhile is simply looked up again).
      data: { ...data, updatedAt: row.updatedAt },
    });
  } catch (e) {
    logUnexpected(e); // nobody may be waiting any more, so this is the only record; the stop stays unfinished and is retried
    return false;
  }
  return true;
}

/**
 * Looks up where the car goes for the stop (a parking lot always wins; with none, the road point and trail for an off-road stop) and saves it on the stop (null when it is not the user's).
 * A finished lookup, with or without an access point, sets `accessResolvedAt`; a failed one (service down) writes nothing so it is
 * retried. A lookup still running at the deadline answers "not finished" but saves its own result when it ends, so a paid answer
 * is not thrown away; `defer` is handed that running work so the server can stay up for it after responding.
 * A 429 or 503 refusal is thrown (HttpError, with its Retry-After) so the caller can back off; nothing is saved then.
 * `payer` is the signed-in owner and the address of the request that started the lookup (a request joining it is charged nothing).
 */
export async function resolveStopAccess(payer: PaidBy, stopId: string, deadlineMs = ACCESS_DEADLINE_MS, defer?: (work: Promise<unknown>) => void): Promise<Stop | null> {
  const { userId } = payer;
  const row = await prisma.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) }, include: { trip: { select: { userId: true } } } });
  if (!row) return null;
  // Photo files are the owner's: an editor's answer carries no photo URL (as in getTrip).
  const isOwner = row.trip.userId === userId;
  const view = (r: typeof row): Stop => (isOwner ? toStopDto(r) : { ...toStopDto(r), photoUrl: null });
  // A finished lookup is final: moving the stop clears `accessResolvedAt` (stops.ts), and the editor only asks for unresolved stops,
  // so asking again would only spend the user's walking-directions share to learn the same answer.
  if (row.accessResolvedAt) return view(row);
  const key = `${userId}:${stopId}:${row.lat},${row.lng}`;
  let pending = inFlight.get(key);
  if (!pending) {
    // The lookup itself stays in the map until IT settles (not until a caller's deadline), so a retry after a caller gave up
    // joins the running lookup instead of starting a second one that would spend twice. The overall limit frees the slot of
    // one that never settles (which still saves if it ever does).
    const started = withDeadline(lookupAndSave(payer, stopId, row), ACCESS_MAX_MS, () => false);
    const clear = () => {
      if (inFlight.get(key) === started) inFlight.delete(key);
    };
    started.then(clear, clear);
    pending = started;
    inFlight.set(key, started);
  }
  defer?.(pending.then(() => undefined, () => undefined));
  if (!(await withDeadline(pending, deadlineMs, () => false))) return view(row);
  const fresh = await prisma.stop.findFirst({ where: { id: stopId, trip: accessibleTrip(userId) }, include: { trip: { select: { userId: true } } } });
  return fresh ? view(fresh) : null;
}
