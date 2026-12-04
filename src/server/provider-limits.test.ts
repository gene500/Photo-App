import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { clearAllLimits, hit, POLICIES } from "./rate-limit";
import { clearSuggestionCache, findSuggestionsAround } from "./suggestions/service";
import { createForecastLookup } from "./external/weather";
import { createTypicalLookup } from "./external/typical-weather";
import { createNpsClient } from "./external/nps-alerts";
import { createOsmHoursClient } from "./external/osm-hours";
import { createHikeLookup } from "./hike/service";
import { createRoadEndLookup } from "./hike/road-end-lookup";
import { forProviderUser, providerCallAllowed } from "./provider-limits";
import { fetchOverpass, OverpassError } from "./suggestions/overpass";
import { resetDb } from "../../tests/helpers/db";

/** App-wide ceilings on the free services (F22.3, T20.01-2): all users together, cached answers not counted. */

const HOUR = 3_600_000;
type Name = "openmeteo-app" | "overpass-app" | "nps-app";
const row = (name: Name) => prisma.rateLimitCounter.findUnique({ where: { key: `${name}:all` } });
const count = async (name: Name) => (await row(name))?.count ?? 0;
const preload = (name: Name, n: number) => prisma.rateLimitCounter.create({ data: { key: `${name}:all`, count: n, resetAt: Date.now() + HOUR } });

beforeEach(async () => {
  process.env.RATE_LIMIT_DISABLED = "";
  clearAllLimits();
  await resetDb();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  process.env.RATE_LIMIT_DISABLED = "1";
  clearAllLimits();
});

describe("units in the app-wide counters", () => {
  it("counts several units at once in this instance too", () => {
    expect(hit("openmeteo-app", "all", 1000, 8000).ok).toBe(true);
    expect(hit("openmeteo-app", "all", 1000).ok).toBe(false);
  });

  it("keeps each ceiling under what the provider's terms allow", () => {
    expect(POLICIES["openmeteo-app"]).toMatchObject({ limit: 8000, windowMs: 24 * HOUR });
    expect(POLICIES["overpass-app"]).toMatchObject({ limit: 4000, windowMs: 24 * HOUR });
    expect(POLICIES["nps-app"]).toMatchObject({ limit: 800, windowMs: HOUR });
  });
});

const points = [{ lat: 37.1, lng: -119.1 }, { lat: 37.5, lng: -119.5 }, { lat: 37.9, lng: -119.9 }];
const forecastService = () =>
  vi.fn(async (input: RequestInfo | URL) => {
    const n = new URL(String(input)).searchParams.get("latitude")!.split(",").length;
    const one = { utc_offset_seconds: 0, hourly: { time: ["2026-11-10T12:00"], cloud_cover: [10], precipitation_probability: [0], temperature_2m: [5], precipitation: [0] } };
    return Response.json(n === 1 ? one : Array.from({ length: n }, () => one));
  });

