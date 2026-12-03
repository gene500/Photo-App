import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../db";
import { getBudgetUsage, monthEnd, monthKey, budgetCap } from "../budget";
import { HttpError } from "../http";
import { resetDb } from "../../../tests/helpers/db";
import { clearMapboxCaches, ExternalServiceError, geocode, getDirections, getDurationMatrix, getWalkingTrail, WALK_SNAP_MAX_M, locateArea, locateLandmark, retrievePlace, reverseGeocode, searchPlaces } from "./mapbox";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const okRoute = {
  code: "Ok",
  routes: [{
    geometry: { type: "LineString", coordinates: [[-119.79, 36.74], [-119.6, 37.2], [-119.12, 37.96]] },
    legs: [{ distance: 50_000, duration: 3_600, steps: [] }, { distance: 90_000, duration: 5_400, steps: [] }],
    distance: 140_000,
    duration: 9_000,
  }],
};

describe("mapbox", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    delete process.env.MAPBOX_TOKEN;
  });

  it("serves a repeat request for the same stops from memory, but never caches a failure", async () => {
    const stops: [number, number][] = [[-1, -1], [-2, -2]];
    // A passing failure: only a verdict that can never change is remembered (mapbox.reuse.test.ts).
    const failing = vi.fn(async () => json({}, 500));
    await expect(getDirections(stops, failing)).rejects.toThrow();
    const fetchImpl = vi.fn(async () => json(okRoute));
    const first = await getDirections(stops, fetchImpl);
    expect(await getDirections(stops, fetchImpl)).toEqual(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("requests a driving route with GeoJSON geometry", async () => {
    const fetchImpl = vi.fn(async () => json(okRoute));
    await getDirections([[-119.79, 36.74], [-119.6, 37.2], [-119.12, 37.96]], fetchImpl);
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/directions/v5/mapbox/driving/-119.790000,36.740000;-119.600000,37.200000;-119.120000,37.960000");
    expect(url.searchParams.get("geometries")).toBe("geojson");
    expect(url.searchParams.get("overview")).toBe("full");
    expect(url.searchParams.get("access_token")).toBe("test-token");
  });

  it("maps the first route to a RouteResult", async () => {
    const route = await getDirections([[0, 0], [1, 1], [2, 2]], vi.fn(async () => json(okRoute)));
    expect(route).toEqual({
      geometry: okRoute.routes[0].geometry.coordinates,
      legs: [{ distance: 50_000, duration: 3_600 }, { distance: 90_000, duration: 5_400 }],
      distance: 140_000,
      duration: 9_000,
    });
  });

  it("explains NoRoute", async () => {
    const fetchImpl = vi.fn(async () => json({ code: "NoRoute", message: "No route found" }));
    await expect(getDirections([[0, 0], [1, 1]], fetchImpl)).rejects.toThrow("No driving route found between these points");
  });

  it("wraps network failures", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(getDirections([[0, 0], [1, 1]], fetchImpl)).rejects.toThrow("Couldn't reach the routing service");
  });

  it("fails clearly without a token", async () => {
    delete process.env.MAPBOX_TOKEN;
    await expect(getDirections([[0, 0], [1, 1]], vi.fn())).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it("falls back to the name, then coordinates, when full_address is empty", async () => {
    const named = vi.fn(async () => json({ features: [{ geometry: { coordinates: [0, 0] }, properties: { name: "Tunnel View", full_address: "" } }] }));
    expect((await reverseGeocode({ lat: 37.5, lng: -119.5 }, named)).name).toBe("Tunnel View");
    clearMapboxCaches();
    const bare = vi.fn(async () => json({ features: [{ geometry: { coordinates: [0, 0] }, properties: { full_address: "" } }] }));
    expect((await reverseGeocode({ lat: 37.5, lng: -119.5 }, bare)).name).toBe("37.5000, -119.5000");
  });

  it("truncates very long place names to 200 characters", async () => {
    const long = "x".repeat(500);
    const fetchImpl = vi.fn(async () => json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { full_address: long } }] }));
    expect((await geocode("x", {}, fetchImpl))[0].name).toHaveLength(200);
    expect((await reverseGeocode({ lat: 1, lng: 2 }, fetchImpl)).name).toHaveLength(200);
  });

  it("geocodes a query into places", async () => {
    const fetchImpl = vi.fn(async () => json({
      features: [{ geometry: { coordinates: [-119.79, 36.74] }, properties: { name: "Fresno", full_address: "Fresno, California, United States" } }],
    }));
    expect(await geocode("Fresno, CA", {}, fetchImpl)).toEqual([{ name: "Fresno, California, United States", lat: 36.74, lng: -119.79 }]);
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/search/geocode/v6/forward");
    expect(url.searchParams.get("q")).toBe("Fresno, CA");
  });

  it("uses fake data in fake mode", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const fetchImpl = vi.fn();
    expect((await getDirections([[0, 0], [0, 1]], fetchImpl)).legs).toHaveLength(1);
    expect((await geocode("Alpha", {}, fetchImpl))[0].name).toBe("Alpha (fake)");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks for autocomplete results biased to a proximity", async () => {
    const fetchImpl = vi.fn(async () => json({ features: [] }));
    await geocode("Spring", { proximity: { lat: 36.74, lng: -119.79 } }, fetchImpl);
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get("autocomplete")).toBe("true");
    expect(url.searchParams.get("proximity")).toBe("-119.790000,36.740000");
  });

  it("reverse geocodes a click, keeping the clicked coordinates", async () => {
    const fetchImpl = vi.fn(async () => json({
      features: [{ geometry: { coordinates: [-119.5, 37.5] }, properties: { name: "Tunnel View", full_address: "Tunnel View, Yosemite, California" } }],
    }));
    expect(await reverseGeocode({ lat: 37.5001, lng: -119.5001 }, fetchImpl)).toEqual({
      name: "Tunnel View, Yosemite, California", lat: 37.5001, lng: -119.5001,
    });
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toBe("/search/geocode/v6/reverse");
    expect(url.searchParams.get("longitude")).toBe("-119.500100");
    expect(url.searchParams.get("latitude")).toBe("37.500100");
  });

  it("falls back to coordinates when nothing is found at a spot", async () => {
    const fetchImpl = vi.fn(async () => json({ features: [] }));
    expect((await reverseGeocode({ lat: 37.5, lng: -119.5 }, fetchImpl)).name).toBe("37.5000, -119.5000");
  });

  it("treats a reverse answer with no feature list as a failure and does not cache it (F21-12)", async () => {
    for (const body of [[], {}, { features: "x" }, "text", 5]) {
      await expect(reverseGeocode({ lat: 37.5, lng: -119.5 }, vi.fn(async () => json(body)))).rejects.toBeInstanceOf(ExternalServiceError);
    }
    const ok = vi.fn(async () => json({ features: [{ geometry: { coordinates: [0, 0] }, properties: { name: "Tunnel View" } }] }));
    expect((await reverseGeocode({ lat: 37.5, lng: -119.5 }, ok)).name).toBe("Tunnel View");
  });

  it("never follows a redirect on a call that carries the token (F21-16)", async () => {
    const fetchImpl = vi.fn(async () => json(okRoute));
    await getDirections([[-3, -3], [-4, -4]], fetchImpl);
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("error");
  });

  it("reverse geocodes with fake data in fake mode", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const fetchImpl = vi.fn();
    expect(await reverseGeocode({ lat: 37, lng: -119 }, fetchImpl)).toEqual({ name: "Spot 37.0000, -119.0000 (fake)", lat: 37, lng: -119 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  describe("getDurationMatrix", () => {
    const three: [number, number][] = [[-119.79, 36.74], [-119.6, 37.2], [-119.12, 37.96]];
    const okMatrix = { code: "Ok", durations: [[0, 10, 30], [12, 0, 20], [31, 21, 0]] };

    it("requests the Matrix API with duration annotations", async () => {
      const fetchImpl = vi.fn(async () => json(okMatrix));
      expect(await getDurationMatrix(three, fetchImpl)).toEqual(okMatrix.durations);
      const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
      expect(url.pathname).toBe("/directions-matrix/v1/mapbox/driving/-119.790000,36.740000;-119.600000,37.200000;-119.120000,37.960000");
      expect(url.searchParams.get("annotations")).toBe("duration");
      expect(url.searchParams.get("access_token")).toBe("test-token");
    });

    it("maps null (unreachable) durations to Infinity", async () => {
      const body = { code: "Ok", durations: [[0, null, 30], [12, 0, 20], [31, 21, 0]] };
      expect((await getDurationMatrix(three, vi.fn(async () => json(body))))[0][1]).toBe(Infinity);
    });

    it("rejects a malformed matrix", async () => {
      const bad = vi.fn(async () => json({ code: "Ok", durations: [[0, 1], [1, 0]] }));
      await expect(getDurationMatrix(three, bad)).rejects.toBeInstanceOf(ExternalServiceError);
    });

    it("explains service errors and network failures", async () => {
      const failed = vi.fn(async () => json({ code: "InvalidInput" }, 422));
      await expect(getDurationMatrix(three, failed)).rejects.toThrow("Couldn't calculate drive times. Please try again.");
      const down = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      await expect(getDurationMatrix(three, down)).rejects.toThrow("Couldn't reach the routing service");
    });

    it("refuses more than 25 coordinates and uses fake data in fake mode", async () => {
      const many = Array.from({ length: 26 }, (_, i) => [i * 0.01, 0] as [number, number]);
      await expect(getDurationMatrix(many, vi.fn())).rejects.toBeInstanceOf(ExternalServiceError);
      process.env.EXTERNAL_APIS_FAKE = "1";
      const fetchImpl = vi.fn();
      expect(await getDurationMatrix([[0, 0], [0, 1]], fetchImpl)).toHaveLength(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe("mapbox caches and shape guards", () => {
  beforeEach(() => {
    process.env.MAPBOX_TOKEN = "t";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  const json = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body)));

  it("serves a repeated search from memory", async () => {
    const f = json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "A" } }] });
    await geocode("Yosemite", {}, f as unknown as typeof fetch);
    await geocode("yosemite", {}, f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("serves a repeated reverse lookup and matrix from memory", async () => {
    const r = json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "A" } }] });
    await reverseGeocode({ lat: 1, lng: 2 }, r as unknown as typeof fetch);
    await reverseGeocode({ lat: 1, lng: 2 }, r as unknown as typeof fetch);
    expect(r).toHaveBeenCalledTimes(1);
    const m = json({ code: "Ok", durations: [[0, 5], [5, 0]] });
    const pts: [number, number][] = [[1, 2], [3, 4]];
    await getDurationMatrix(pts, m as unknown as typeof fetch);
    await getDurationMatrix(pts, m as unknown as typeof fetch);
    expect(m).toHaveBeenCalledTimes(1);
  });
  it("skips malformed features and turns a malformed route into a service error", async () => {
    const f = json({ features: [null, { geometry: {}, properties: {} }, { geometry: { coordinates: [1, 2] }, properties: { name: "ok" } }] });
    expect(await geocode("x y", {}, f as unknown as typeof fetch)).toHaveLength(1);
    const d = json({ code: "Ok", routes: [{ geometry: null, legs: null, distance: 1, duration: 1 }] });
    await expect(getDirections([[1, 2], [3, 4]], d as unknown as typeof fetch)).rejects.toBeInstanceOf(ExternalServiceError);
  });
});

