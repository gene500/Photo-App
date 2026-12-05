import { createHash } from "node:crypto";
import type { LngLat, Suggestion } from "@/lib/types";
import { fakeSuggestions, isFakeExternal } from "../external/fake";
import { TtlCache } from "./cache";
import { AROUND_RADIUS_KM, buildCorridorShapes, buildOverpassAroundQuery, buildOverpassQuery, type CorridorShape, OVERPASS_OUT_CAP, toOverpassPoly } from "./corridor";
import { createRingTester } from "./places-grid";
import { clearCellCache, localPlacesAround, localPlacesInRing, localPlacesInRingPartial } from "./local-places";
import { isForeignRefusal, type Refusal } from "../provider-limits";
import { fetchOverpass, OverpassLimitError } from "./overpass";
import { parseOverpassResponse, SUGGESTION_CAP } from "./parse";
import { sharedCacheDisabled, sharedGet, sharedPut } from "./shared-cache";
import { enrichPopularity, POPULARITY_MAX_CANDIDATES, resetSharedCounter } from "./popularity";

type LngLatLiteral = { lat: number; lng: number };

export const SUGGESTION_CACHE_TTL_MS = 30 * 60_000;

/** Fewer places than this from the local copy is treated as "probably not loaded or not covered", so Overpass is asked too. */
const MIN_LOCAL_PLACES = 5;

/** A finished (enriched) result is served for up to this long past its TTL while a fresh one is built in the background. */
export const SUGGESTION_STALE_GRACE_MS = 6 * 3600_000;
/** Enriched (ranked by popularity) results, and the raw Overpass results they are built from. */
const cache = new TtlCache<Suggestion[]>(SUGGESTION_CACHE_TTL_MS, 100, () => Date.now(), SUGGESTION_STALE_GRACE_MS);
/** Background refreshes underway for stale entries. */
const refreshing = new Set<string>();
/** How long a stale entry waits for another background refresh after one that did not renew it. */
export const SUGGESTION_REFRESH_BACKOFF_MS = 2 * 60_000;
const refreshFailed = new TtlCache<true>(SUGGESTION_REFRESH_BACKOFF_MS, 1000, () => Date.now()); // tiny entries: room so busy times don't push back-offs out early
const rawCache = new TtlCache<Suggestion[]>(SUGGESTION_CACHE_TTL_MS, 100, () => Date.now());

/** Remembers an Overpass answer in memory and for the other instances (a local-copy answer is quick to rebuild, so it stays in memory only). */
function keepRaw(key: string, parsed: Suggestion[], deps: Deps): void {
  rawCache.set(key, parsed);
  persist(key, "raw", parsed, deps);
}

/** Writes to the shared store without making the search wait; kept alive past the response where the route allows it. */
function persist(key: string, kind: "enriched" | "raw", value: Suggestion[], deps: Deps): void {
  if (sharedCacheDisabled()) return;
  const write = sharedPut(key, kind, value);
  deps.defer?.(write);
}

/** Most Overpass calls kept running in the background per instance after a thin local answer was shown. */
const MAX_LATE_ASKS = 10;
/** Overpass calls still running after a thin local answer was shown, so a repeat search joins them instead of racing the mirrors again. */
const lateAsks = new Map<string, Promise<Asked>>();
/** Searches already underway, so a repeat of the same one (a double-fired effect, a retry click) joins it instead of starting another. */
const inflight = new Map<string, { work: Promise<Raw>; abort: SharedAbort }>();

/**
 * Cancels a shared upstream call once every search waiting for it has given up. A waiter without a signal (a background
 * refresh, or a call left running to fill the cache) keeps it going.
 */
function sharedAbort() {
  const controller = new AbortController();
  let waiting = 0;
  const leave = () => {
    if (--waiting <= 0) controller.abort();
  };
  return {
    signal: controller.signal,
    join(signal?: AbortSignal) {
      waiting++;
      if (!signal) return;
      if (signal.aborted) leave();
      else signal.addEventListener("abort", leave, { once: true });
    },
  };
}
type SharedAbort = ReturnType<typeof sharedAbort>;

export function routeCacheKey(route: LngLat[]): string {
  const canonical = route.map(([lng, lat]) => `${lng.toFixed(4)},${lat.toFixed(4)}`).join(";");
  return createHash("sha1").update(canonical).digest("hex");
}

export function clearSuggestionCache(): void {
  cache.clear();
  rawCache.clear();
  resetSharedCounter();
  clearCellCache();
  inflight.clear();
  lateAsks.clear();
  refreshing.clear();
  refreshFailed.clear();
}