describe("Open-Meteo", () => {
  it("counts one call per location asked, and none for a cached answer", async () => {
    const service = forecastService();
    const lookup = createForecastLookup({ fetchImpl: service });
    await lookup.many(points, "2026-11-10", "2026-11-09");
    await lookup.many(points, "2026-11-10", "2026-11-09");
    await lookup(points[0]!.lat, points[0]!.lng, "2026-11-10", "2026-11-09");
    expect(service).toHaveBeenCalledTimes(1);
    expect(await count("openmeteo-app")).toBe(3);
    await lookup(38.5, -120.5, "2026-11-10", "2026-11-09");
    expect(await count("openmeteo-app")).toBe(4);
  });

  it("answers unavailable, without asking, once the day's calls are used", async () => {
    await preload("openmeteo-app", 8000);
    const service = forecastService();
    const lookup = createForecastLookup({ fetchImpl: service });
    expect(await lookup(37, -119, "2026-11-10", "2026-11-09")).toEqual({ available: false, reason: "limit", by: "app" });
    expect((await lookup.many(points, "2026-11-11", "2026-11-09")).map((f) => f.available)).toEqual([false, false, false]);
    expect(service).not.toHaveBeenCalled();
  });

  it("counts every past year of typical weather for every location", async () => {
    const service = forecastService();
    const typical = createTypicalLookup({ fetchImpl: service });
    await typical(points.slice(0, 2), "2027-03-10", "2026-11-09");
    await typical(points.slice(0, 2), "2027-03-10", "2026-11-09");
    expect(service).toHaveBeenCalledTimes(3);
    expect(await count("openmeteo-app")).toBe(6);
  });

  it("answers typical weather unavailable, without asking, when there is no room for the whole request", async () => {
    await preload("openmeteo-app", 7999);
    const service = forecastService();
    const typical = createTypicalLookup({ fetchImpl: service });
    expect((await typical(points.slice(0, 2), "2027-03-10", "2026-11-09")).map((f) => f.available)).toEqual([false, false]);
    expect(service).not.toHaveBeenCalled();
  });

  it("asks nothing when the shared count cannot be reached", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("database down"));
    const service = forecastService();
    expect((await createForecastLookup({ fetchImpl: service })(37, -119, "2026-11-10", "2026-11-09")).available).toBe(false);
    expect(service).not.toHaveBeenCalled();
  });
});

describe("NPS", () => {
  const parks = { data: [{ parkCode: "yose", fullName: "Yosemite National Park", latitude: "37.8", longitude: "-119.5" }] };
  const npsService = () => vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes("/parks") ? parks : { data: [] }));

  it("counts each request made, and none for a cached answer", async () => {
    const service = npsService();
    const client = createNpsClient({ fetchImpl: service, key: () => "k" });
    await client.alertsForPoints([{ lat: 37.8, lng: -119.5 }]);
    await client.alertsForPoints([{ lat: 37.8, lng: -119.5 }]);
    expect(service).toHaveBeenCalledTimes(2);
    expect(await count("nps-app")).toBe(2);
  });

  it("shows no alerts, without asking, once the hour's calls are used", async () => {
    await preload("nps-app", 800);
    const service = npsService();
    const client = createNpsClient({ fetchImpl: service, key: () => "k" });
    expect(await client.alertsForPoints([{ lat: 37.8, lng: -119.5 }])).toEqual([[]]);
    expect(await client.getAlerts(["yose"])).toEqual([]);
    expect(service).not.toHaveBeenCalled();
  });
});

describe("Overpass", () => {
  const elements = () => Response.json({ elements: [] });

  it("counts a query once, however many mirrors and retries it takes", async () => {
    let asked = 0;
    const service = vi.fn(async () => (++asked < 4 ? new Response("", { status: 504 }) : elements()));
    await fetchOverpass("q", { fetchImpl: service, hedgeMs: Infinity, sleep: async () => {} });
    expect(service).toHaveBeenCalledTimes(4);
    expect(await count("overpass-app")).toBe(1);
  });

  it("fails as an unreachable Overpass, without asking, once the day's queries are used", async () => {
    await preload("overpass-app", 4000);
    const service = vi.fn(async () => elements());
    await expect(fetchOverpass("q", { fetchImpl: service })).rejects.toBeInstanceOf(OverpassError);
    expect(service).not.toHaveBeenCalled();
  });

  it("does not count a search nobody is waiting for", async () => {
    const gone = new AbortController();
    gone.abort();
    const service = vi.fn(async () => elements());
    await expect(fetchOverpass("q", { fetchImpl: service, signal: gone.signal })).rejects.toThrow("cancelled");
    expect(await count("overpass-app")).toBe(0);
  });
});