describe("searchPlaces / retrievePlace (Search Box API)", () => {
  const SESSION = "11111111-1111-4111-8111-111111111111";
  beforeEach(() => {
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    delete process.env.MAPBOX_TOKEN;
  });
  const suggestBody = {
    suggestions: [
      { name: "Page", mapbox_id: "p1", feature_type: "place", place_formatted: "Arizona, United States" },
      { name: "Horseshoe Bend", mapbox_id: "h1", feature_type: "poi", poi_category: ["viewpoint", "tourist attraction"], place_formatted: "Page, Arizona 86040, United States" },
      { name: "100 Main St", mapbox_id: "a1", feature_type: "address", place_formatted: "Page, Arizona" },
      { name: "Horseshoe Bend Trail", mapbox_id: "h2", feature_type: "poi", place_formatted: "Page, Arizona" },
    ],
  };
  const calls = (f: ReturnType<typeof vi.fn>) => f.mock.calls as unknown as [string][];

  it("asks Search Box suggest with the session, proximity and POI-inclusive types", async () => {
    const f = vi.fn(async () => json(suggestBody));
    await searchPlaces("Horseshoe Bend", { proximity: { lat: 36.9, lng: -111.5 }, sessionToken: SESSION }, f as unknown as typeof fetch);
    const url = new URL(calls(f)[0][0]);
    expect(url.pathname).toBe("/search/searchbox/v1/suggest");
    expect(url.searchParams.get("q")).toBe("Horseshoe Bend");
    expect(url.searchParams.get("session_token")).toBe(SESSION);
    expect(url.searchParams.get("limit")).toBe("5");
    expect(url.searchParams.get("proximity")).toBe("-111.500000,36.900000");
    expect(url.searchParams.get("types")).toBe("poi,address,place,locality,neighborhood");
    expect(url.searchParams.get("language")).toBe("en");
    expect(url.searchParams.get("access_token")).toBe("test-token");
  });

  it("ranks points of interest first (stable) and builds name, subtitle and id", async () => {
    const f = vi.fn(async () => json(suggestBody));
    const out = await searchPlaces("horseshoe", { sessionToken: SESSION }, f as unknown as typeof fetch);
    expect(out.map((s) => s.name)).toEqual(["Horseshoe Bend", "Horseshoe Bend Trail", "Page", "100 Main St"]);
    expect(out[0]).toEqual({ name: "Horseshoe Bend", subtitle: "viewpoint · Page, Arizona 86040, United States", mapboxId: "h1" });
    expect(out[1].subtitle).toBe("Page, Arizona");
    expect(out.every((s) => s.lat === undefined)).toBe(true);
  });

  it("skips malformed suggestions", async () => {
    const f = vi.fn(async () => json({ suggestions: [null, { name: "x" }, { mapbox_id: "y" }, { name: "ok", mapbox_id: "z", feature_type: "poi" }] }));
    expect(await searchPlaces("zz", { sessionToken: SESSION }, f as unknown as typeof fetch)).toEqual([{ name: "ok", mapboxId: "z" }]);
  });

  it("serves a repeated search from memory", async () => {
    const f = vi.fn(async () => json(suggestBody));
    await searchPlaces("Horseshoe", { sessionToken: SESSION }, f as unknown as typeof fetch);
    await searchPlaces("horseshoe", { sessionToken: "22222222-2222-4222-8222-222222222222" }, f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does not remember fallback results, so landmarks return as soon as suggest recovers", async () => {
    let down = true;
    const f = vi.fn(async (url: string) =>
      url.includes("/searchbox/")
        ? down ? json({}, 429) : json(suggestBody)
        : json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "Addr" } }] }),
    );
    expect((await searchPlaces("horseshoe", { sessionToken: SESSION }, f as unknown as typeof fetch))[0].name).toBe("Addr");
    down = false;
    expect((await searchPlaces("horseshoe", { sessionToken: SESSION }, f as unknown as typeof fetch))[0].name).toBe("Horseshoe Bend");
  });

  it("falls back to the v6 geocoder, with coordinates, when suggest is not ok", async () => {
    const f = vi.fn(async (url: string) =>
      url.includes("/searchbox/") ? json({ message: "nope" }, 500) : json({ features: [{ geometry: { coordinates: [-119.79, 36.74] }, properties: { full_address: "1 Fresno St" } }] }),
    );
    const out = await searchPlaces("Fresno", { sessionToken: SESSION }, f as unknown as typeof fetch);
    expect(out).toEqual([{ name: "1 Fresno St", lat: 36.74, lng: -119.79 }]);
    expect(calls(f)[1][0]).toContain("/search/geocode/v6/forward");
  });

  it("falls back when suggest is unreachable or has a bad payload, and fails only if the fallback fails too", async () => {
    const v6 = json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "A" } }] });
    const down = vi.fn(async (url: string) => {
      if (url.includes("/searchbox/")) throw new Error("offline");
      return v6.clone();
    });
    expect(await searchPlaces("aa", { sessionToken: SESSION }, down as unknown as typeof fetch)).toHaveLength(1);
    clearMapboxCaches();
    const bad = vi.fn(async (url: string) => (url.includes("/searchbox/") ? json({ suggestions: "x" }) : v6.clone()));
    expect(await searchPlaces("bb", { sessionToken: SESSION }, bad as unknown as typeof fetch)).toHaveLength(1);
    clearMapboxCaches();
    const allDown = vi.fn(async () => json({}, 500));
    await expect(searchPlaces("cc", { sessionToken: SESSION }, allDown as unknown as typeof fetch)).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it("returns canned landmarks in fake mode", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    const f = vi.fn();
    const out = await searchPlaces("Horseshoe Bend", { sessionToken: SESSION }, f as unknown as typeof fetch);
    expect(out[0]).toMatchObject({ name: "Horseshoe Bend", mapboxId: expect.any(String) });
    expect(out.at(-1)).toMatchObject({ name: "Horseshoe Bend (fake)", lat: expect.any(Number) });
    expect(f).not.toHaveBeenCalled();
    const place = await retrievePlace(out[0].mapboxId!, SESSION, f as unknown as typeof fetch);
    expect(place).toEqual({ name: "Horseshoe Bend, Page, Arizona", lat: 36.8791, lng: -111.51 });
    expect(await retrievePlace(out[0].mapboxId!, SESSION, f as unknown as typeof fetch)).toEqual(place);
  });

  it("retrieves coordinates and a full name for a picked suggestion", async () => {
    const f = vi.fn(async () =>
      json({ features: [{ geometry: { coordinates: [-111.51, 36.879] }, properties: { name: "Horseshoe Bend", place_formatted: "Page, Arizona 86040, United States", feature_type: "poi" } }] }),
    );
    const place = await retrievePlace("h1", SESSION, f as unknown as typeof fetch);
    expect(place).toEqual({ name: "Horseshoe Bend, Page, Arizona 86040, United States", lat: 36.879, lng: -111.51 });
    const url = new URL(calls(f)[0][0]);
    expect(url.pathname).toBe("/search/searchbox/v1/retrieve/h1");
    expect(url.searchParams.get("session_token")).toBe(SESSION);
    await retrievePlace("h1", SESSION, f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("clamps long names and turns failures and bad payloads into service errors", async () => {
    const long = vi.fn(async () => json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "x".repeat(300) } }] }));
    expect((await retrievePlace("long", SESSION, long as unknown as typeof fetch)).name).toHaveLength(200);
    for (const [id, res] of [["a", json({}, 404)], ["b", json({ features: [] })], ["c", json({ features: [{ geometry: {}, properties: { name: "n" } }] })]] as const) {
      const f = vi.fn(async () => res);
      await expect(retrievePlace(id, SESSION, f as unknown as typeof fetch)).rejects.toBeInstanceOf(ExternalServiceError);
    }
    const down = vi.fn(async () => { throw new Error("offline"); });
    await expect(retrievePlace("d", SESSION, down as unknown as typeof fetch)).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it("encodes the id into the path", async () => {
    const f = vi.fn(async () => json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "n" } }] }));
    await retrievePlace("a/b c", SESSION, f as unknown as typeof fetch);
    expect(new URL(calls(f)[0][0]).pathname).toBe("/search/searchbox/v1/retrieve/a%2Fb%20c");
  });
});

