import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LngLat } from "@/lib/types";
import { CorridorError } from "./corridor";
import { OverpassError } from "./overpass";
import { clearSuggestionCache, findSuggestions, findSuggestionsAround, routeCacheKey } from "./service";

const ROUTE: LngLat[] = [[-119.79, 36.74], [-119.6, 37.2], [-119.12, 37.96]];
const overpassJson = { elements: [{ type: "node", id: 1, lat: 37.2, lon: -119.6, tags: { tourism: "viewpoint", name: "Spot" } }] };

// Real Commons list=geosearch shape (3 files near the spot); popularity needs no key.
const commonsHits = { batchcomplete: "", query: { geosearch: [1, 2, 3].map((i) => ({ pageid: i, ns: 6, title: `File:${i}.jpg`, lat: 37.2, lon: -119.6, dist: i, primary: "" })) } };
const fetchImpl = vi.fn(async () => new Response(JSON.stringify(commonsHits))) as unknown as typeof fetch;
const offline = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;

describe("findSuggestions", () => {
  beforeEach(() => {
    clearSuggestionCache();
    delete process.env.EXTERNAL_APIS_FAKE;
    delete process.env.FLICKR_API_KEY;
  });

  it("queries Overpass with a polygon around the route and parses the result", async () => {
    const fetchOverpass = vi.fn<(query: string) => Promise<typeof overpassJson>>(async () => overpassJson);
    const result = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl });
    expect(result).toMatchObject([{ osmId: "node/1", name: "Spot", lat: 37.2, lng: -119.6, kind: "viewpoint", popularity: 3 }]);
    expect(fetchOverpass.mock.calls[0][0]).toContain('(poly:"');
  });

  it("still returns suggestions (without popularity) when the popularity lookups fail", async () => {
    const result = await findSuggestions(ROUTE, { fetchOverpass: async () => overpassJson, fetchImpl: offline });
    expect(result).toEqual([{ osmId: "node/1", name: "Spot", lat: 37.2, lng: -119.6, kind: "viewpoint" }]);
  });

  it("serves repeat requests for the same route from cache", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    await findSuggestions(ROUTE, { fetchOverpass, fetchImpl });
    await findSuggestions(ROUTE, { fetchOverpass, fetchImpl });
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("enrich:false answers without any popularity lookup, and a later full request reuses the raw Overpass result", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const noPopularity = vi.fn() as unknown as typeof fetch;
    const fast = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl: noPopularity, enrich: false });
    expect(fast).toEqual([{ osmId: "node/1", name: "Spot", lat: 37.2, lng: -119.6, kind: "viewpoint" }]);
    expect(noPopularity).not.toHaveBeenCalled();
    const full = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl });
    expect(full[0].popularity).toBe(3);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("keys the cache on coordinates rounded to 4 decimals", () => {
    expect(routeCacheKey([[1.00001, 2], [3, 4]])).toBe(routeCacheKey([[1.00002, 2], [3, 4]]));
    expect(routeCacheKey([[1.001, 2], [3, 4]])).not.toBe(routeCacheKey([[1.002, 2], [3, 4]]));
  });

  it("returns fake suggestions without network in fake mode", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const fetchOverpass = vi.fn();
    expect((await findSuggestions(ROUTE, { fetchOverpass }))[0].name).toBe("Fake Viewpoint");
    expect(fetchOverpass).not.toHaveBeenCalled();
  });

  it("reports a corridor-building failure as a typed CorridorError (not a retryable OverpassError) instead of throwing unguarded", async () => {
    const fetchOverpass = vi.fn();
    // A single-point route can't build a route (buildCorridor requires >= 2 points).
    await expect(findSuggestions([[-119.79, 36.74]], { fetchOverpass })).rejects.toBeInstanceOf(
      CorridorError,
    );
    expect(fetchOverpass).not.toHaveBeenCalled();
  });
});