describe("one account's share of the app-wide ceilings (SEC-B-02)", () => {
  type Share = "openmeteo-user" | "overpass-user" | "nps-user";
  const used = async (name: Share, user: string) => (await prisma.rateLimitCounter.findUnique({ where: { key: `${name}:${user}` } }))?.count ?? 0;
  const spent = (name: Share, user: string, n: number) => prisma.rateLimitCounter.create({ data: { key: `${name}:${user}`, count: n, resetAt: Date.now() + HOUR } });
  const as = forProviderUser;
  const elements = () => vi.fn(async () => Response.json({ elements: [] }));
  afterEach(() => vi.unstubAllEnvs());

  it("is half of the weather and map-data ceilings and a fifth of the park one, over the same window", () => {
    expect(POLICIES["openmeteo-user"]).toMatchObject({ limit: 4000, windowMs: 24 * HOUR });
    expect(POLICIES["overpass-user"]).toMatchObject({ limit: 2000, windowMs: 24 * HOUR });
    expect(POLICIES["nps-user"]).toMatchObject({ limit: 160, windowMs: HOUR });
  });

  it("stops an account that has used its share of Open-Meteo, and nobody else, without remembering that as a failure", async () => {
    await spent("openmeteo-user", "greedy", 4000);
    const service = forecastService();
    const lookup = createForecastLookup({ fetchImpl: service });
    expect((await as("greedy", () => lookup(37, -119, "2026-11-10", "2026-11-09"))).available).toBe(false);
    expect((await as("greedy", () => lookup.many(points, "2026-11-10", "2026-11-09"))).map((f) => f.available)).toEqual([false, false, false]);
    expect(service).not.toHaveBeenCalled();
    expect(await count("openmeteo-app")).toBe(0);
    expect((await as("other", () => lookup(37, -119, "2026-11-10", "2026-11-09"))).available).toBe(true);
    expect((await as("other", () => lookup.many(points, "2026-11-10", "2026-11-09"))).map((f) => f.available)).toEqual([true, true, true]);
    expect(await used("openmeteo-user", "other")).toBe(4);
    expect(await count("openmeteo-app")).toBe(4);
  });

  it("does the same for typical weather, counting every year of every location", async () => {
    await spent("openmeteo-user", "greedy", 3999);
    const service = forecastService();
    const typical = createTypicalLookup({ fetchImpl: service });
    expect((await as("greedy", () => typical(points.slice(0, 1), "2027-03-10", "2026-11-09")))[0]!.available).toBe(false);
    expect(service).not.toHaveBeenCalled();
    expect((await as("other", () => typical(points.slice(0, 1), "2027-03-10", "2026-11-09")))[0]!.available).toBe(true);
    expect(await used("openmeteo-user", "other")).toBe(3);
  });

  it("does the same for an Overpass search", async () => {
    await spent("overpass-user", "greedy", 2000);
    const service = elements();
    await expect(as("greedy", () => fetchOverpass("q", { fetchImpl: service }))).rejects.toBeInstanceOf(OverpassError);
    expect(service).not.toHaveBeenCalled();
    expect(await count("overpass-app")).toBe(0);
    await as("other", () => fetchOverpass("q", { fetchImpl: service }));
    expect(await used("overpass-user", "other")).toBe(1);
    expect(await count("overpass-app")).toBe(1);
  });

  it("keeps a refused hike, road-end or opening-hours lookup out of the caches everyone shares, and asks nothing else for it", async () => {
    await spent("overpass-user", "greedy", 2000);
    const service = elements();
    const hikes = createHikeLookup({ fetchImpl: service });
    const roadEnds = createRoadEndLookup({ fetchImpl: service });
    const hours = createOsmHoursClient({ fetchImpl: service });
    expect((await as("greedy", () => hikes.status(37.1, -119.1))).failed).toBe(true);
    expect((await as("greedy", () => roadEnds(37.1, -119.1))).failed).toBe(true);
    await as("greedy", () => hours.hoursForPoints(points.slice(0, 1)));
    expect(service).not.toHaveBeenCalled();
    expect((await as("other", () => hikes.status(37.1, -119.1))).failed).toBe(false);
    expect((await as("other", () => roadEnds(37.1, -119.1))).failed).toBe(false);
    const before = service.mock.calls.length;
    await as("other", () => hours.hoursForPoints(points.slice(0, 1)));
    expect(service.mock.calls.length).toBe(before + 1);
  });

  it("does the same for NPS", async () => {
    await spent("nps-user", "greedy", 160);
    const parks = { data: [{ parkCode: "yose", fullName: "Yosemite National Park", latitude: "37.8", longitude: "-119.5" }] };
    const service = vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes("/parks") ? parks : { data: [] }));
    const client = createNpsClient({ fetchImpl: service, key: () => "k" });
    expect(await as("greedy", () => client.alertsForPoints([{ lat: 37.8, lng: -119.5 }]))).toEqual([[]]);
    expect(await as("greedy", () => client.getAlerts(["yose"]))).toEqual([]);
    expect(service).not.toHaveBeenCalled();
    await as("other", () => client.alertsForPoints([{ lat: 37.8, lng: -119.5 }]));
    expect(service).toHaveBeenCalledTimes(2);
    expect(await used("nps-user", "other")).toBe(2);
  });

  it("does not hold the owner to a share (the app's ceiling still does), nor work done for no account", async () => {
    vi.stubEnv("OWNER_USER_ID", "boss");
    await spent("overpass-user", "boss", 2000);
    const service = elements();
    await as("boss", () => fetchOverpass("q", { fetchImpl: service }));
    await fetchOverpass("q", { fetchImpl: service });
    expect(await count("overpass-app")).toBe(2);
    expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "overpass-user:" } } })).toBe(1);
    await prisma.rateLimitCounter.update({ where: { key: "overpass-app:all" }, data: { count: 4000 } });
    await expect(as("boss", () => fetchOverpass("q", { fetchImpl: service }))).rejects.toBeInstanceOf(OverpassError);
  });
});