describe("mapbox malformed upstream data", () => {
  beforeEach(() => {
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    delete process.env.MAPBOX_TOKEN;
  });
  const stops: [number, number][] = [[-1, -1], [-2, -2]];
  const withLegs = (legs: unknown) => ({ code: "Ok", routes: [{ geometry: { coordinates: [[0, 0], [1, 1]] }, legs, distance: 1, duration: 1 }] });

  it("rejects directions with bad legs as an ExternalServiceError", async () => {
    for (const legs of [[null], [{}], [{ distance: "a", duration: 1 }]]) {
      await expect(getDirections(stops, async () => json(withLegs(legs)))).rejects.toThrow(ExternalServiceError);
    }
  });
  it("skips geocode features with a non-string name or out-of-range coordinates", async () => {
    const features = [
      { geometry: { coordinates: [999, -999] }, properties: { full_address: "Far" } },
      { geometry: { coordinates: [-100, 40] }, properties: { full_address: 5, name: 7 } },
      { geometry: { coordinates: [-101, 41] }, properties: { full_address: "Good" } },
    ];
    const out = await geocode("x", {}, async () => json({ features }));
    expect(out.map((p) => p.name)).toEqual(["x", "Good"]);
  });
  it("rejects a matrix with negative durations", async () => {
    await expect(getDurationMatrix(stops, async () => json({ code: "Ok", durations: [[0, -5], [3, 0]] }))).rejects.toThrow(ExternalServiceError);
  });
  it("does not name the missing token in the message sent to clients", async () => {
    delete process.env.MAPBOX_TOKEN;
    const err = await getDirections(stops, async () => json({})).catch((e) => e);
    expect(err).toBeInstanceOf(ExternalServiceError);
    expect(err.message).toBe("Service temporarily unavailable");
    expect(err.message).not.toMatch(/MAPBOX/);
  });

  describe("upstream name hygiene and field types", () => {
    it("strips forbidden characters from geocode, suggest and retrieve names", async () => {
      const f = (n: string) => ({ geometry: { coordinates: [-119, 37] }, properties: { name: n, full_address: n } });
      expect((await geocode("x", {}, vi.fn(async () => json({ features: [f("Bad\u202E\tName")] }))))[0].name).toBe("Bad Name");
      const suggest = vi.fn(async () => json({ suggestions: [{ name: "Vista\u0000\u2066 Point", mapbox_id: "id1" }] }));
      expect((await searchPlaces("v", { sessionToken: "s" }, suggest))[0].name).toBe("Vista Point");
      const retrieve = vi.fn(async () => json({ features: [{ geometry: { coordinates: [-119, 37] }, properties: { name: "Pt\u202E", place_formatted: "CA\n" } }] }));
      expect((await retrievePlace("id1", "s", retrieve)).name).toBe("Pt, CA");
    });
    it("does not leave half a surrogate pair when clamping", async () => {
      const long = "a".repeat(199) + "😀";
      const retrieve = vi.fn(async () => json({ features: [{ geometry: { coordinates: [-119, 37] }, properties: { name: long } }] }));
      expect((await retrievePlace("id2", "s", retrieve)).name).toBe("a".repeat(199));
    });
    it("ignores non-string Mapbox fields in retrieve and the suggest subtitle, and limits the subtitle", async () => {
      const retrieve = vi.fn(async () => json({ features: [{ geometry: { coordinates: [-119, 37] }, properties: { name: { x: 1 }, place_formatted: 5 } }] }));
      const name = (await retrievePlace("id3", "s", retrieve)).name;
      expect(name).toBeTruthy();
      expect(name).not.toContain("object");
      const suggest = vi.fn(async () => json({ suggestions: [
        { name: "A", mapbox_id: "1", poi_category: [7], place_formatted: { y: 1 } },
        { name: "B", mapbox_id: "2", poi_category: ["park"], place_formatted: "z".repeat(500) },
      ] }));
      const r = await searchPlaces("q", { sessionToken: "s" }, suggest);
      expect(r[0].subtitle).toBeUndefined();
      expect(r[1].subtitle!.length).toBeLessThanOrEqual(120);
    });
  });
});

