import type { LngLat, Place, RouteResult, SearchSuggestion } from "@/lib/types";
import { coordsLabel, haversineMeters } from "@/lib/geo";
import { MAX_STOP_NAME } from "@/lib/validation";
import { clampText, stripNameChars } from "@/lib/text";
import { LOT_MAX_WALK_M } from "../hike/limits";
import { assertPaidRoom, spendBudget, spendPaidCall, type PaidBy } from "../budget";
import type { BudgetProduct } from "../budget-config";
import { TtlCache } from "../suggestions/cache";
import { fakeDirections, fakeDurationMatrix, fakeGeocode, fakeLocate, fakeRetrieve, fakeReverseGeocode, fakeSearch, isFakeExternal } from "./fake";
import { JSON_CAPS, readJsonCapped } from "./read-json-capped";

const MAPBOX_BASE = "https://api.mapbox.com";
const TIMEOUT_MS = 10_000;

/** Messages are user-safe; routes pass them straight to the client. */
export class ExternalServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalServiceError";
  }
}

type DirectionsResponse = {
  code?: string;
  routes?: {
    geometry: { coordinates: LngLat[] };
    legs: { distance: number; duration: number }[];
    distance: number;
    duration: number;
  }[];
};

type Spend = { product: BudgetProduct; units: number };

/** `payer`: who a lookup is charged to (the user's monthly share, the asking address), call by call, and only when a paid call is really made (not on a cached answer). */
type Payer = { payer?: PaidBy };

function token(): string {
  const t = process.env.MAPBOX_TOKEN;
  if (!t) {
    // Config state is for the logs, not the client.
    console.error("Mapbox is not configured (MAPBOX_TOKEN is missing)");
    throw new ExternalServiceError("Service temporarily unavailable");
  }
  return t;
}

const GEOCODING: Spend = { product: "mapbox-geocoding", units: 1 };

/**
 * Before a cached answer is given: the caller's share is checked as a paid call would check it (nothing is taken), so an
 * account whose share is used up is refused on a hit exactly as on a miss and cannot probe the caches (R3-G1).
 */
async function checkShare(spend: Spend, payer?: PaidBy): Promise<void> {
  if (payer) await assertPaidRoom(spend.product, payer, spend.units);
}
const DIRECTIONS: Spend = { product: "mapbox-directions", units: 1 };

/** Reserves the monthly budget, and with a payer their limits too (HttpError 429 when used up, 503 when the store is down), right before the paid call. */
async function getJson<T>(url: string, fetchImpl: typeof fetch, unreachable: string, spend: Spend, payer?: PaidBy): Promise<{ ok: boolean; status: number; body: T | null }> {
  if (payer) await spendPaidCall(spend.product, payer, spend.units);
  else await spendBudget(spend.product, spend.units);
  let res: Response;
  try {
    // The URL carries the token: a redirect is refused, so a hijacked upstream cannot bounce it elsewhere.
    res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  } catch {
    throw new ExternalServiceError(unreachable);
  }
  const body = (await readJsonCapped(res, JSON_CAPS.small).catch(() => null)) as T | null;
  return { ok: res.ok, status: res.status, body };
}

/**
 * Identical lookups made at the same moment share one paid call: those who join are charged nothing, as for a cached answer.
 * A provider failure (ExternalServiceError) is theirs too. Anything else belongs to the one who started it (their used-up
 * limit, say), so each of the others then asks for themselves, again sharing one call.
 */