describe("a reached limit costs nothing (F25 M1, M2, L6)", () => {
  type Share = "openmeteo-user" | "overpass-user" | "nps-user";
  const used = async (name: Share, user: string) => (await prisma.rateLimitCounter.findUnique({ where: { key: `${name}:${user}` } }))?.count ?? 0;
  const spent = (name: Share, user: string, n: number, resetAt = Date.now() + HOUR) => prisma.rateLimitCounter.create({ data: { key: `${name}:${user}`, count: n, resetAt } });
  const as = forProviderUser;
  const ask = (user: string, name: "openmeteo-app" | "overpass-app", units = 1) => as(user, () => providerCallAllowed(name, units));

  it("leaves room for 33 fresh 40-place far-date searches a day, and 40 full 25-stop re-checks", async () => {
    for (let i = 0; i < 33; i++) expect(await ask("planner", "openmeteo-app", 40 * 3)).toBe(true);
    expect(await ask("planner", "openmeteo-app", 40 * 3)).toBe(false);
    expect(await ask("planner", "overpass-app", 40 * 25 * 2)).toBe(true);
    expect(await ask("planner", "overpass-app")).toBe(false);
  });

  it("counts a refused request nowhere, so a smaller one that fits still goes through", async () => {
    const limit = POLICIES["openmeteo-user"].limit;
    await spent("openmeteo-user", "u", limit - 10);
    for (let i = 0; i < 5; i++) expect(await ask("u", "openmeteo-app", 12)).toBe(false);
    expect(await ask("u", "openmeteo-app", 9)).toBe(true);
    expect(await used("openmeteo-user", "u")).toBe(limit - 1);
    expect(await count("openmeteo-app")).toBe(9);
  });

  it("does not charge the account when the app ceiling refuses", async () => {
    await preload("openmeteo-app", 8000);
    expect(await ask("u", "openmeteo-app", 3)).toBe(false);
    expect(await used("openmeteo-user", "u")).toBe(0);
    expect(await count("openmeteo-app")).toBe(8000);
  });

  it("cannot be passed by requests made at once, and starts again when the window ends", async () => {
    const limit = POLICIES["overpass-user"].limit;
    await spent("overpass-user", "u", limit - 3);
    const answers = await Promise.all(Array.from({ length: 10 }, () => ask("u", "overpass-app")));
    expect(answers.filter(Boolean)).toHaveLength(3);
    expect(await used("overpass-user", "u")).toBe(limit);
    expect(await count("overpass-app")).toBe(3);
    await spent("overpass-user", "late", limit, Date.now() - 1);
    expect(await ask("late", "overpass-app")).toBe(true);
    expect(await used("overpass-user", "late")).toBe(1);
  });

  it("does not let one service's refusal keep another service's failure out of the cache", async () => {
    await spent("openmeteo-user", "greedy", POLICIES["openmeteo-user"].limit);
    const service = vi.fn(async () => new Response("", { status: 500 }));
    const nps = createNpsClient({ fetchImpl: service, key: () => "k" });
    const weather = createForecastLookup({ fetchImpl: forecastService() });
    await as("greedy", async () => {
      await weather(37, -119, "2026-11-10", "2026-11-09");
      await nps.getAlerts(["yose"]);
    });
    await as("other", () => nps.getAlerts(["yose"]));
    expect(service).toHaveBeenCalledTimes(1);
  });

  describe("a lookup shared with a refused account is made again for the one who joined it", () => {
    beforeEach(async () => {
      await spent("openmeteo-user", "greedy", POLICIES["openmeteo-user"].limit);
      await spent("overpass-user", "greedy", POLICIES["overpass-user"].limit);
      await spent("nps-user", "greedy", POLICIES["nps-user"].limit);
    });

    it("forecast, one place and several", async () => {
      const lookup = createForecastLookup({ fetchImpl: forecastService() });
      const [mine, theirs] = await Promise.all([
        as("greedy", () => lookup(37, -119, "2026-11-10", "2026-11-09")),
        as("other", () => lookup(37, -119, "2026-11-10", "2026-11-09")),
      ]);
      expect([mine.available, theirs.available]).toEqual([false, true]);
      const [a, b] = await Promise.all([
        as("greedy", () => lookup.many(points, "2026-11-10", "2026-11-09")),
        as("other", () => lookup.many(points, "2026-11-10", "2026-11-09")),
      ]);
      expect(a.map((f) => f.available)).toEqual([false, false, false]);
      expect(b.map((f) => f.available)).toEqual([true, true, true]);
      expect(await used("openmeteo-user", "other")).toBe(4);
    });

    it("typical weather", async () => {
      const typical = createTypicalLookup({ fetchImpl: forecastService() });
      const [a, b] = await Promise.all([
        as("greedy", () => typical(points, "2027-03-10", "2026-11-09")),
        as("other", () => typical(points, "2027-03-10", "2026-11-09")),
      ]);
      expect(a.map((f) => f.available)).toEqual([false, false, false]);
      expect(b.map((f) => f.available)).toEqual([true, true, true]);
    });

    it("hike, road end and park alerts", async () => {
      const service = vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes("nps.gov") ? { data: [] } : { elements: [] }));
      const hikes = createHikeLookup({ fetchImpl: service });
      const [a, b] = await Promise.all([as("greedy", () => hikes.status(37, -119)), as("other", () => hikes.status(37, -119))]);
      expect([a.failed, b.failed]).toEqual([true, false]);
      const roadEnd = createRoadEndLookup({ fetchImpl: service });
      const [c, d] = await Promise.all([as("greedy", () => roadEnd(38, -120)), as("other", () => roadEnd(38, -120))]);
      expect([c.failed, d.failed]).toEqual([true, false]);
      const nps = createNpsClient({ fetchImpl: service, key: () => "k" });
      await Promise.all([as("greedy", () => nps.getAlerts(["yose"])), as("other", () => nps.getAlerts(["yose"]))]);
      expect(await used("nps-user", "other")).toBe(1);
    });

    it("suggestions", async () => {
      clearSuggestionCache();
      const service = vi.fn(async () => Response.json({ elements: [] }));
      const search = (user: string) => as(user, () => findSuggestionsAround([10, 45], { local: async () => null, localPartial: async () => null, enrich: false, fetchOverpass: (q) => fetchOverpass(q, { fetchImpl: service }) }));
      const [a, b] = await Promise.allSettled([search("greedy"), search("other")]);
      expect([a.status, b.status]).toEqual(["rejected", "fulfilled"]);
      expect(await used("overpass-user", "other")).toBe(1);
    });
  });
});