describe("locateArea", () => {
  beforeEach(() => {
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    delete process.env.MAPBOX_TOKEN;
  });

  it("prefers a city, returns its box, and caches the answer", async () => {
    const fetchImpl = vi.fn(async () => json({ features: [{ geometry: { coordinates: [-118.24, 34.05] }, bbox: [-118.67, 33.7, -118.15, 34.34], properties: {} }] }));
    expect(await locateArea("LA", fetchImpl)).toEqual({ lng: -118.24, lat: 34.05, bbox: [-118.67, 33.7, -118.15, 34.34] });
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.searchParams.get("types")).toBe("place,locality,neighborhood");
    await locateArea("la", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back to regions, ignores a bad box, and returns null when nothing matches", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (u: unknown) => {
      const url = new URL(String(u));
      calls.push(url.searchParams.get("types")!);
      return json(url.searchParams.get("types")!.startsWith("place")
        ? { features: [] }
        : { features: [{ geometry: { coordinates: [-119.5, 37.8] }, bbox: [10, 10, 5, 5], properties: {} }] });
    });
    expect(await locateArea("Yosemite", fetchImpl)).toEqual({ lng: -119.5, lat: 37.8 });
    expect(calls).toEqual(["place,locality,neighborhood", "district,region,country"]);
    clearMapboxCaches();
    expect(await locateArea("qqqq", vi.fn(async () => json({ features: [] })))).toBeNull();
  });

  it("raises ExternalServiceError when the service fails", async () => {
    await expect(locateArea("LA", vi.fn(async () => json({}, 500)))).rejects.toBeInstanceOf(ExternalServiceError);
  });
});

