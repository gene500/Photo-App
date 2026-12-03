import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(async () => "u1") }));
vi.mock("@/server/shared-limit", () => ({ enforcePaidLimit: vi.fn() }));
vi.mock("@/server/budget", () => ({ spendPaidCall: vi.fn() }));
vi.mock("@/server/external/mapbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/external/mapbox")>()),
  searchPlaces: vi.fn(async () => []),
  retrievePlace: vi.fn(async () => ({ name: "P", lat: 1, lng: 1 })),
  reverseGeocode: vi.fn(async () => ({ name: "P", lat: 1, lng: 1 })),
  locateArea: vi.fn(async () => null),
  locateLandmark: vi.fn(async () => null),
}));
vi.mock("@/server/external/place-photo", () => ({ getPlacePhoto: vi.fn(async () => null) }));
vi.mock("@/server/rate-limit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/server/rate-limit")>()), enforceLimit: vi.fn() }));
vi.mock("@/server/hike/service", () => ({ getHike: vi.fn(async () => null) }));
vi.mock("@/server/external/weather", () => ({ getForecast: vi.fn(async () => ({ available: false, reason: "out_of_range" })) }));

import { spendPaidCall } from "@/server/budget";
import { getPlacePhoto } from "@/server/external/place-photo";
import { locateArea, retrievePlace, reverseGeocode, searchPlaces } from "@/server/external/mapbox";
import { enforcePaidLimit } from "@/server/shared-limit";
import { enforceLimit } from "@/server/rate-limit";
import { getHike } from "@/server/hike/service";
import { getForecast } from "@/server/external/weather";
import { GET as geocode } from "./geocode/route";
import { GET as retrieve } from "./geocode/retrieve/route";
import { GET as locate } from "./locate/route";
import { GET as placePhoto } from "./place-photo/route";
import { GET as reverse } from "./reverse-geocode/route";
import { GET as hike } from "./hike/route";
import { GET as weather } from "./weather/route";

const SESSION = "123e4567-e89b-42d3-a456-426614174000";
/** The last column is the per-minute limiter the route counts against. */
const routes = [
  ["geocode", geocode, `/api/geocode?q=Paris&session=${SESSION}`, enforcePaidLimit],
  ["geocode/retrieve", retrieve, `/api/geocode/retrieve?id=abc&session=${SESSION}`, enforcePaidLimit],
  ["reverse-geocode", reverse, "/api/reverse-geocode?lat=1&lng=1", enforcePaidLimit],
  ["locate", locate, "/api/locate?q=Paris", enforcePaidLimit],
  ["place-photo", placePhoto, "/api/place-photo?lat=1&lng=1&name=P", enforcePaidLimit],
  ["hike", hike, "/api/hike?lat=1&lng=1", enforceLimit],
  ["weather", weather, "/api/weather?lat=1&lng=1&date=2026-07-01", enforceLimit],
] as const;
const spenders = [enforcePaidLimit, enforceLimit, spendPaidCall, searchPlaces, retrievePlace, reverseGeocode, locateArea, getPlacePhoto, getHike, getForecast];

describe.each(routes)("GET /api/%s from another site (F21-54, F21-76)", (_name, GET, path, limiter) => {
  beforeEach(() => vi.clearAllMocks());
  const get = (headers: Record<string, string>) => GET(new Request(`http://localhost${path}`, { headers }));

  it.each(["cross-site", "same-site"])("is refused when the browser says %s, spending and asking nothing", async (site) => {
    const res = await get({ "sec-fetch-site": site, "sec-fetch-mode": "navigate" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Cross-site request refused" });
    for (const spender of spenders) expect(spender).not.toHaveBeenCalled();
  });

  it.each([
    ["no Sec-Fetch-Site header", {}],
    ["same-origin", { "sec-fetch-site": "same-origin" }],
    ["none (typed or opened by the user)", { "sec-fetch-site": "none" }],
  ])("still works with %s", async (_label, headers) => {
    expect((await get(headers as Record<string, string>)).status).toBe(200);
    expect(limiter).toHaveBeenCalledTimes(1);
  });
});
