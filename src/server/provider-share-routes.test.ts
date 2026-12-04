import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every signed-in request that can reach a free service with an app-wide ceiling is charged to its account (SEC-B-02). */

const seen = vi.hoisted(() => ({ asked: [] as [string, string | undefined][] }));
const note = vi.hoisted(() => async (what: string) => {
  const { providerAsker } = await import("@/server/provider-limits");
  seen.asked.push([what, providerAsker()]);
});

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));
vi.mock("@/server/external/weather", () => ({
  getForecast: vi.fn(async () => (await note("forecast"), { available: false, reason: "unavailable" })),
  getForecasts: vi.fn(async () => (await note("forecasts"), [])),
}));
vi.mock("@/server/hike/service", () => ({
  getHike: vi.fn(async () => (await note("hike"), null)),
  lookupHikeStatus: vi.fn(async () => (await note("stop hike"), { hike: null, failed: false })),
}));
vi.mock("@/server/hike/road-end-lookup", () => ({
  capTrail: () => null,
  lookupRoadEnd: vi.fn(async () => (await note("road end"), { result: null, failed: true })),
}));
vi.mock("@/server/suggestions/service", () => ({
  findSuggestions: vi.fn(async () => (await note("route suggestions"), [])),
  findSuggestionsAround: vi.fn(async () => (await note("suggestions around"), [])),
}));
vi.mock("@/server/external/mapbox", async (orig) => ({
  ...(await orig<typeof import("@/server/external/mapbox")>()),
  getDurationMatrix: vi.fn(async () => [[0, 60, 120], [60, 0, 60], [120, 60, 0]]),
}));
vi.mock("@/server/external/place-notices", () => ({ collectPlaceNotices: vi.fn(async () => (await note("notices"), [])) }));

import { GET as weatherGET } from "@/app/api/weather/route";
import { POST as batchPOST } from "@/app/api/weather/batch/route";
import { GET as hikeGET } from "@/app/api/hike/route";
import { POST as suggestionsPOST } from "@/app/api/suggestions/route";
import { POST as optimizePOST } from "@/app/api/optimize/route";
import { resolveStopAccess } from "@/server/stop-access";
import { addStop } from "@/server/stops";
import { createTrip } from "@/server/trips";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";
import { signInAs } from "../../tests/helpers/session";

const json = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("free-service requests are made for the signed-in account", () => {
  let userId: string;
  beforeEach(async () => {
    seen.asked.length = 0;
    await resetDb();
    userId = (await createTestUser()).id;
    signInAs(userId);
  });

  it("weather, weather batch, hike, suggestions and optimize notices", async () => {
    await weatherGET(new Request("http://localhost/api/weather?lat=37&lng=-119&date=2026-12-10"));
    await batchPOST(json("/api/weather/batch", { date: "2026-12-10", points: [{ lat: 37, lng: -119 }] }));
    await hikeGET(new Request("http://localhost/api/hike?lat=37&lng=-119"));
    await suggestionsPOST(json("/api/suggestions", { coordinates: [[-119, 37], [-119.1, 37.1]] }));
    await suggestionsPOST(json("/api/suggestions", { around: [-119, 37] }));
    expect((await optimizePOST(json("/api/optimize", { coordinates: [[-119, 37], [-119.1, 37.1], [-119.2, 37.2]] }))).status).toBe(200);
    expect(seen.asked).toEqual(["forecast", "forecasts", "hike", "route suggestions", "suggestions around", "notices"].map((what) => [what, userId]));
  });

  it("a stop's parking-lot and road-end lookup", async () => {
    const trip = await createTrip(userId, sampleTripInput);
    const stop = (await addStop(userId, trip.id, { name: "a", lat: 37, lng: -119, source: "manual" }))!;
    await resolveStopAccess({ userId, address: null }, stop.id);
    expect(seen.asked).toEqual([["stop hike", userId], ["road end", userId]]);
  });
});