describe("locateLandmark", () => {
  beforeEach(() => {
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    delete process.env.MAPBOX_TOKEN;
  });

  const suggest = (suggestions: unknown[]) =>
    vi.fn(async (u: unknown) =>
      String(u).includes("/suggest")
        ? json({ suggestions })
        : json({ features: [{ geometry: { coordinates: [-109.59, 38.73] }, properties: { name: "Arches National Park", place_formatted: "Utah, United States", feature_type: "poi" } }] }),
    );

  it("returns a park the name matches, with coordinates from retrieve, and caches it", async () => {
    const fetchImpl = suggest([{ name: "Arches National Park", mapbox_id: "m1", feature_type: "poi", poi_category: ["national park"], place_formatted: "Utah" }]);
    expect(await locateLandmark("arches national park", fetchImpl)).toEqual({ name: "Arches National Park, Utah, United States", lat: 38.73, lng: -109.59 });
    await locateLandmark("Arches National Park", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("ignores towns, unrelated businesses and names that do not match", async () => {
    expect(await locateLandmark("Utah", suggest([{ name: "Utah", mapbox_id: "m2", feature_type: "region", place_formatted: "United States" }]))).toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Test", suggest([{ name: "Test Kitchen", mapbox_id: "m3", feature_type: "poi", poi_category: ["restaurant"], place_formatted: "Chicago" }]))).toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Paris weekend", suggest([{ name: "Eiffel Tower", mapbox_id: "m4", feature_type: "poi", poi_category: ["monument"], place_formatted: "Paris" }]))).toBeNull();
  });

  const poi = (name: string, category: string, id = "m9") => ({ name, mapbox_id: id, feature_type: "poi", poi_category: [category], place_formatted: "Somewhere" });

  it.each([
    ["LA", poi("Lake Tahoe", "lake")],
    ["Utah", poi("Utah Lake State Park", "state park")],
    ["Park", poi("Central Park", "park")],
    ["Paris weekend", poi("Paris", "restaurant")],
    ["La", poi("La Brea Tar Pits", "landmark")],
  ])("never lets %j match an unrelated place", async (query, suggestion) => {
    const fetchImpl = suggest([suggestion]);
    expect(await locateLandmark(query, fetchImpl)).toBeNull();
  });

  it("returns null without any upstream call for a name with nothing to compare", async () => {
    const fetchImpl = suggest([poi("Anything", "park")]);
    for (const q of ["東京", "!!", "  ", "ab"]) expect(await locateLandmark(q, fetchImpl)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a short park name that a full park name starts with, and a longer trip name around a landmark", async () => {
    expect(await locateLandmark("Yosemite", suggest([poi("Yosemite National Park", "national park")]))).not.toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Horseshoe Bend sunrise", suggest([poi("Horseshoe Bend", "viewpoint")]))).not.toBeNull();
  });

  it("does not match a bare park suffix or a one-word kind of place", async () => {
    expect(await locateLandmark("Phoenix", suggest([poi("Phoenix Park", "park")]))).toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Beach", suggest([poi("Beach", "beach")]))).toBeNull();
  });

  it("finds memorials, preserves, Mt. abbreviations and accented names", async () => {
    expect(await locateLandmark("Katmai", suggest([poi("Katmai National Preserve", "preserve")]))).not.toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Gettysburg", suggest([poi("Gettysburg National Memorial", "memorial")]))).not.toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Mt. Rainier", suggest([poi("Mount Rainier National Park", "national park")]))).not.toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Mount Rainier", suggest([poi("Mt Rainier National Park", "national park")]))).not.toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Yosemité", suggest([poi("Yosemite National Park", "national park")]))).not.toBeNull();
  });

  it("does not take a car park or garden centre for a landmark", async () => {
    expect(await locateLandmark("Rose Garden", suggest([poi("Rose Garden", "garden center")]))).toBeNull();
    clearMapboxCaches();
    expect(await locateLandmark("Arches", suggest([poi("Arches", "parking")]))).toBeNull();
  });

  it("does not remember 'none' when Search Box was down and the fallback geocoder answered", async () => {
    let down = true;
    const fetchImpl = vi.fn(async (u: unknown) => {
      const url = String(u);
      if (url.includes("/suggest")) return down ? json({}, 500) : json({ suggestions: [poi("Arches National Park", "national park")] });
      if (url.includes("/retrieve")) return json({ features: [{ geometry: { coordinates: [-109.59, 38.73] }, properties: { name: "Arches National Park", place_formatted: "Utah", feature_type: "poi" } }] });
      return json({ features: [{ geometry: { coordinates: [-109.5, 38.7] }, properties: { name: "Moab", place_formatted: "Utah" } }] });
    });
    expect(await locateLandmark("Arches National Park", fetchImpl)).toBeNull();
    down = false;
    expect(await locateLandmark("Arches National Park", fetchImpl)).not.toBeNull();
  });
});