describe("findSuggestionsAround", () => {
  beforeEach(() => {
    clearSuggestionCache();
    delete process.env.EXTERNAL_APIS_FAKE;
    delete process.env.FLICKR_API_KEY;
  });

  it("queries a 24 km circle around the point, caches it apart from a route search", async () => {
    const fetchOverpass = vi.fn<(query: string) => Promise<typeof overpassJson>>(async () => overpassJson);
    const result = await findSuggestionsAround([-119.79, 36.74], { fetchOverpass, fetchImpl });
    expect(result).toHaveLength(1);
    const query = fetchOverpass.mock.calls[0][0];
    expect(query).toContain("(around:24000,36.74000,-119.79000)");
    // Viewpoints, peaks and attractions are capped separately so dense attractions can't crowd the rest out.
    expect(query).toContain('nwr["tourism"="viewpoint"]');
    expect(query).toContain('node["natural"="peak"]["name"]');
    expect(query).toContain('nwr["tourism"="attraction"]');
    expect(query.match(/ out center \d+;/g)).toHaveLength(3);
    await findSuggestionsAround([-119.79, 36.74], { fetchOverpass, fetchImpl });
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("uses a custom radius and caches it apart from the default one", async () => {
    const fetchOverpass = vi.fn<(query: string) => Promise<typeof overpassJson>>(async () => overpassJson);
    await findSuggestionsAround([-119.79, 36.74], { fetchOverpass, fetchImpl }, 10);
    expect(fetchOverpass.mock.calls[0][0]).toContain("(around:10000,36.74000,-119.79000)");
    await findSuggestionsAround([-119.79, 36.74], { fetchOverpass, fetchImpl });
    expect(fetchOverpass).toHaveBeenCalledTimes(2);
    expect(fetchOverpass.mock.calls[1][0]).toContain("(around:24000,");
  });

  it("returns the fake suggestions in offline mode without calling Overpass", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const fetchOverpass = vi.fn();
    const result = await findSuggestionsAround([-119.79, 36.74], { fetchOverpass });
    expect(result).toHaveLength(3);
    expect(fetchOverpass).not.toHaveBeenCalled();
    delete process.env.EXTERNAL_APIS_FAKE;
  });
});

describe("local copy of the map data", () => {
  const local = (n: number) => async () => Array.from({ length: n }, (_, i) => ({ type: "node", id: i + 1, lat: 37.2 + i / 1000, lon: -119.6, tags: { tourism: "viewpoint", name: `Spot ${i}` } }));

  beforeEach(() => {
    clearSuggestionCache();
    delete process.env.EXTERNAL_APIS_FAKE;
  });

  it("answers from the local copy without asking Overpass", async () => {
    const fetchOverpass = vi.fn();
    const result = await findSuggestionsAround([-119.6, 37.2], { local: local(8), fetchOverpass, enrich: false });
    expect(result).toHaveLength(8);
    expect(fetchOverpass).not.toHaveBeenCalled();
  });

  it("asks Overpass when the copy does not cover the area or is nearly empty", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    expect(await findSuggestionsAround([-0.1, 51.5], { local: async () => null, fetchOverpass, enrich: false })).toHaveLength(1);
    clearSuggestionCache();
    expect(await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass, enrich: false })).toHaveLength(1);
    expect(fetchOverpass).toHaveBeenCalledTimes(2);
  });

  it("falls back to a thin local answer when Overpass fails, and fails only when there is nothing local", async () => {
    const down = vi.fn().mockRejectedValue(new OverpassError("busy"));
    expect(await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: down, enrich: false })).toHaveLength(2);
    clearSuggestionCache();
    await expect(findSuggestionsAround([-119.6, 37.2], { local: async () => null, fetchOverpass: down, enrich: false })).rejects.toBeInstanceOf(OverpassError);
  });

  it("shows a thin local answer without waiting out a slow Overpass, and keeps the late Overpass answer for next time", async () => {
    let release!: (v: unknown) => void;
    const slow = vi.fn(() => new Promise<unknown>((r) => (release = r)));
    const started = Date.now();
    const first = await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: slow, enrich: false, thinGraceMs: 20 });
    expect(first).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(1000);
    release(overpassJson);
    await new Promise((r) => setTimeout(r, 10));
    const again = await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: slow, enrich: false });
    expect(again).toHaveLength(1);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("an area only partly covered (a border park) shows the local places once the grace passes, even when there are plenty, while Overpass is still asked", async () => {
    const slow = vi.fn(() => new Promise<unknown>(() => {}));
    const many = Array.from({ length: 8 }, (_, i) => ({ type: "node", id: i + 1, lat: 37.2 + i / 100, lon: -119.6, tags: { tourism: "viewpoint", name: `P${i}` } }));
    const out = await findSuggestionsAround([-119.6, 37.2], { local: async () => null, localPartial: async () => many, fetchOverpass: slow, enrich: false, thinGraceMs: 10 });
    expect(out).toHaveLength(8);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("reports a partial-area stand-in as degraded and does not remember it", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ type: "node", id: i + 1, lat: 37.2 + i / 100, lon: -119.6, tags: { tourism: "viewpoint", name: `P${i}` } }));
    const slow = vi.fn(() => new Promise<unknown>(() => {}));
    const seen: boolean[] = [];
    const deps = { local: async () => null, localPartial: async () => many, fetchOverpass: slow, enrich: false, thinGraceMs: 5, onResult: (i: { degraded: boolean }) => void seen.push(i.degraded) };
    expect(await findSuggestionsAround([-119.6, 37.2], deps)).toHaveLength(8);
    expect(await findSuggestionsAround([-119.6, 37.2], deps)).toHaveLength(8);
    expect(seen).toEqual([true, true]); // the second call was not served from a cache
  });

  it("when Overpass answers within the grace, its full answer replaces the stand-in and is final", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ type: "node", id: i + 1, lat: 37.2 + i / 100, lon: -119.6, tags: { tourism: "viewpoint", name: `P${i}` } }));
    const seen: boolean[] = [];
    const out = await findSuggestionsAround([-119.6, 37.2], { local: async () => null, localPartial: async () => many, fetchOverpass: async () => overpassJson, enrich: false, thinGraceMs: 200, onResult: (i) => void seen.push(i.degraded) });
    expect(out).toHaveLength(1);
    expect(seen).toEqual([false]);
  });

  it("a failing partial lookup falls back to waiting for Overpass", async () => {
    const out = await findSuggestionsAround([-119.6, 37.2], { local: async () => null, localPartial: async () => { throw new Error("db"); }, fetchOverpass: async () => overpassJson, enrich: false });
    expect(out).toHaveLength(1);
  });

  it("an area with no covered part still waits for Overpass", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const out = await findSuggestionsAround([-119.6, 37.2], { local: async () => null, localPartial: async () => null, fetchOverpass, enrich: false, thinGraceMs: 10 });
    expect(out).toHaveLength(1);
  });

  it("does not remember a thin answer shown only because Overpass was slow", async () => {
    let release!: (v: unknown) => void;
    const slow = vi.fn(() => new Promise<unknown>((resolve) => { release = resolve; }));
    const deferred: Promise<unknown>[] = [];
    const first = await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: slow, enrich: false, thinGraceMs: 5, defer: (w) => void deferred.push(w) });
    expect(first).toHaveLength(2); // the thin local answer
    // A repeat while Overpass is still running joins that call instead of starting another one.
    const again = await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: slow, enrich: false, thinGraceMs: 5 });
    expect(again).toHaveLength(2);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(deferred).toHaveLength(1); // handed to the platform so it is not cut off
    release(overpassJson);
    await Promise.all(deferred);
    // Once it answers, the next search is the complete one.
    expect(await findSuggestionsAround([-119.6, 37.2], { local: local(2), fetchOverpass: slow, enrich: false })).toHaveLength(1);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("identical searches in flight share one lookup", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const [a, b] = await Promise.all([
      findSuggestionsAround([-0.1, 51.5], { local: async () => null, fetchOverpass, enrich: false }),
      findSuggestionsAround([-0.1, 51.5], { local: async () => null, fetchOverpass, enrich: false }),
    ]);
    expect(a).toEqual(b);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("a database error in the local lookup quietly falls back to Overpass", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const result = await findSuggestionsAround([-119.6, 37.2], { local: async () => { throw new Error("no such table: Place"); }, fetchOverpass, enrich: false });
    expect(result).toHaveLength(1);
  });

  it("route searches use the local copy too", async () => {
    const fetchOverpass = vi.fn();
    const result = await findSuggestions(ROUTE, { local: local(6), fetchOverpass, enrich: false });
    expect(result).toHaveLength(6);
    expect(fetchOverpass).not.toHaveBeenCalled();
  });

  it("does not turn an empty local answer plus an Overpass failure into an (empty, cached) success", async () => {
    const failing = vi.fn(async () => {
      throw new OverpassError("down");
    });
    await expect(findSuggestions(ROUTE, { local: async () => [], fetchOverpass: failing, fetchImpl })).rejects.toBeInstanceOf(OverpassError);
    const fetchOverpass = vi.fn(async () => overpassJson);
    const result = await findSuggestions(ROUTE, { local: async () => [], fetchOverpass, fetchImpl });
    expect(result).toHaveLength(1);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("does not cache a thin local answer that was only used because Overpass failed", async () => {
    const thin = [{ type: "node", id: 9, lat: 37.1, lon: -119.5, tags: { tourism: "viewpoint", name: "Thin" } }];
    const failing = vi.fn(async () => {
      throw new OverpassError("down");
    });
    const first = await findSuggestions(ROUTE, { local: async () => thin, fetchOverpass: failing, fetchImpl });
    expect(first.map((s) => s.name)).toEqual(["Thin"]);
    const fetchOverpass = vi.fn(async () => overpassJson);
    const second = await findSuggestions(ROUTE, { local: async () => thin, fetchOverpass, fetchImpl });
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
    expect(second.map((s) => s.name)).toEqual(["Spot"]);
  });
});

