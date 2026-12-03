import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { clearAllLimits, hit, POLICIES } from "./rate-limit";
import { createForecastLookup } from "./external/weather";
import { createTypicalLookup } from "./external/typical-weather";
import { createNpsClient } from "./external/nps-alerts";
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
    expect(await lookup(37, -119, "2026-11-10", "2026-11-09")).toEqual({ available: false, reason: "unavailable" });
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
