import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LngLat, Suggestion } from "@/lib/types";
import { prisma } from "../db";
import { forProviderUser, providerAsker, type Refusal } from "../provider-limits";
import { OverpassLimitError } from "./overpass";
import { clearSuggestionCache, findSuggestions, findSuggestionsAround, routeCacheKey, SUGGESTION_CACHE_TTL_MS, SUGGESTION_REFRESH_BACKOFF_MS, SUGGESTION_STALE_GRACE_MS } from "./service";
import { SHARED_MAX_ROWS, SHARED_PRUNE_AGE_MS, SHARED_READ_TIMEOUT_MS, sharedGet, sharedPut, sweepSuggestionCache } from "./shared-cache";

const spot = (n: number): Suggestion => ({ osmId: `node/${n}`, name: `Spot ${n}`, lat: 37.2, lng: -119.6, kind: "viewpoint" });
const ROUTE: LngLat[] = [[-119.79, 36.74], [-119.6, 37.2], [-119.12, 37.96]];
const overpassJson = { elements: [{ type: "node", id: 1, lat: 37.2, lon: -119.6, tags: { tourism: "viewpoint", name: "Spot" } }] };
const offline = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;

describe("shared suggestion cache", () => {
  beforeEach(async () => {
    vi.stubEnv("SUGGESTION_SHARED_CACHE_DISABLED", "0");
    await prisma.$executeRaw`DELETE FROM "SuggestionCache"`;
    clearSuggestionCache();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("stores both kinds per key and returns only entries younger than the age given", async () => {
    await sharedPut("k", "enriched", [spot(1)], 1_000);
    await sharedPut("k", "raw", [spot(2)], 2_000);
    const hit = await sharedGet("k", 5_000, 3_000);
    expect(hit.enriched?.value).toEqual([spot(1)]);
    expect(hit.raw?.createdAt).toBe(2_000);
    expect(await sharedGet("k", 1_500, 3_000)).toEqual({ raw: { value: [spot(2)], createdAt: 2_000 } });
    expect(await sharedGet("other", 5_000, 3_000)).toEqual({});
  });

  it("prunes rows too old to serve while writing, not only in the daily cron", async () => {
    const now = SHARED_PRUNE_AGE_MS * 3;
    await sharedPut("old", "raw", [spot(1)], 1_000);
    const rnd = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      await sharedPut("new", "raw", [spot(2)], now);
      await vi.waitFor(async () => expect(await prisma.suggestionCache.count()).toBe(1));
    } finally {
      rnd.mockRestore();
    }
    expect((await sharedGet("new", 5_000, now)).raw).toBeTruthy();
  });

  it("never holds more than the row cap: the oldest go first (SEC2-D3)", async () => {
    const now = 10_000_000;
    const values = Array.from({ length: SHARED_MAX_ROWS + 30 }, (_, i) => `('k${i}', 'raw', '[]', ${now + i})`).join(",");
    await prisma.$executeRawUnsafe(`INSERT INTO "SuggestionCache" ("key", "kind", "data", "createdAt") VALUES ${values}`);
    await sharedPut("fresh", "raw", [spot(1)], now + 100_000);
    const [{ n }] = await prisma.$queryRaw<{ n: bigint | number }[]>`SELECT COUNT(*) AS n FROM "SuggestionCache"`;
    expect(Number(n)).toBe(SHARED_MAX_ROWS);
    expect((await sharedGet("fresh", 1e9, now + 100_000)).raw).toBeDefined();
    expect(await sharedGet("k0", 1e9, now + 100_000)).toEqual({});
  });

  it("counts a read that takes too long as a miss", async () => {
    vi.useFakeTimers();
    const slow = vi.spyOn(prisma, "$queryRaw").mockReturnValue(new Promise(() => {}) as never);
    try {
      const pending = sharedGet("k", 5_000, 3_000);
      await vi.advanceTimersByTimeAsync(SHARED_READ_TIMEOUT_MS + 1);
      expect(await pending).toEqual({});
    } finally {
      slow.mockRestore();
      vi.useRealTimers();
    }
  });

  it("replaces an entry written again", async () => {
    await sharedPut("k", "raw", [spot(1)], 1_000);
    await sharedPut("k", "raw", [spot(2)], 2_000);
    expect((await sharedGet("k", 5_000, 3_000)).raw?.value).toEqual([spot(2)]);
  });

  it("sweeps entries past the age", async () => {
    await sharedPut("old", "raw", [spot(1)], 1_000);
    await sharedPut("new", "raw", [spot(1)], 9_000);
    expect(await sweepSuggestionCache(5_000, 10_000)).toBe(1);
    expect(await sharedGet("old", 99_000, 10_000)).toEqual({});
    expect((await sharedGet("new", 99_000, 10_000)).raw).toBeDefined();
  });

  it("does nothing when switched off", async () => {
    vi.stubEnv("SUGGESTION_SHARED_CACHE_DISABLED", "1");
    await sharedPut("k", "raw", [spot(1)]);
    expect(await sharedGet("k", 5_000)).toEqual({});
  });

  it("lets a second instance reuse a search the first one paid for", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const first = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null });
    // Wait for the fire-and-forget write.
    await vi.waitFor(async () => expect(await prisma.$queryRaw`SELECT 1 FROM "SuggestionCache" WHERE "kind" = 'raw'`).toHaveLength(1));
    clearSuggestionCache(); // a different instance: empty memory
    const second = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null });
    expect(second).toEqual(first);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it("shows a stored ranking past its lifetime at once and rebuilds it once in the background", async () => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    let release!: (json: unknown) => void;
    const fetchOverpass = vi.fn(() => new Promise<unknown>((r) => (release = r)));
    const deferred: Promise<unknown>[] = [];
    const deps = { fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null, defer: (p: Promise<unknown>) => void deferred.push(p) };
    const both = await Promise.all([findSuggestions(ROUTE, deps), findSuggestions(ROUTE, deps)]);
    expect(both).toEqual([[spot(7)], [spot(7)]]);
    await vi.waitFor(() => expect(fetchOverpass).toHaveBeenCalledTimes(1));
    expect(deferred).toHaveLength(1);
    release(overpassJson);
    await Promise.all(deferred);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  const down = () => vi.fn(async (): Promise<unknown> => { throw new Error("overpass down"); });
  const noPlaces = { local: async () => null, localPartial: async () => null };

  it.each([
    ["fresh", 60_000],
    ["past its lifetime", SUGGESTION_CACHE_TTL_MS + 60_000],
  ])("answers a search without popularity from a stored ranking that is %s, with the sources down", async (_name, age) => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - age);
    const deferred: Promise<unknown>[] = [];
    const onResult = vi.fn();
    const found = await findSuggestions(ROUTE, { ...noPlaces, enrich: false, fetchOverpass: down(), fetchImpl: offline, onResult, defer: (p) => void deferred.push(p) });
    expect(found).toEqual([spot(7)]);
    expect(onResult.mock.calls).toEqual([[{ degraded: false }]]);
    await Promise.all(deferred);
  });

  it("rebuilds a full ranking, once, after a search without popularity was answered from a stale one", async () => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    const commons = { batchcomplete: "", query: { geosearch: [{ pageid: 1, ns: 6, title: "File:1.jpg", lat: 37.2, lon: -119.6, dist: 1, primary: "" }] } };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(commons))) as unknown as typeof fetch;
    const fetchOverpass = vi.fn(async () => overpassJson);
    const deferred: Promise<unknown>[] = [];
    const deps = { ...noPlaces, enrich: false, fetchOverpass, fetchImpl, defer: (p: Promise<unknown>) => void deferred.push(p) };
    const both = await Promise.all([findSuggestions(ROUTE, deps), findSuggestions(ROUTE, deps)]);
    expect(both).toEqual([[spot(7)], [spot(7)]]);
    await Promise.all(deferred);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
    const next = await findSuggestions(ROUTE, deps);
    expect(next).toMatchObject([{ osmId: "node/1", popularity: 1 }]);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("pauses after a failed background rebuild before trying again (enrich: %s)", async (enrich) => {
    const start = Date.now();
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], start - SUGGESTION_CACHE_TTL_MS - 60_000);
    const fetchOverpass = down();
    const deferred: Promise<unknown>[] = [];
    const deps = { ...noPlaces, enrich, fetchOverpass, fetchImpl: offline, defer: (p: Promise<unknown>) => void deferred.push(p) };
    const ask = async () => {
      expect(await findSuggestions(ROUTE, deps)).toEqual([spot(7)]);
      await Promise.all(deferred);
    };
    for (let i = 0; i < 4; i++) await ask();
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + SUGGESTION_REFRESH_BACKOFF_MS + 5_000);
    try {
      await ask();
      await ask();
    } finally {
      clock.mockRestore();
    }
    expect(fetchOverpass).toHaveBeenCalledTimes(2);
  });

  it("also pauses after a rebuild that ended with only a stand-in", async () => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    const fetchOverpass = down();
    const local = async () => overpassJson.elements; // too few places to count as an answer on its own
    const deferred: Promise<unknown>[] = [];
    const deps = { local, localPartial: async () => null, fetchOverpass, fetchImpl: offline, defer: (p: Promise<unknown>) => void deferred.push(p) };
    for (let i = 0; i < 3; i++) {
      await findSuggestions(ROUTE, deps);
      await Promise.all(deferred);
    }
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  /** Overpass as it answers when a limit refuses account "a"; everyone else gets places. */
  const refusing = (cause: Refusal["cause"]) =>
    vi.fn(async (): Promise<unknown> => {
      if (providerAsker() === "a") throw new OverpassLimitError({ provider: "overpass-app", cause, userId: "a", retryAfter: 60 });
      return overpassJson;
    });
  const answers = [
    ["no answer", async () => null],
    ["only a stand-in", async () => overpassJson.elements],
  ] as const;
  const refreshAs = async (user: string, fetchOverpass: () => Promise<unknown>, local: () => Promise<unknown[] | null>) => {
    const deferred: Promise<unknown>[] = [];
    const deps = { local, localPartial: async () => null, fetchOverpass, fetchImpl: offline, defer: (p: Promise<unknown>) => void deferred.push(p) };
    expect(await forProviderUser(user, () => findSuggestions(ROUTE, deps))).toEqual([spot(7)]);
    await Promise.all(deferred);
  };

  it.each(answers)("lets another account rebuild at once after one account's used-up share left %s", async (_name, local) => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    const fetchOverpass = refusing("share");
    await refreshAs("a", fetchOverpass, local);
    expect(fetchOverpass).toHaveBeenCalledTimes(1); // no retry for the same stale hit
    await refreshAs("b", fetchOverpass, local);
    expect(fetchOverpass).toHaveBeenCalledTimes(2);
  });

  it.each(answers)("pauses for everyone after the app-wide limit left %s", async (_name, local) => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    const fetchOverpass = refusing("app");
    await refreshAs("a", fetchOverpass, local);
    await refreshAs("b", fetchOverpass, local);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Overpass failing", () => down()],
    ["a limit refusing Overpass", () => refusing("app")],
  ])("looks up no popularity for a background rebuild thrown away as a stand-in (%s)", async (_name, overpass) => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000);
    const fetchImpl = vi.fn(async () => { throw new Error("offline"); });
    const fetchOverpass = overpass();
    const deferred: Promise<unknown>[] = [];
    const deps = { local: async () => overpassJson.elements, localPartial: async () => null, fetchOverpass, fetchImpl: fetchImpl as unknown as typeof fetch, defer: (p: Promise<unknown>) => void deferred.push(p) };
    expect(await forProviderUser("a", () => findSuggestions(ROUTE, deps))).toEqual([spot(7)]);
    await Promise.all(deferred);
    expect(fetchOverpass).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("still looks up popularity for a stand-in that a waiting search is shown", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("offline"); });
    await findSuggestions(ROUTE, { local: async () => overpassJson.elements, localPartial: async () => null, fetchOverpass: down(), fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("keeps a key's back-off while many other keys fail their rebuilds", async () => {
    const fetchOverpass = down();
    const deferred: Promise<unknown>[] = [];
    const deps = { ...noPlaces, fetchOverpass, fetchImpl: offline, defer: (p: Promise<unknown>) => void deferred.push(p) };
    const old = Date.now() - SUGGESTION_CACHE_TTL_MS - 60_000;
    const askStale = async (n: number) => {
      const point: LngLat = [-119 + n / 100, 37];
      await sharedPut(`around:5:${routeCacheKey([point])}`, "enriched", [spot(7)], old);
      expect(await findSuggestionsAround(point, deps, 5)).toEqual([spot(7)]);
      await Promise.all(deferred);
    };
    for (let n = 0; n <= 150; n++) await askStale(n);
    expect(fetchOverpass).toHaveBeenCalledTimes(151);
    await askStale(0);
    expect(fetchOverpass).toHaveBeenCalledTimes(151);
  }, 60_000);

  it("does not show a stored ranking older than the lifetime plus the grace", async () => {
    await sharedPut(routeCacheKey(ROUTE), "enriched", [spot(7)], Date.now() - SUGGESTION_CACHE_TTL_MS - SUGGESTION_STALE_GRACE_MS - 1_000);
    const fetchOverpass = vi.fn(async () => overpassJson);
    const found = await findSuggestions(ROUTE, { fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null });
    expect(found.map((s) => s.osmId)).toEqual(["node/1"]);
  });

  it.each(["enriched", "raw"] as const)("remembers a stored %s result only for what is left of its lifetime", async (kind) => {
    const start = Date.now();
    await sharedPut(routeCacheKey(ROUTE), kind, [spot(7)], start - SUGGESTION_CACHE_TTL_MS + 60_000);
    const fetchOverpass = vi.fn(async () => overpassJson);
    const deferred: Promise<unknown>[] = [];
    const deps = { enrich: kind === "enriched", fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null, defer: (p: Promise<unknown>) => void deferred.push(p) };
    expect(await findSuggestions(ROUTE, deps)).toEqual([spot(7)]);
    expect(fetchOverpass).not.toHaveBeenCalled();
    await prisma.$executeRaw`DELETE FROM "SuggestionCache"`;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 120_000);
    try {
      await findSuggestions(ROUTE, deps);
      await vi.waitFor(() => expect(fetchOverpass).toHaveBeenCalledTimes(1));
      await Promise.all(deferred);
    } finally {
      clock.mockRestore();
    }
  });

  it("ignores a stored result older than the cache lifetime", async () => {
    const fetchOverpass = vi.fn(async () => overpassJson);
    const deps = { fetchOverpass, fetchImpl: offline, local: async () => null, localPartial: async () => null };
    await findSuggestions(ROUTE, deps);
    await vi.waitFor(async () => expect(await prisma.$queryRaw`SELECT 1 FROM "SuggestionCache" WHERE "kind" = 'raw'`).toHaveLength(1));
    await prisma.$executeRaw`UPDATE "SuggestionCache" SET "createdAt" = ${Date.now() - SUGGESTION_CACHE_TTL_MS - 1_000}`;
    clearSuggestionCache();
    await findSuggestions(ROUTE, deps);
    expect(fetchOverpass).toHaveBeenCalledTimes(2);
  });
});