describe("giving up on a search (F21-22)", () => {
  beforeEach(() => {
    clearSuggestionCache();
    delete process.env.EXTERNAL_APIS_FAKE;
    delete process.env.FLICKR_API_KEY;
  });
  const noLocal = { local: async () => null, localPartial: async () => null, enrich: false };
  /** An Overpass call that answers when told to, and records the signal it was given. */
  const held = () => {
    let answer!: (json: unknown) => void;
    const seen: AbortSignal[] = [];
    const fetchOverpass = vi.fn((_query: string, opts?: { signal?: AbortSignal }) => {
      seen.push(opts!.signal!);
      return new Promise<unknown>((resolve, reject) => {
        answer = resolve;
        opts!.signal!.addEventListener("abort", () => reject(new OverpassError("cancelled")));
      });
    });
    return { fetchOverpass, seen, answer: (json: unknown) => answer(json) };
  };

  it.each([
    ["along a route", (deps: Parameters<typeof findSuggestions>[1]) => findSuggestions(ROUTE, deps)],
    ["around a point", (deps: Parameters<typeof findSuggestions>[1]) => findSuggestionsAround(ROUTE[0], deps)],
  ])("aborts the Overpass call %s when the only search waiting for it gives up", async (_name, search) => {
    const up = held();
    const gaveUp = new AbortController();
    const result = search({ ...noLocal, fetchOverpass: up.fetchOverpass, signal: gaveUp.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(up.seen).toHaveLength(1));
    gaveUp.abort();
    expect(await result).toBeInstanceOf(OverpassError);
    expect(up.seen[0].aborted).toBe(true);
  });

  it("keeps the shared call going while another search that joined it is still waiting", async () => {
    const up = held();
    const first = new AbortController();
    const second = new AbortController();
    const a = findSuggestions(ROUTE, { ...noLocal, fetchOverpass: up.fetchOverpass, signal: first.signal });
    await vi.waitFor(() => expect(up.seen).toHaveLength(1));
    const onJoin = vi.fn();
    const b = findSuggestions(ROUTE, { ...noLocal, fetchOverpass: up.fetchOverpass, signal: second.signal, onResult: onJoin });
    await new Promise((r) => setTimeout(r, 50)); // let the second search reach the shared call
    first.abort();
    expect(up.seen[0].aborted).toBe(false);
    up.answer(overpassJson);
    expect((await b)[0].osmId).toBe("node/1");
    await a;
    expect(up.fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("aborts the shared call once every search waiting for it has given up", async () => {
    const up = held();
    const first = new AbortController();
    const second = new AbortController();
    const a = findSuggestions(ROUTE, { ...noLocal, fetchOverpass: up.fetchOverpass, signal: first.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(up.seen).toHaveLength(1));
    const b = findSuggestions(ROUTE, { ...noLocal, fetchOverpass: up.fetchOverpass, signal: second.signal }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    first.abort();
    second.abort();
    expect(await a).toBeInstanceOf(OverpassError);
    expect(await b).toBeInstanceOf(OverpassError);
    expect(up.seen[0].aborted).toBe(true);
  });

  it("leaves a call running in the background after a thin local answer was shown", async () => {
    const up = held();
    const gaveUp = new AbortController();
    const local = async () => [{ type: "node", id: 9, lat: 37.2, lon: -119.6, tags: { tourism: "viewpoint", name: "Near" } }];
    const shown = await findSuggestions(ROUTE, { local, thinGraceMs: 1, enrich: false, fetchOverpass: up.fetchOverpass, signal: gaveUp.signal });
    expect(shown.map((s) => s.osmId)).toEqual(["node/9"]);
    gaveUp.abort();
    expect(up.seen[0].aborted).toBe(false);
  });
});