describe("mapbox budgets", () => {
  const used = async (product: string) => (await getBudgetUsage()).find((u) => u.product === product)!.used;
  beforeEach(async () => {
    await resetDb();
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.MAPBOX_TOKEN;
    delete process.env.EXTERNAL_APIS_FAKE;
  });

  it("a cached directions call does not spend budget", async () => {
    const fetchImpl = vi.fn(async () => json(okRoute));
    const stops: [number, number][] = [[-5, -5], [-6, -6]];
    await getDirections(stops, fetchImpl);
    await getDirections(stops, fetchImpl);
    expect(await used("mapbox-directions")).toBe(1);
  });

  it("matrix with 25 stops spends 625 units", async () => {
    const coords = Array.from({ length: 25 }, (_, i) => [i, i] as [number, number]);
    const durations = coords.map(() => coords.map(() => 1));
    await getDurationMatrix(coords, vi.fn(async () => json({ code: "Ok", durations })));
    expect(await used("mapbox-matrix")).toBe(625);
  });

  it("every geocoding call spends one geocoding unit", async () => {
    const feat = { features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "A" } }] };
    await geocode("a place", {}, vi.fn(async () => json(feat)));
    await reverseGeocode({ lat: 1, lng: 2 }, vi.fn(async () => json(feat)));
    await retrievePlace("id1", "s", vi.fn(async () => json(feat)));
    await searchPlaces("somewhere", { sessionToken: "s" }, vi.fn(async () => json({ suggestions: [] })));
    await locateArea("somewhere", vi.fn(async () => json(feat)));
    expect(await used("mapbox-geocoding")).toBe(5);
  });

  it("a refused budget throws a 429 HttpError, not ExternalServiceError", async () => {
    await prisma.rateLimitCounter.create({
      data: { key: `budget:mapbox-directions:${monthKey(Date.now())}`, count: budgetCap("mapbox-directions")!, resetAt: monthEnd(Date.now()) },
    });
    const fetchImpl = vi.fn(async () => json(okRoute));
    const err = await getDirections([[-7, -7], [-8, -8]], fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(ExternalServiceError);
    expect(err.status).toBe(429);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("store outage refuses with 503", async () => {
    vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("db down"));
    const fetchImpl = vi.fn(async () => json(okRoute));
    await expect(getDirections([[-9, -9], [-10, -10]], fetchImpl)).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fake external mode spends nothing", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    await getDirections([[0, 0], [1, 1]]);
    await getDurationMatrix([[0, 0], [1, 1]]);
    await geocode("a place");
    expect(await used("mapbox-directions")).toBe(0);
    expect(await used("mapbox-matrix")).toBe(0);
    expect(await used("mapbox-geocoding")).toBe(0);
  });
});