type Deps = {
  /** The local copy of the map data: elements, or null when the area isn't covered. Defaults to the database. */
  local?: () => Promise<unknown[] | null>;
  /** Places the local copy has for an area it only partly covers (a border park): shown as a fallback while Overpass is asked. */
  localPartial?: () => Promise<unknown[] | null>;
  fetchOverpass?: (query: string, options?: { signal?: AbortSignal }) => Promise<unknown>;
  /** Aborted when the caller gives up on this search (the route's deadline). */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** false: skip popularity (the caller ranks it later). */
  enrich?: boolean;
  /** Test hook: overrides THIN_LOCAL_GRACE_MS. */
  thinGraceMs?: number;
  /** Told whether the answer is complete (false) or a stand-in shown while a slow source was still loading (true). */
  onResult?: (info: { degraded: boolean }) => void;
  /** Told when a limit stopped Overpass being asked and only a stand-in is returned (with nothing to show, the search throws instead). */
  onRefusal?: (refusal: Refusal) => void;
  /** Keeps work alive after the response is sent (the route passes next's `after`); without it the late answer is best effort. */
  defer?: (work: Promise<unknown>) => void;
  /** Set for background rebuilds: nobody sees a stand-in (it is thrown away), so no popularity is looked up for it. */
  discardDegraded?: boolean;
};

/** How long a thin local answer waits for Overpass before being shown instead (Overpass keeps going and fills the cache). */
const THIN_LOCAL_GRACE_MS = 1_500;

/** `refusal`: a limit stopped Overpass being asked, and only a thin local answer is here. */
type Raw = { parsed: Suggestion[]; degraded: boolean; refusal?: Refusal };
const refusalOf = (e: unknown): Refusal | undefined => (e instanceof OverpassLimitError ? e.refusal : undefined);
/** An Overpass answer; `truncated` when the output cap cut it short and the hole filter then dropped places (so it is not the whole corridor). */
type Asked = { parsed: Suggestion[]; truncated: boolean };
const TRUNCATED = "truncatedByHoles";

