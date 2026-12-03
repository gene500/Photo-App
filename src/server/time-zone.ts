/**
 * Which time zone a point is in, from a small bundled grid (no network). Server code only: the grid must not reach the client bundle.
 * The grid is coarse near borders, so treat the answer as very likely, not certain.
 */
import tzLookup from "@photostructure/tz-lookup";
import { approxLocal, localClock, type LocalClock } from "@/lib/opening-hours";

/** The IANA zone name at a point, or null when there is no answer (coordinates off the globe or not numbers). */
export function timeZoneAt(lat: number, lng: number): string | null {
  try {
    return tzLookup(lat, lng) || null;
  } catch {
    return null;
  }
}

/** The local weekday and clock at a point; falls back to the longitude guess when the zone is unknown here. */
export function localClockAt(ms: number, lat: number, lng: number): LocalClock {
  const zone = timeZoneAt(lat, lng);
  return (zone ? localClock(ms, zone) : null) ?? approxLocal(ms, lng);
}