describe("getWalkingTrail", () => {
  const used = async (product: string) => (await getBudgetUsage()).find((u) => u.product === product)!.used;
  const walk = (distance: number) => ({ code: "Ok", routes: [{ geometry: { coordinates: [[-119.1, 37.1], [-119.11, 37.11]] }, distance, duration: 600, legs: [] }] });
  const from: [number, number] = [-119.1, 37.1];
  const to: [number, number] = [-119.11, 37.11];
  beforeEach(async () => {
    await resetDb();
    process.env.MAPBOX_TOKEN = "test-token";
    delete process.env.EXTERNAL_APIS_FAKE;
    clearMapboxCaches();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.MAPBOX_TOKEN;
    delete process.env.EXTERNAL_APIS_FAKE;
  });

  it("returns the walking geometry and distance, counts one directions unit, and caches", async () => {
    const fetchImpl = vi.fn(async () => json(walk(1200)));
    const r = await getWalkingTrail(from, to, fetchImpl);
    expect(r).toEqual({ geometry: [[-119.1, 37.1], [-119.11, 37.11]], distanceMeters: 1200 });
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname).toContain("/directions/v5/mapbox/walking/");
    expect(url.searchParams.get("geometries")).toBe("geojson");
    expect(url.searchParams.get("overview")).toBe("full");
    expect(await used("mapbox-directions")).toBe(1);
    expect(await getWalkingTrail(from, to, fetchImpl)).toEqual(r);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await used("mapbox-directions")).toBe(1);
  });

  it.each([
    ["NoRoute", { code: "NoRoute", routes: [] }, 200],
    ["NoRoute sent as a 422", { code: "NoRoute" }, 422],
    ["a walk over 5 km", walk(6000), 200],
  ])("says there is no known walk for %s, and caches that (T20.02-2)", async (_n, body, status) => {
    const fetchImpl = vi.fn(async () => json(body, status));
    expect(await getWalkingTrail(from, to, fetchImpl)).toEqual({ noRoute: true });
    expect(await getWalkingTrail(from, to, fetchImpl)).toEqual({ noRoute: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["NoSegment", 422],
    ["NoSegment", 200],
    ["InvalidInput", 422],
  ])("takes a %s answer (%i) as final: it cannot tell, and is not asked or charged again (T20.02-1)", async (code, status) => {
    const user = await prisma.user.create({ data: { email: "segment@example.com", passwordHash: "x" } });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const fetchImpl = vi.fn(async () => json({ code, routes: [] }, status));
    for (let i = 0; i < 3; i++) {
      clock.mockReturnValue(start + i * 4 * 60_000);
      expect(await getWalkingTrail(from, to, fetchImpl, { payer: { userId: user.id, address: null } })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await used("mapbox-directions")).toBe(1);
  });

  it.each([
    ["429", { message: "Too Many Requests" }, 429],
    ["429 carrying a final code", { code: "NoSegment" }, 429],
    ["500 carrying a final code", { code: "NoRoute" }, 500],
    ["503", {}, 503],
    ["401", { message: "Not Authorized - Invalid Token" }, 401],
    ["403", { message: "Forbidden" }, 403],
    ["404 ProfileNotFound", { code: "ProfileNotFound" }, 404],
  ])("keeps a %s retryable", async (_n, body, status) => {
    await expect(getWalkingTrail(from, to, vi.fn(async () => json(body, status)))).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it("cannot tell when a long route does not reach the stop", async () => {
    const far = { code: "Ok", routes: [{ geometry: { coordinates: [from, [to[0], to[1] - 0.0018]] }, distance: 6000 }] };
    expect(await getWalkingTrail(from, to, vi.fn(async () => json(far)))).toBeNull();
  });

  it("throws ExternalServiceError on a server error, without leaking the token", async () => {
    const err = await getWalkingTrail(from, to, vi.fn(async () => json({}, 500))).catch((e) => e);
    expect(err).toBeInstanceOf(ExternalServiceError);
    expect(String(err.message)).not.toContain("test-token");
  });

  it("propagates a refused budget and does not fetch", async () => {
    await prisma.rateLimitCounter.create({
      data: { key: `budget:mapbox-directions:${monthKey(Date.now())}`, count: budgetCap("mapbox-directions")!, resetAt: monthEnd(Date.now()) },
    });
    const fetchImpl = vi.fn(async () => json(walk(100)));
    const err = await getWalkingTrail(from, to, fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(429);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  const line = (start: [number, number], end: [number, number]) =>
    ({ code: "Ok", routes: [{ geometry: { coordinates: [start, [-119.105, 37.105], end] }, distance: 1200, duration: 600, legs: [] }] });
  // 0.0009 degrees of latitude is about 100 m; 0.0018 is about 200 m.
  const DEG_100M = 0.0009;

  it("keeps a line whose ends are 100 m from the requested points", async () => {
    const r = await getWalkingTrail(from, to, vi.fn(async () => json(line([from[0], from[1] + DEG_100M], [to[0], to[1] - DEG_100M]))));
    expect(r).not.toBeNull();
  });

  it.each([
    ["start", [from[0], from[1] + 2 * DEG_100M], to],
    ["finish", from, [to[0], to[1] - 2 * DEG_100M]],
  ] as const)("returns null when the %s is 200 m off, and caches that", async (_n, start, end) => {
    const fetchImpl = vi.fn(async () => json(line(start as [number, number], end as [number, number])));
    expect(await getWalkingTrail(from, to, fetchImpl)).toBeNull();
    expect(await getWalkingTrail(from, to, fetchImpl)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("exports the snap limit as 150 m", () => {
    expect(WALK_SNAP_MAX_M).toBe(150);
  });

  it("asks for from then to as lng,lat with 6 decimals", async () => {
    const fetchImpl = vi.fn(async () => json(walk(1200)));
    await getWalkingTrail(from, to, fetchImpl);
    const url = new URL((fetchImpl.mock.calls[0] as unknown as [string])[0]);
    expect(url.pathname.split("/").pop()).toBe("-119.100000,37.100000;-119.110000,37.110000");
  });

  it("propagates a 503 store outage as HttpError and does not cache it", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("db down"));
    const fetchImpl = vi.fn(async () => json(walk(1200)));
    const err = await getWalkingTrail(from, to, fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await getWalkingTrail(from, to, fetchImpl)).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", async () => json({}, 500)],
    ["bad coordinates", async () => json({ code: "Ok", routes: [{ geometry: { coordinates: [["x", 1]] }, distance: 1 }] })],
    ["a network failure", async (): Promise<Response> => { throw new TypeError("fetch failed"); }],
  ])("remembers %s for a few minutes, so retries spend nothing, then asks again (F21-19)", async (_n, answer) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const failing = vi.fn(answer);
    await expect(getWalkingTrail(from, to, failing)).rejects.toBeInstanceOf(ExternalServiceError);
    const ok = vi.fn(async () => json(walk(1200)));
    clock.mockReturnValue(start + 2 * 60_000);
    await expect(getWalkingTrail(from, to, ok)).rejects.toBeInstanceOf(ExternalServiceError);
    expect(ok).not.toHaveBeenCalled();
    expect(await used("mapbox-directions")).toBe(1);
    clock.mockReturnValue(start + 4 * 60_000);
    expect(await getWalkingTrail(from, to, ok)).not.toBeNull();
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it("refuses a payer over their share with a 429 before any walking call, and does not remember it", async () => {
    const user = await prisma.user.create({ data: { email: "spent@example.com", passwordHash: "x" } });
    const key = `budget-user:mapbox-directions:${monthKey(Date.now())}:${user.id}`;
    await prisma.rateLimitCounter.create({ data: { key, count: budgetCap("mapbox-directions")!, resetAt: monthEnd(Date.now()) } });
    const fetchImpl = vi.fn(async () => json(walk(100)));
    await expect(getWalkingTrail(from, to, fetchImpl, { payer: { userId: user.id, address: null } })).rejects.toMatchObject({ status: 429 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await used("mapbox-directions")).toBe(0);
    expect(await getWalkingTrail(from, to, fetchImpl)).not.toBeNull();
  });

  it("charges the payer's share only when a walking call is really made (F21-19)", async () => {
    const user = await prisma.user.create({ data: { email: "walker@example.com", passwordHash: "x" } });
    const shareUsed = async () => (await prisma.rateLimitCounter.findUnique({ where: { key: `budget-user:mapbox-directions:${monthKey(Date.now())}:${user.id}` } }))?.count ?? 0;
    const failing = vi.fn(async () => json({}, 500));
    for (let i = 0; i < 3; i++) await expect(getWalkingTrail(from, to, failing, { payer: { userId: user.id, address: null } })).rejects.toBeInstanceOf(ExternalServiceError);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await shareUsed()).toBe(1);
    const ok = vi.fn(async () => json(walk(1200)));
    const other: [number, number] = [-119.2, 37.2];
    await getWalkingTrail(other, to, ok, { payer: { userId: user.id, address: null } });
    await getWalkingTrail(other, to, ok, { payer: { userId: user.id, address: null } });
    expect(await shareUsed()).toBe(2);
  });

  it("returns null in fake mode without spending", async () => {
    process.env.EXTERNAL_APIS_FAKE = "1";
    expect(await getWalkingTrail(from, to)).toBeNull();
    expect(await used("mapbox-directions")).toBe(0);
  });
});