async function loadRaw(key: string, buildQuery: () => string, local: () => Promise<unknown[] | null>, deps: Deps, abort: SharedAbort, origin?: LngLatLiteral, localPartial?: () => Promise<unknown[] | null>): Promise<Raw> {
  // The local copy answers in milliseconds; Overpass (free, often busy) is only asked when the copy doesn't cover the
  // area or comes back nearly empty, and a thin local answer still beats an Overpass failure.
  let nearby = await (deps.local ?? local)().catch(() => null);
  // Not covered (null): a corridor that touches the covered area still has US places to show while Overpass answers.
  const partial = nearby === null;
  if (partial) nearby = await (deps.localPartial ?? localPartial)?.().catch(() => null) ?? null;
  if (nearby && nearby.length >= MIN_LOCAL_PLACES && !partial) {
    const parsed = parseOverpassResponse({ elements: nearby }, SUGGESTION_CAP, origin);
    rawCache.set(key, parsed);
    return { parsed, degraded: false };
  }
  // Bounded background work: with this many slow Overpass calls already running, a thin local answer is shown as is.
  if (nearby?.length && !lateAsks.has(key) && lateAsks.size >= MAX_LATE_ASKS) {
    return { parsed: parseOverpassResponse({ elements: nearby }, SUGGESTION_CAP, origin), degraded: true };
  }
  const asked = lateAsks.get(key) ?? (async (): Promise<Asked> => {
    const json = await (deps.fetchOverpass ?? fetchOverpass)(buildQuery(), { signal: abort.signal });
    return { parsed: parseOverpassResponse(json, SUGGESTION_CAP, origin), truncated: (json as Record<string, unknown> | null)?.[TRUNCATED] === true };
  })();
  if (!nearby?.length) {
    const { parsed, truncated } = await asked;
    // A truncated answer is shown, but not remembered as the whole corridor.
    if (!truncated) keepRaw(key, parsed, deps);
    return { parsed, degraded: truncated };
  }
  // Something local to show: don't make the first page wait out a slow or failing Overpass.
  const thin = parseOverpassResponse({ elements: nearby }, SUGGESTION_CAP, origin);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deps.thinGraceMs ?? THIN_LOCAL_GRACE_MS);
  });
  try {
    const won = await Promise.race([asked, late]);
    if (won === "late") {
      // Overpass is still working: remember its answer if it comes, so the next search is complete.
      abort.join(); // wanted for the cache now, whatever becomes of this search
      if (!lateAsks.has(key)) {
        lateAsks.set(key, asked);
        const settle = asked.then((a) => { if (!a.truncated) keepRaw(key, a.parsed, deps); }, () => undefined).finally(() => {
          if (lateAsks.get(key) === asked) lateAsks.delete(key);
        });
        deps.defer?.(settle);
      }
      // A thin answer shown only because Overpass was slow must not be remembered as the real result.
      return { parsed: thin, degraded: true };
    }
    if (!won.truncated) keepRaw(key, won.parsed, deps);
    return { parsed: won.parsed, degraded: won.truncated };
  } catch (e) {
    return { parsed: thin, degraded: true, refusal: refusalOf(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function runSearch(key: string, buildQuery: () => string, local: () => Promise<unknown[] | null>, deps: Deps, origin?: LngLatLiteral, localPartial?: () => Promise<unknown[] | null>): Promise<Suggestion[]> {
  const enrich = deps.enrich !== false;
  const done = enrich ? cache.get(key) : (cache.get(key) ?? rawCache.get(key));
  if (done) {
    deps.onResult?.({ degraded: false });
    return done;
  }
  // Another instance may already have built it: take its result instead of searching again.
  const shared = await sharedGet(key, SUGGESTION_CACHE_TTL_MS + SUGGESTION_STALE_GRACE_MS);
  const isFresh = (hit: { createdAt: number }) => hit.createdAt > Date.now() - SUGGESTION_CACHE_TTL_MS;
  // Only a finished ranking is shown stale; a raw answer past its lifetime is asked for again.
  const raw = shared.raw && isFresh(shared.raw) ? shared.raw : undefined;
  if (raw && !rawCache.get(key)) rawCache.set(key, raw.value, raw.createdAt);
  const ranked = shared.enriched;
  // Remembered with its real age. A stale one never replaces what this instance already holds.
  if (ranked && (isFresh(ranked) || !cache.getStale(key))) cache.set(key, ranked.value, ranked.createdAt);
  if (ranked && isFresh(ranked)) {
    deps.onResult?.({ degraded: false });
    return ranked.value;
  }
  if (!enrich && raw) {
    deps.onResult?.({ degraded: false });
    return raw.value;
  }
  // Stale-while-revalidate: a ranking past its TTL is still far better than making the user wait, so show it now and
  // rebuild it in the background (the map data changes rarely; popularity changes slowly). Only complete results are
  // ever cached, so a stale entry is a complete answer, also for a search that did not ask for popularity (the app's
  // follow-up lookups only fill in the places that have none).
  const stale = cache.getStale(key);
  if (stale) {
    if (!stale.fresh) refreshInBackground(key, buildQuery, local, deps, origin, localPartial);
    deps.onResult?.({ degraded: false });
    return stale.value;
  }
  return compute(key, buildQuery, local, deps, origin, localPartial);
}

/**
 * Rebuilds a stale ranking, one rebuild per key at a time, pausing after one that did not renew it, unless only the
 * asking account's own share stopped it: other accounts' searches may still rebuild the entry.
 */
function refreshInBackground(key: string, buildQuery: () => string, local: () => Promise<unknown[] | null>, deps: Deps, origin?: LngLatLiteral, localPartial?: () => Promise<unknown[] | null>): void {
  if (refreshing.has(key) || refreshFailed.get(key)) return;
  refreshing.add(key);
  let ownShareUsedUp = false;
  // Another account's refusal never gets here: `compute` asks again for this one.
  const onRefusal = (r: Refusal | undefined) => void (ownShareUsedUp = r?.cause === "share");
  // Always with popularity, whatever this search asked for: only a ranking replaces the stale entry. The response is
  // already on its way, so the rebuild must not report back through onResult or stop with the request.
  const refresh = compute(key, buildQuery, local, { ...deps, enrich: true, discardDegraded: true, onResult: undefined, onRefusal, signal: undefined }, origin, localPartial)
    .then(() => undefined, (e: unknown) => onRefusal(refusalOf(e)))
    .finally(() => {
      refreshing.delete(key);
      // An error, a stand-in or a half-counted ranking leaves nothing fresh behind.
      if (!cache.get(key) && !ownShareUsedUp) refreshFailed.set(key, true);
    });
  deps.defer?.(refresh);
}

async function compute(key: string, buildQuery: () => string, local: () => Promise<unknown[] | null>, deps: Deps, origin?: LngLatLiteral, localPartial?: () => Promise<unknown[] | null>): Promise<Suggestion[]> {
  const enrich = deps.enrich !== false;
  let parsed = rawCache.get(key);
  let degraded = false;
  if (!parsed) {
    let pending = inflight.get(key);
    if (!pending) {
      const abort = sharedAbort();
      const started = { work: loadRaw(key, buildQuery, local, deps, abort, origin, localPartial), abort };
      pending = started;
      inflight.set(key, started);
      const clear = () => {
        if (inflight.get(key) === started) inflight.delete(key);
      };
      started.work.then(clear, clear);
    }
    pending.abort.join(deps.signal);
    // A shared search that another account's share refused is made again for this one (it has left `inflight` by now).
    const foreign = (r: Refusal | undefined) => r !== undefined && isForeignRefusal(r);
    let raw: Raw;
    try {
      raw = await pending.work;
    } catch (e) {
      if (foreign(refusalOf(e))) return compute(key, buildQuery, local, deps, origin, localPartial);
      throw e;
    }
    if (foreign(raw.refusal)) return compute(key, buildQuery, local, deps, origin, localPartial);
    ({ parsed, degraded } = raw);
    if (raw.refusal) deps.onRefusal?.(raw.refusal);
  }
  deps.onResult?.({ degraded });
  if (!enrich || (degraded && deps.discardDegraded)) return parsed;
  // Popularity is a bonus: enrichPopularity never throws, but guard anyway so it can never fail the request.
  const base = parsed;
  const suggestions = await enrichPopularity(base, { fetchImpl: deps.fetchImpl }).catch(() => base);
  // Cache only a reasonably complete enrichment: a half-finished one would be served for the whole TTL.
  const head = Math.min(suggestions.length, POPULARITY_MAX_CANDIDATES);
  const counted = suggestions.filter((s) => s.popularity !== undefined).length;
  if (!degraded && (head === 0 || counted * 2 >= head)) {
    cache.set(key, suggestions);
    persist(key, "enriched", suggestions, deps);
  }
  return suggestions;
}

export async function findSuggestions(route: LngLat[], deps: Deps = {}): Promise<Suggestion[]> {
  if (isFakeExternal()) return fakeSuggestions(route);
  let shapes: CorridorShape[] | null = null;
  // Throws CorridorError (a route that can never be searched, so the caller answers 400 rather than "retry"); the schema cap
  // on `coordinates` (see suggestionsRequestSchema) is the real mitigation for pathological input.
  const corridor = (): CorridorShape[] => (shapes ??= buildCorridorShapes(route));
  // Overpass's `poly:` filter takes one ring and no holes, so a loop route's hole is cut out of its answer afterwards.
  const askOverpass = deps.fetchOverpass ?? fetchOverpass;
  const outsideHoles = async (query: string, options?: { signal?: AbortSignal }): Promise<unknown> => {
    const json = await askOverpass(query, options);
    const parts = corridor();
    if (!parts.some((p) => p.holes.length)) return json;
    const testers = parts.map((p) => createRingTester(p.outer, p.holes));
    return dropElementsInHoles(json, (lng, lat) => testers.some((t) => t(lng, lat)));
  };
  // The local copy answers per part; one part outside its coverage makes the whole answer "not covered".
  const coveredParts = async (): Promise<unknown[] | null> => {
    const found = await Promise.all(corridor().map((p) => localPlacesInRing(p.outer, undefined, p.holes)));
    return found.some((f) => f === null) ? null : found.flat() as unknown[];
  };
  const partialParts = async (): Promise<unknown[] | null> => {
    const found = (await Promise.all(corridor().map((p) => localPlacesInRingPartial(p.outer, undefined, p.holes)))).filter((f) => f !== null);
    return found.length ? found.flat() : null;
  };
  return runSearch(routeCacheKey(route), () => buildOverpassQuery(corridor().map((p) => toOverpassPoly(p.outer))), coveredParts, { ...deps, fetchOverpass: outsideHoles }, undefined, partialParts);
}

type LooseElement = { lat?: number; lon?: number; center?: { lat: number; lon: number } };

/**
 * An Overpass response without the elements the tester refuses (elements with no position are left for the parser to judge).
 * A response at the output cap that lost places to the filter is marked truncated: the cap may have hidden places outside the holes.
 */
function dropElementsInHoles(json: unknown, inside: (lng: number, lat: number) => boolean): unknown {
  const elements = (json as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements)) return json;
  const kept = elements.filter((e: LooseElement | null) => {
    const lat = e?.lat ?? e?.center?.lat;
    const lng = e?.lon ?? e?.center?.lon;
    return typeof lat !== "number" || typeof lng !== "number" || inside(lng, lat);
  });
  const truncated = elements.length >= OVERPASS_OUT_CAP && kept.length < elements.length;
  return { ...(json as object), elements: kept, ...(truncated ? { [TRUNCATED]: true } : {}) };
}

/** Suggestions in a circle around one point (a trip's first stop, before there is a route). */
export async function findSuggestionsAround(point: LngLat, deps: Deps = {}, radiusKm: number = AROUND_RADIUS_KM): Promise<Suggestion[]> {
  if (isFakeExternal()) return fakeSuggestions([point]);
  return runSearch(`around:${radiusKm}:${routeCacheKey([point])}`, () => buildOverpassAroundQuery(point[0], point[1], radiusKm), () => localPlacesAround(point[1], point[0], radiusKm), deps, { lat: point[1], lng: point[0] });
}
