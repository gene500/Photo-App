import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));
// Drive times only: Optimize's other lookups run for real, against the real counters.
vi.mock("@/server/external/mapbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/external/mapbox")>()),
  getDurationMatrix: vi.fn(async (c: unknown[]) => c.map((_, i) => c.map((_, j) => Math.abs(i - j) * 600))),
}));

import { GET as hikeGET } from "@/app/api/hike/route";
import { POST as optimizePOST } from "@/app/api/optimize/route";
import { POST as suggestionsPOST } from "@/app/api/suggestions/route";
import { GET as weatherGET } from "@/app/api/weather/route";
import { prisma } from "./db";
import { clearAllLimits, POLICIES } from "./rate-limit";
import { resolveStopAccess } from "./stop-access";
import { addStop } from "./stops";
import { clearSuggestionCache } from "./suggestions/service";
import { createTrip } from "./trips";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";
import { signInAs } from "../../tests/helpers/session";

/** A reached limit on a free service is explained in plain words (F25 L1, M1, M2). */

const HOUR = 3_600_000;
type Name = "openmeteo-user" | "overpass-user" | "overpass-app" | "openmeteo-app" | "nps-user" | "nps-app";
const full = (name: Name, key: string) => prisma.rateLimitCounter.create({ data: { key: `${name}:${key}`, count: POLICIES[name].limit, resetAt: Date.now() + 5 * HOUR - 60_000 } });
const around = (at: [number, number]) =>
  suggestionsPOST(new Request("http://localhost/api/suggestions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ around: at }) }));
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

let userId: string;
beforeEach(async () => {
  process.env.RATE_LIMIT_DISABLED = "";
  clearAllLimits();
  clearSuggestionCache();
  await resetDb();
  userId = (await createTestUser()).id;
  signInAs(userId);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("nothing should be asked"); }));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  process.env.RATE_LIMIT_DISABLED = "1";
  clearAllLimits();
});

describe("suggestions", () => {
  it("say that the account's daily share is used up, and when to come back, instead of 'please retry'", async () => {
    await full("overpass-user", userId);
    const res = await around([10.1, 45.1]);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(4 * 3600);
    expect(await res.json()).toEqual({ error: "You've used your daily share of the free map data service, so new suggestions are paused for you. Try again in about 5 hours.", reason: "provider-limit" });
  });

  it("say so when it is the whole app's limit", async () => {
    await full("overpass-app", "all");
    const res = await around([10.2, 45.2]);
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe("The free map data service has reached the app's daily limit, so new suggestions are paused for everyone. Try again in about 5 hours.");
  });
});

const LOOKUPS = "You've used your daily share of the free map data service, so some trail and parking lookups are paused for you. Try again in about 5 hours.";

describe("trail and parking lookups", () => {
  it("a hike request says why there is no answer", async () => {
    await full("overpass-user", userId);
    const res = await hikeGET(new Request("http://localhost/api/hike?lat=45.3&lng=10.3"));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: LOOKUPS, reason: "provider-limit" });
  });

  it("a stop's re-check is refused with the reason, and saves and charges nothing", async () => {
    await full("overpass-user", userId);
    const trip = await createTrip(userId, sampleTripInput);
    const stop = (await addStop(userId, trip.id, { name: "a", lat: 45.4, lng: 10.4, source: "manual" }))!;
    await expect(resolveStopAccess({ userId, address: null }, stop.id)).rejects.toMatchObject({ status: 429, message: LOOKUPS, reason: "provider-limit" });
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: stop.id } })).accessResolvedAt).toBeNull();
    expect((await prisma.rateLimitCounter.findUnique({ where: { key: `overpass-user:${userId}` } }))?.count).toBe(POLICIES["overpass-user"].limit);
  });
});

describe("weather", () => {
  it("answers that the account's limit is reached, rather than just unavailable", async () => {
    await full("openmeteo-user", userId);
    const res = await weatherGET(new Request(`http://localhost/api/weather?lat=45.5&lng=10.5&date=${tomorrow}`));
    expect(await res.json()).toEqual({ forecast: { available: false, reason: "limit", by: "account" } });
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("and that the app's limit is, for typical weather too", async () => {
    await full("openmeteo-app", "all");
    const far = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
    for (const date of [tomorrow, far]) {
      const res = await weatherGET(new Request(`http://localhost/api/weather?lat=45.6&lng=10.6&date=${date}`));
      expect((await res.json()).forecast, date).toEqual({ available: false, reason: "limit", by: "app" });
    }
  });
});

describe("opening hours and park alerts on Optimize", () => {
  const optimize = async (lat: number) => {
    const res = await optimizePOST(new Request("http://localhost/api/optimize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ coordinates: [[-119.5, lat], [-119.4, lat + 0.1]], plannedDate: tomorrow }) }));
    expect(res.status).toBe(200);
    return (await res.json()) as { noticeLimits?: string[]; order: number[] };
  };
  beforeEach(() => vi.stubEnv("NPS_API_KEY", "k"));
  afterEach(() => vi.unstubAllEnvs());

  it("say that the account's share left them out", async () => {
    await full("overpass-user", userId);
    await full("nps-user", userId);
    expect((await optimize(37.11)).noticeLimits).toEqual([
      "You've used your hourly share of the free park service, so park alerts are paused for you. Try again in about 5 hours.",
      "You've used your daily share of the free map data service, so opening-hours notes are paused for you. Try again in about 5 hours.",
    ]);
  });

  it("say so for the app's limit, and keep saying so on the next run", async () => {
    await full("overpass-app", "all");
    await full("nps-app", "all");
    const said = [
      "The free park service has reached the app's hourly limit, so park alerts are paused for everyone. Try again in about 5 hours.",
      "The free map data service has reached the app's daily limit, so opening-hours notes are paused for everyone. Try again in about 5 hours.",
    ];
    expect((await optimize(37.22)).noticeLimits).toEqual(said);
    expect((await optimize(37.22)).noticeLimits).toEqual(said);
  });

  it("say nothing when the services merely fail", async () => {
    expect((await optimize(37.33)).noticeLimits).toBeUndefined();
  });
});