const inFlight = new Map<string, Promise<unknown>>();
async function shared<T>(key: string, run: () => Promise<T>, gate: () => Promise<void>): Promise<T> {
  for (let pending = inFlight.get(key); pending; pending = inFlight.get(key)) {
    // The caller's own share is checked before taking another account's answer, as for a cached answer (R5S-6).
    await gate();
    try {
      return (await pending) as T;
    } catch (e) {
      if (e instanceof ExternalServiceError) throw e;
    }
  }
  const started: Promise<T> = run().finally(() => {
    if (inFlight.get(key) === started) inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}

/** Routes between the same stops are asked for on every page open; Mapbox charges per request and takes a second. */
const DIRECTIONS_TTL_MS = 10 * 60_000;
const directionsCache = new TtlCache<RouteResult>(DIRECTIONS_TTL_MS, 200);
/** Error codes that will be the same every time for the same points (NoRoute is one too). */
const REFUSED_INPUT = new Set(["NoSegment", "InvalidInput"]);
/** Such a verdict (its message) is remembered, so that a trip with no driving route does not pay on every view. */
const NO_ROUTE_TTL_MS = 60 * 60_000;
const directionsFailures = new TtlCache<string>(NO_ROUTE_TTL_MS, 200, () => Date.now());

/** Search and click-to-name lookups repeat a lot (typing, re-clicking); each uncached one is a billed Mapbox call. */
const LOOKUP_TTL_MS = 10 * 60_000;
const geocodeCache = new TtlCache<Place[]>(LOOKUP_TTL_MS, 300);
const reverseCache = new TtlCache<Place>(LOOKUP_TTL_MS, 300);
const searchCache = new TtlCache<SearchSuggestion[]>(LOOKUP_TTL_MS, 300);
const retrieveCache = new TtlCache<Place>(LOOKUP_TTL_MS, 300);
const walkingCache = new TtlCache<WalkAnswer>(LOOKUP_TTL_MS, 100);
/**
 * Drive times are kept for a trip day: the stops left after a Visited tick are among those already asked about, and the time
 * between two points does not depend on which other points were asked with them. Per server instance only.
 */
const MATRIX_TTL_MS = 12 * 60 * 60_000;
/** `by`: the account whose paid call made it; it may reuse its own answers when its share is used up (nothing about others is learned from that). */
type CachedMatrix = { index: Map<string, number>; durations: number[][]; by?: string };
const matrixCache = new TtlCache<CachedMatrix>(MATRIX_TTL_MS, 100, () => Date.now());
/** A failed walking lookup (its message) is remembered briefly, so retries do not pay for the same failure each time. */
const WALK_FAILURE_TTL_MS = 3 * 60_000;
const walkingFailures = new TtlCache<string>(WALK_FAILURE_TTL_MS, 100, () => Date.now());

export function clearMapboxCaches(): void {
  inFlight.clear();
  directionsCache.clear();
  directionsFailures.clear();
  geocodeCache.clear();
  areaCache.clear();
  landmarkCache.clear();
  reverseCache.clear();
  searchCache.clear();
  retrieveCache.clear();
  matrixCache.clear();
  walkingCache.clear();
  walkingFailures.clear();
}

const isLngLat = (c: unknown): c is LngLat =>
  Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
const isNonNegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const BAD_ROUTING_RESPONSE = "Unexpected response from the routing service. Please try again.";

export async function getDirections(coords: LngLat[], fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<RouteResult> {
  if (isFakeExternal()) return fakeDirections(coords);
  const path = coords.map(([lng, lat]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(";");
  const cached = directionsCache.get(path);
  if (cached || directionsFailures.get(path) !== undefined) await checkShare(DIRECTIONS, opts.payer);
  if (cached) return cached;
  const failed = directionsFailures.get(path);
  if (failed !== undefined) throw new ExternalServiceError(failed);
  return shared(`directions:${path}`, () => fetchDirections(path, fetchImpl, opts.payer), () => checkShare(DIRECTIONS, opts.payer));
}

async function fetchDirections(path: string, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<RouteResult> {
  const url =
    `${MAPBOX_BASE}/directions/v5/mapbox/driving/${path}` +
    `?geometries=geojson&overview=full&access_token=${encodeURIComponent(token())}`;
  const { ok, status, body } = await getJson<DirectionsResponse>(url, fetchImpl, "Couldn't reach the routing service", { product: "mapbox-directions", units: 1 }, payer);
  const route = body?.routes?.[0];
  if (!ok || body?.code !== "Ok" || !route) {
    const message = body?.code === "NoRoute" ? "No driving route found between these points" : "Routing failed. Please try again.";
    // A rate limit or server error is never a verdict, whatever its body says.
    if (status !== 429 && status < 500 && (body?.code === "NoRoute" || REFUSED_INPUT.has(body?.code ?? ""))) directionsFailures.set(path, message);
    throw new ExternalServiceError(message);
  }
  if (!Array.isArray(route.geometry?.coordinates) || !Array.isArray(route.legs) || !isNonNegative(route.distance) || !isNonNegative(route.duration)
    || !route.legs.every((l) => l && isNonNegative(l.distance) && isNonNegative(l.duration))) throw new ExternalServiceError(BAD_ROUTING_RESPONSE);
  const result: RouteResult = {
    geometry: route.geometry.coordinates,
    legs: route.legs.map((l) => ({ distance: l.distance, duration: l.duration })),
    distance: route.distance,
    duration: route.duration,
  };
  directionsCache.set(path, result);
  return result;
}

/** Mapbox walking snaps each end to the nearest walkable way with no radius; a line starting or ending farther than this from the asked point is not the walk we wanted. */
export const WALK_SNAP_MAX_M = 150;
const snapped = (a: LngLat, b: LngLat) => haversineMeters({ lng: a[0], lat: a[1] }, { lng: b[0], lat: b[1] }) <= WALK_SNAP_MAX_M;

/**
 * The walking service's final word on a walk: a line of at most LOT_MAX_WALK_M; `{ noRoute: true }` when it finds no walk that
 * short (no route at all, or a longer one between the asked points); or null when it cannot tell (no walkable way near an end,
 * or it refuses the pair), which leaves a straight-line estimate as the best there is.
 */
type WalkAnswer = { geometry: LngLat[]; distanceMeters: number } | { noRoute: true } | null;

/**
 * Walking line from a road end to a stop (see `WalkAnswer`; an end snapped more than WALK_SNAP_MAX_M from the asked point is "cannot tell").
 * Every `WalkAnswer` is final and cached. A refused budget throws HttpError. A failed lookup that may pass (network, 429, 5xx, a bad key
 * or answer) throws ExternalServiceError, and again without a call for the next few minutes.
 */
export async function getWalkingTrail(from: LngLat, to: LngLat, fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<WalkAnswer> {
  if (isFakeExternal()) return null;
  const path = [from, to].map(([lng, lat]) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(";");
  const cached = walkingCache.get(path);
  if (cached !== undefined || walkingFailures.get(path) !== undefined) await checkShare(DIRECTIONS, opts.payer);
  if (cached !== undefined) return cached;
  const failed = walkingFailures.get(path);
  if (failed !== undefined) throw new ExternalServiceError(failed);
  const url =
    `${MAPBOX_BASE}/directions/v5/mapbox/walking/${path}` +
    `?geometries=geojson&overview=full&access_token=${encodeURIComponent(token())}`;
  return shared(`walking:${path}`, async () => {
    try {
      const answer = await fetchWalk(url, from, to, fetchImpl, opts.payer);
      walkingCache.set(path, answer);
      return answer;
    } catch (e) {
      // Only the provider's failures: a refused budget (HttpError) cost nothing and may lift at any moment.
      if (e instanceof ExternalServiceError) walkingFailures.set(path, e.message);
      throw e;
    }
  }, () => checkShare(DIRECTIONS, opts.payer));
}

async function fetchWalk(url: string, from: LngLat, to: LngLat, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<WalkAnswer> {
  const { ok, status, body } = await getJson<DirectionsResponse>(url, fetchImpl, "Couldn't reach the routing service", { product: "mapbox-directions", units: 1 }, payer);
  // A rate limit or server error is never a verdict, whatever its body says.
  if (status !== 429 && status < 500) {
    if (body?.code === "NoRoute") return { noRoute: true };
    if (REFUSED_INPUT.has(body?.code ?? "")) return null;
  }
  const route = body?.routes?.[0];
  if (!ok || body?.code !== "Ok" || !route) throw new ExternalServiceError("Routing failed. Please try again.");
  const coords = route.geometry?.coordinates;
  if (!Array.isArray(coords) || !coords.every(isLngLat) || !isNonNegative(route.distance)) throw new ExternalServiceError(BAD_ROUTING_RESPONSE);
  const offRoad = coords.length === 0 || !snapped(coords[0]!, from) || !snapped(coords[coords.length - 1]!, to);
  if (offRoad) return null;
  return route.distance > LOT_MAX_WALK_M ? { noRoute: true } : { geometry: coords, distanceMeters: route.distance };
}

type MatrixResponse = { code?: string; durations?: (number | null)[][] };

const MAX_MATRIX_COORDINATES = 25; // Mapbox Matrix API driving profile limit

/** The pairs asked for, from the newest kept answer that has every one of these points. */
function reusedMatrix(points: string[], asker?: string): { durations: number[][]; own: boolean } | undefined {
  const has = (m: CachedMatrix) => points.every((p) => m.index.has(p));
  // The asker's own answers first: reusing those reveals nothing about anyone else.
  const own = asker ? matrixCache.findNewest((m) => m.by === asker && has(m)) : undefined;
  const kept = own ?? matrixCache.findNewest(has);
  if (!kept) return undefined;
  const at = points.map((p) => kept.index.get(p)!);
  return { durations: at.map((i) => at.map((j) => kept.durations[i]![j]!)), own: own !== undefined };
}

function keepMatrix(points: string[], durations: number[][], by?: string): void {
  if (points.length > 1) matrixCache.set(points.join(";"), { index: new Map(points.map((p, i) => [p, i])), durations, by });
}

/**
 * Drive seconds between every pair of coords; unreachable pairs come back as Infinity. Points all asked about together
 * before are answered without a call. `liveStart`: coords[0] is a person's live position: such a request is always made
 * afresh, and nothing about that point is kept (the times between the other points are).
 */
export async function getDurationMatrix(coords: LngLat[], fetchImpl: typeof fetch = fetch, opts: Payer & { liveStart?: boolean } = {}): Promise<number[][]> {
  if (coords.length > MAX_MATRIX_COORDINATES) {
    throw new ExternalServiceError(`Route optimization supports at most ${MAX_MATRIX_COORDINATES} stops`);
  }
  if (isFakeExternal()) return fakeDurationMatrix(coords);
  const points = coords.map(([lng, lat]) => `${lng.toFixed(6)},${lat.toFixed(6)}`);
  const path = points.join(";");
  if (opts.liveStart) {
    const matrix = await fetchMatrix(path, coords.length, fetchImpl, opts.payer);
    keepMatrix(points.slice(1), matrix.slice(1).map((row) => row.slice(1)), opts.payer?.userId);
    return matrix;
  }
  const reused = reusedMatrix(points, opts.payer?.userId);
  if (reused && !reused.own) await checkShare({ product: "mapbox-matrix", units: coords.length * coords.length }, opts.payer);
  return reused?.durations ?? shared(`matrix:${path}`, async () => {
    const matrix = await fetchMatrix(path, coords.length, fetchImpl, opts.payer);
    keepMatrix(points, matrix, opts.payer?.userId);
    return matrix;
  }, () => checkShare({ product: "mapbox-matrix", units: coords.length * coords.length }, opts.payer));
}

async function fetchMatrix(path: string, size: number, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<number[][]> {
  const url =
    `${MAPBOX_BASE}/directions-matrix/v1/mapbox/driving/${path}` +
    `?annotations=duration&access_token=${encodeURIComponent(token())}`;
  const { ok, body } = await getJson<MatrixResponse>(url, fetchImpl, "Couldn't reach the routing service", { product: "mapbox-matrix", units: size * size }, payer);
  const rows = body?.durations;
  const square = Array.isArray(rows) && rows.length === size && rows.every((r) => Array.isArray(r) && r.length === size);
  if (!ok || body?.code !== "Ok" || !square) {
    throw new ExternalServiceError("Couldn't calculate drive times. Please try again.");
  }
  // null means unreachable; anything else must be a plain non-negative number.
  if (!rows.every((row) => row.every((v) => v === null || isNonNegative(v)))) throw new ExternalServiceError(BAD_ROUTING_RESPONSE);
  return rows.map((row) => row.map((v) => (typeof v === "number" ? v : Infinity)));
}

type GeocodeResponse = {
  features?: {
    geometry: { coordinates: [number, number] };
    properties: { name?: string; full_address?: string };
  }[];
};

const MAX_SUBTITLE_LENGTH = 120;
/** Drops control and bidi characters (the stop schema would otherwise refuse the name) and cuts without splitting a surrogate pair. */
const clampName = (name: string) => clampText(stripNameChars(name), MAX_STOP_NAME).trim();
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** The first usable name: Mapbox fields of the wrong type are skipped. */
const pickName = (p: { full_address?: unknown; name?: unknown } | undefined, fallback: string) =>
  [p?.full_address, p?.name].map((n) => (typeof n === "string" ? clampName(n) : "")).find((n) => n !== "") ?? clampName(fallback);

type GeocodeOptions = Payer & { proximity?: { lat: number; lng: number } };

export async function geocode(query: string, options: GeocodeOptions = {}, fetchImpl: typeof fetch = fetch): Promise<Place[]> {
  if (isFakeExternal()) return fakeGeocode(query);
  const proximity = options.proximity
    ? `&proximity=${options.proximity.lng.toFixed(6)},${options.proximity.lat.toFixed(6)}`
    : "";
  const cacheKey = `${query.toLowerCase()}|${proximity}`;
  const cached = geocodeCache.get(cacheKey);
  if (cached) {
    await checkShare(GEOCODING, options.payer);
    return cached;
  }
  return shared(`geocode:${cacheKey}`, () => fetchPlaces(query, proximity, cacheKey, options.payer, fetchImpl), () => checkShare(GEOCODING, options.payer));
}

async function fetchPlaces(query: string, proximity: string, cacheKey: string, payer: PaidBy | undefined, fetchImpl: typeof fetch): Promise<Place[]> {
  const url =
    `${MAPBOX_BASE}/search/geocode/v6/forward?q=${encodeURIComponent(query)}` +
    `&autocomplete=true&limit=5${proximity}&access_token=${encodeURIComponent(token())}`;
  const { ok, body } = await getJson<GeocodeResponse>(url, fetchImpl, "Couldn't reach the place search service", GEOCODING, payer);
  if (!ok || !body?.features) throw new ExternalServiceError("Place search failed. Please try again.");
  const places = body.features
    .filter((f) => f && isLngLat(f.geometry?.coordinates))
    .map((f) => ({
      name: pickName(f.properties, query),
      lng: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
    }));
  geocodeCache.set(cacheKey, places);
  return places;
}

/** A place or region the map can frame: its centre and, for areas, the box around it ([west, south, east, north]). */
type Area = { lat: number; lng: number; bbox?: [number, number, number, number] };
type AreaResponse = { features?: { geometry?: { coordinates?: unknown }; bbox?: unknown; properties?: { bbox?: unknown } }[] };
const areaCache = new TtlCache<Area | null>(LOOKUP_TTL_MS, 300);
const isBbox = (b: unknown): b is [number, number, number, number] =>
  Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === "number" && Number.isFinite(n)) && b[0] >= -180 && b[2] <= 180 && b[1] >= -90 && b[3] <= 90 && b[0] < b[2] && b[1] < b[3];

/**
 * Where a trip name points: a city or locality first ("LA" is Los Angeles, not Louisiana), then a district, region or
 * country ("Yosemite", "Utah"). null when nothing matches, so the caller leaves the map alone.
 */
export async function locateArea(query: string, fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<Area | null> {
  const q = query.trim();
  if (isFakeExternal()) {
    const p = fakeLocate(q);
    return p ? { lat: p.lat, lng: p.lng } : null;
  }
  const key = q.toLowerCase();
  const cached = areaCache.get(key);
  if (cached !== undefined) {
    await checkShare(GEOCODING, opts.payer);
    return cached;
  }
  return shared(`area:${key}`, () => fetchArea(q, key, fetchImpl, opts.payer), () => checkShare(GEOCODING, opts.payer));
}

async function fetchArea(q: string, key: string, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<Area | null> {
  for (const types of ["place,locality,neighborhood", "district,region,country"]) {
    const url = `${MAPBOX_BASE}/search/geocode/v6/forward?q=${encodeURIComponent(q)}&types=${types}&limit=1&autocomplete=true&language=en&access_token=${encodeURIComponent(token())}`;
    const { ok, body } = await getJson<AreaResponse>(url, fetchImpl, "Couldn't reach the place search service", GEOCODING, payer);
    if (!ok || !body?.features) throw new ExternalServiceError("Place search failed. Please try again.");
    const f = body.features[0];
    if (f && isLngLat(f.geometry?.coordinates)) {
      const bbox = [f.bbox, f.properties?.bbox].find(isBbox);
      const area: Area = { lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ...(bbox ? { bbox } : {}) };
      areaCache.set(key, area);
      return area;
    }
  }
  areaCache.set(key, null);
  return null;
}

const LANDMARK_CATEGORY =
  /\b(park|landmark|monument|viewpoint|lookout|natural|nature|forest|beach|lake|mountain|canyon|trail|garden|scenic|attraction|tourist|memorial|historic|preserve|wilderness|seashore|lakeshore|reserve|recreation|waterfall|falls|cave|volcano|glacier|island|bridge|arch|rock|hot spring)s?\b/i;
const NOT_A_LANDMARK = /\b(parking|garden (center|centre)|store|shop)\b/i;
/** What a park's full name may add to a short trip name: "Yosemite" is "Yosemite National Park", "Utah" is not "Utah Lake State Park". */
const NAME_SUFFIX =
  /^(national|state|provincial|regional|county) (park|monument|forest|seashore|lakeshore|preserve|wilderness|recreation area|memorial|historic site|historical park|historic park|scenic area|grassland|park and preserve)$/;
/** One-word trip names that name a kind of place rather than a place ("Beach", "Lake"): never a landmark of their own. */
const GENERIC_ONE_WORD = /^(park|beach|lake|mountain|mountains|forest|canyon|trail|garden|gardens|falls|river|bridge|island|memorial|monument|preserve|viewpoint|lookout|overlook|landmark|cave|rock|waterfall|desert|coast|valley)$/;
const landmarkCache = new TtlCache<Place | null>(LOOKUP_TTL_MS, 300);
/** Lower-case Latin words only: accents are dropped ("Yosemité" is "yosemite") and "Mt." is "mount". */
const plain = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\bmt\b/g, "mount");
const hasWords = (hay: string, needle: string) => ` ${hay} `.includes(` ${needle} `);

/** Whether a suggestion's name is the one the trip name points at, judged on whole words so "LA" never means "Lake Tahoe". */
function namesMatch(name: string, want: string): boolean {
  if (GENERIC_ONE_WORD.test(want) || GENERIC_ONE_WORD.test(name)) return false;
  if (name === want) return true;
  if (name.startsWith(`${want} `) && NAME_SUFFIX.test(name.slice(want.length + 1))) return true;
  return name.length >= 5 && hasWords(want, name);
}

/**
 * A park or landmark a trip name points at ("Arches National Park", "Horseshoe Bend"), found by name through the
 * Search Box. Null for anything else: a town, a state, or a name that merely resembles some unrelated business, so a
 * generic trip name never gets a stop of its own.
 */
export async function locateLandmark(query: string, fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<Place | null> {
  const q = query.trim();
  if (isFakeExternal()) {
    const p = fakeLocate(q);
    return p ? { name: q, lat: p.lat, lng: p.lng } : null;
  }
  const want = plain(q);
  // Too short, or no Latin letters or digits to compare ("LA", "!!", a name in another script): never a landmark.
  if (want.length < 3) return null;
  const key = q.toLowerCase();
  const cached = landmarkCache.get(key);
  if (cached !== undefined) {
    await checkShare(GEOCODING, opts.payer);
    return cached;
  }
  const sessionToken = crypto.randomUUID();
  const suggestions = await searchPlaces(q, { sessionToken, payer: opts.payer }, fetchImpl);
  const found = suggestions.find((s) => {
    if (!s.mapboxId) return false;
    const [category = "", ...rest] = (s.subtitle ?? "").split(" · ");
    return rest.length > 0 && LANDMARK_CATEGORY.test(category) && !NOT_A_LANDMARK.test(category) && namesMatch(plain(s.name), want);
  });
  const place = found?.mapboxId ? await retrievePlace(found.mapboxId, sessionToken, fetchImpl, opts) : null;
  // Suggestions without an id came from the fallback geocoder during a Search Box outage; don't remember "none" then.
  const outage = suggestions.length > 0 && suggestions.every((s) => !s.mapboxId);
  if (!outage) landmarkCache.set(key, place);
  return place;
}

type SearchBoxSuggestion = {
  name?: string;
  mapbox_id?: string;
  feature_type?: string;
  poi_category?: string[];
  place_formatted?: string;
};
type SuggestResponse = { suggestions?: SearchBoxSuggestion[] };
type RetrieveResponse = {
  features?: {
    geometry?: { coordinates?: unknown };
    properties?: { name?: string; place_formatted?: string; full_address?: string; feature_type?: string };
  }[];
};

type SearchOptions = GeocodeOptions & {
  /** One per search session: the suggests and the retrieve that follows them are billed together. */
  sessionToken: string;
};

/**
 * Search Box suggest finds POIs by name (the v6 geocoder has none) but returns no coordinates;
 * pick one with retrievePlace. Landmarks and viewpoints rank before towns and addresses (the sort is stable, so Mapbox's order holds
 * within each group). If suggest fails, the v6 geocoder answers instead, with coordinates already in place.
 */
export async function searchPlaces(query: string, options: SearchOptions, fetchImpl: typeof fetch = fetch): Promise<SearchSuggestion[]> {
  if (isFakeExternal()) return fakeSearch(query);
  const proximity = options.proximity
    ? `&proximity=${options.proximity.lng.toFixed(6)},${options.proximity.lat.toFixed(6)}`
    : "";
  const cacheKey = `${query.toLowerCase()}|${proximity}`;
  const cached = searchCache.get(cacheKey);
  if (cached) {
    await checkShare(GEOCODING, options.payer);
    return cached;
  }
  return shared(`search:${cacheKey}`, () => fetchSearch(query, proximity, cacheKey, options, fetchImpl), () => checkShare(GEOCODING, options.payer));
}

async function fetchSearch(query: string, proximity: string, cacheKey: string, options: SearchOptions, fetchImpl: typeof fetch): Promise<SearchSuggestion[]> {
  const url =
    `${MAPBOX_BASE}/search/searchbox/v1/suggest?q=${encodeURIComponent(query)}` +
    `&session_token=${encodeURIComponent(options.sessionToken)}&limit=5${proximity}` +
    `&types=poi,address,place,locality,neighborhood&language=en&access_token=${encodeURIComponent(token())}`;
  let raw: SearchBoxSuggestion[] | null = null;
  try {
    const { ok, body } = await getJson<SuggestResponse>(url, fetchImpl, "Couldn't reach the place search service", GEOCODING, options.payer);
    if (ok && Array.isArray(body?.suggestions)) raw = body.suggestions;
  } catch (e) {
    if (!(e instanceof ExternalServiceError)) throw e;
  }
  if (!raw) {
    const places = await geocode(query, { proximity: options.proximity, payer: options.payer }, fetchImpl);
    // Not cached: a brief suggest outage must not hide landmarks for the whole TTL.
    return places.map((p) => ({ name: p.name, lat: p.lat, lng: p.lng }));
  }
  const results = raw
    .filter((s) => s && typeof s.name === "string" && s.name && typeof s.mapbox_id === "string" && s.mapbox_id)
    .sort((a, b) => Number(a.feature_type !== "poi") - Number(b.feature_type !== "poi"))
    .map((s) => {
      const subtitle = clampText(stripNameChars([Array.isArray(s.poi_category) ? str(s.poi_category[0]) : "", str(s.place_formatted)].filter(Boolean).join(" · ")), MAX_SUBTITLE_LENGTH).trim();
      return { name: clampName(s.name!), ...(subtitle ? { subtitle } : {}), mapboxId: s.mapbox_id! };
    })
    .filter((r) => r.name !== "");
  searchCache.set(cacheKey, results);
  return results;
}

/** Coordinates for a picked suggestion, named like "Horseshoe Bend, Page, Arizona" so the stop reads well on its own. */
export async function retrievePlace(id: string, sessionToken: string, fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<Place> {
  if (isFakeExternal()) {
    const fake = fakeRetrieve(id);
    if (!fake) throw new ExternalServiceError("Place lookup failed. Please try again.");
    return fake;
  }
  const cached = retrieveCache.get(id);
  if (cached) {
    await checkShare(GEOCODING, opts.payer);
    return cached;
  }
  return shared(`retrieve:${id}`, () => fetchRetrieve(id, sessionToken, fetchImpl, opts.payer), () => checkShare(GEOCODING, opts.payer));
}

async function fetchRetrieve(id: string, sessionToken: string, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<Place> {
  const url =
    `${MAPBOX_BASE}/search/searchbox/v1/retrieve/${encodeURIComponent(id)}` +
    `?session_token=${encodeURIComponent(sessionToken)}&access_token=${encodeURIComponent(token())}`;
  const { ok, body } = await getJson<RetrieveResponse>(url, fetchImpl, "Couldn't reach the place lookup service", GEOCODING, payer);
  const f = body?.features?.[0];
  const coords = f?.geometry?.coordinates;
  if (!ok || !f || !isLngLat(coords)) throw new ExternalServiceError("Place lookup failed. Please try again.");
  const props: Record<string, unknown> = f.properties ?? {};
  const [name, region, address] = [props.name, props.place_formatted, props.full_address].map((v) => clampName(str(v)));
  const full = props.feature_type === "address" && address ? address : [name, region].filter(Boolean).join(", ");
  const place = { name: clampName(full || coordsLabel({ lng: coords[0], lat: coords[1] })), lng: coords[0], lat: coords[1] };
  retrieveCache.set(id, place);
  return place;
}

/** Names a clicked spot; the returned coordinates are the clicked ones, not the feature's. */
export async function reverseGeocode(p: { lat: number; lng: number }, fetchImpl: typeof fetch = fetch, opts: Payer = {}): Promise<Place> {
  if (isFakeExternal()) return fakeReverseGeocode(p);
  const rKey = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
  const rCached = reverseCache.get(rKey);
  if (rCached) {
    await checkShare(GEOCODING, opts.payer);
    return rCached;
  }
  return shared(`reverse:${rKey}`, () => fetchReverse(p, rKey, fetchImpl, opts.payer), () => checkShare(GEOCODING, opts.payer));
}

async function fetchReverse(p: { lat: number; lng: number }, rKey: string, fetchImpl: typeof fetch, payer: PaidBy | undefined): Promise<Place> {
  const url =
    `${MAPBOX_BASE}/search/geocode/v6/reverse?longitude=${p.lng.toFixed(6)}&latitude=${p.lat.toFixed(6)}` +
    `&limit=1&access_token=${encodeURIComponent(token())}`;
  const { ok, body } = await getJson<GeocodeResponse>(url, fetchImpl, "Couldn't reach the place lookup service", GEOCODING, payer);
  // An answer without a feature list is not "nothing is here": failing keeps it out of the cache, so the next click asks again.
  if (!ok || !Array.isArray(body?.features)) throw new ExternalServiceError("Place lookup failed. Please try again.");
  const f = body.features[0];
  const place = { name: pickName(f?.properties, coordsLabel(p)), lat: p.lat, lng: p.lng };
  reverseCache.set(rKey, place);
  return place;
}
