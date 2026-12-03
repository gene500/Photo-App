import { describe, expect, it } from "vitest";
import fixture from "./fixtures/overpass-arches-road-end.json";
import type { LngLat } from "@/lib/types";
import { haversineMeters } from "@/lib/geo";
import { chooseRoadEnd, nearestRoadDistanceM, parseRoadEnd, roadEndQuery, ROAD_NEAR_M, ROAD_SEARCH_M, type RoadData } from "./road-end";
import { capTrail } from "./road-end-lookup";

const STOP = { lat: 38.7436, lng: -109.4993 };
const M_LAT = 1 / 111_320;
const mLng = (lat: number) => 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
const dist = (a: LngLat, b: { lat: number; lng: number }) => haversineMeters({ lat: a[1], lng: a[0] }, b);
/** An east-west road `m` metres north (+) or south (-) of the stop, 4 km long, with vertices every 500 m. */
const roadAt = (m: number, at = STOP): LngLat[] => Array.from({ length: 17 }, (_, i): LngLat => [at.lng + (i - 8) * 500 * mLng(at.lat), at.lat + m * M_LAT]);
const trailTo = (m: number, at = STOP): LngLat[] => Array.from({ length: 11 }, (_, i): LngLat => [at.lng, at.lat + (m * M_LAT * (10 - i)) / 10]);

describe("constants", () => {
  it("has the spec values", () => {
    expect(ROAD_NEAR_M).toBe(100);
    expect(ROAD_SEARCH_M).toBe(5000);
  });
});

describe("roadEndQuery", () => {
  const q = roadEndQuery(STOP.lat, STOP.lng, 5000);
  it("is a boxed, size-capped query for drivable highways", () => {
    expect(q).toContain("[timeout:10]");
    expect(q).toContain("maxsize");
    expect(q).not.toContain("around:");
    const roadRegex = q.match(/"highway"~"\^\(([^)]*)\)\$"/g) ?? [];
    expect(roadRegex.length).toBeGreaterThanOrEqual(2);
    const roads = roadRegex.find((r) => r.includes("secondary"))!;
    expect(roads).toBeDefined();
    expect(roads).not.toContain("driveway");
    expect(roads).not.toContain("track");
    expect(roads).toContain("residential");
  });
  it("also asks for walkable ways", () => {
    expect(q).toContain("path|footway|track|steps|bridleway");
    expect(q).toContain("out tags geom");
  });
});

describe("roadEndQuery input", () => {
  it("throws on non-finite coordinates", () => {
    expect(() => roadEndQuery(NaN, STOP.lng, 5000)).toThrow(/finite/);
    expect(() => roadEndQuery(STOP.lat, Infinity, 5000)).toThrow(/finite/);
  });
});

describe("parseRoadEnd", () => {
  const data = parseRoadEnd(fixture)!;
  it("splits roads from trails and drops driveways and private roads", () => {
    expect(data.roads).toHaveLength(1);
    expect(data.trails).toHaveLength(1);
    expect(data.roads[0]).toHaveLength(9);
    expect(data.trails[0]).toHaveLength(11);
  });
  it("returns null when there is no element list", () => {
    expect(parseRoadEnd({})).toBeNull();
    expect(parseRoadEnd(null)).toBeNull();
  });
  it("drops short ways and out-of-range points", () => {
    const g = (...p: [number, number][]) => p.map(([lat, lon]) => ({ lat, lon }));
    const out = parseRoadEnd({
      elements: [
        { type: "way", tags: { highway: "secondary" }, geometry: g([1, 2]) },
        { type: "way", tags: { highway: "secondary" }, geometry: g([1, 2], [95, 2], [1, 200]) },
        { type: "way", tags: { highway: "secondary" }, geometry: g([1, 2], [95, 2], [1.001, 2]) },
        { type: "way", tags: { highway: "path" }, geometry: g([1, 2], [1.001, 2]) },
        { type: "way", tags: { highway: "residential", motor_vehicle: "no" }, geometry: g([1, 2], [1.001, 2]) },
        { type: "way", tags: { highway: "service", service: "parking_aisle" }, geometry: g([1, 2], [1.001, 2]) },
        { type: "way", tags: { highway: "track", name: "Hole Road" }, geometry: g([1, 2], [1.001, 2]) },
      ],
    })!;
    expect(out.roads).toEqual([[[2, 1], [2, 1.001]]]);
    expect(out.trails).toEqual([[[2, 1], [2, 1.001]]]);
  });
});

describe("nearestRoadDistanceM", () => {
  it("is Infinity with no roads and the distance to the nearest segment otherwise", () => {
    expect(nearestRoadDistanceM([], STOP)).toBe(Infinity);
    expect(nearestRoadDistanceM([roadAt(-250)], STOP)).toBeCloseTo(250, 0);
  });
});

describe("chooseRoadEnd", () => {
  it("finds the road end and trail on the Arches fixture", () => {
    const data = parseRoadEnd(fixture)!;
    const c = chooseRoadEnd(data, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    const meet = data.trails[0][0];
    expect(dist(c.point, { lat: meet[1], lng: meet[0] })).toBeLessThan(25);
    expect(c.trail).not.toBeNull();
    expect(dist(c.trail![0], { lat: c.point[1], lng: c.point[0] })).toBeLessThan(1);
    expect(dist(c.trail![c.trail!.length - 1], STOP)).toBeLessThan(5);
    expect(c.walkMeters).toBeGreaterThanOrEqual(1000);
    expect(c.walkMeters).toBeLessThanOrEqual(1300);
    expect(c.walkMeters % 10).toBe(0);
  });
  it("treats 99 m from a road as near-road and 101 m as a road end", () => {
    const near: RoadData = { roads: [roadAt(-99)], trails: [] };
    const far: RoadData = { roads: [roadAt(-101)], trails: [] };
    expect(nearestRoadDistanceM(near.roads, STOP)).toBeLessThanOrEqual(100);
    expect(nearestRoadDistanceM(far.roads, STOP)).toBeGreaterThan(100);
    expect(chooseRoadEnd(near, STOP)).toEqual({ kind: "near-road" });
    expect(chooseRoadEnd(far, STOP).kind).toBe("road-end");
  });
  it("falls back to the nearest point on the nearest road when no trail connects", () => {
    const road = roadAt(-3000);
    const c = chooseRoadEnd({ roads: [road], trails: [] }, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.trail).toBeNull();
    expect(Math.abs(c.point[1] - road[0][1]) / M_LAT).toBeLessThan(1);
    expect(Math.abs(c.point[0] - STOP.lng) / mLng(STOP.lat)).toBeLessThan(1);
    expect(c.walkMeters).toBeGreaterThan(2950);
    expect(c.walkMeters).toBeLessThan(3050);
    expect(c.walkMeters % 10).toBe(0);
  });
  it("falls back to a straight road end when the trail walk is over 5000 m", () => {
    const k = 3000 * mLng(STOP.lat);
    const d = 3000 * M_LAT;
    const detour: LngLat[] = [[STOP.lng, STOP.lat], [STOP.lng + k, STOP.lat], [STOP.lng + k, STOP.lat - d], [STOP.lng + 2 * k, STOP.lat - d]];
    const c = chooseRoadEnd({ roads: [roadAt(-3000)], trails: [detour] }, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind === "road-end") expect(c.trail).toBeNull();
  });
  it("returns none with no roads, or when the nearest road is beyond 5000 m", () => {
    expect(chooseRoadEnd({ roads: [], trails: [] }, STOP)).toEqual({ kind: "none" });
    expect(chooseRoadEnd({ roads: [roadAt(-5200)], trails: [trailTo(-5200)] }, STOP)).toEqual({ kind: "none" });
  });
  it("picks the nearest road that has a trail to the stop, not the nearest by straight line", () => {
    const nearer = roadAt(500);
    const farther = roadAt(-1500);
    const c = chooseRoadEnd({ roads: [nearer, farther], trails: [trailTo(-1500)] }, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.trail).not.toBeNull();
    expect(c.point[1]).toBeCloseTo(farther[0][1], 4);
    expect(c.walkMeters).toBeGreaterThan(1450);
    expect(c.walkMeters).toBeLessThan(1550);
  });
  it("ends the trail at the stop when the trail node is 100 m short of it", () => {
    const trail = Array.from({ length: 10 }, (_, i): LngLat => [STOP.lng, STOP.lat - (1500 - (i * 1400) / 9) * M_LAT]);
    const c = chooseRoadEnd({ roads: [roadAt(-1500)], trails: [trail] }, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.trail).not.toBeNull();
    const last = c.trail![c.trail!.length - 1];
    expect(dist(last, STOP)).toBeLessThan(1);
    expect(dist(trail[trail.length - 1], STOP)).toBeGreaterThan(90);
    expect(c.walkMeters).toBeGreaterThan(1480);
    expect(c.walkMeters).toBeLessThan(1520);
  });
  it("snaps a trail that meets the road mid-segment", () => {
    const road: LngLat[] = [[STOP.lng - 2000 * mLng(STOP.lat), STOP.lat - 1500 * M_LAT], [STOP.lng + 2000 * mLng(STOP.lat), STOP.lat - 1500 * M_LAT]];
    const c = chooseRoadEnd({ roads: [road], trails: [trailTo(-1500)] }, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.trail).not.toBeNull();
    expect(Math.abs(c.point[1] - road[0][1]) / M_LAT).toBeLessThan(1);
    expect(Math.abs(c.point[0] - STOP.lng) / mLng(STOP.lat)).toBeLessThanOrEqual(25);
    expect(dist(c.trail![c.trail!.length - 1], STOP)).toBeLessThan(5);
    expect(c.walkMeters).toBeGreaterThan(1450);
    expect(c.walkMeters).toBeLessThan(1560);
  });
});

/** One two-point way with these tags, as Overpass prints it. */
const way = (tags: Record<string, string>) => ({ type: "way", tags, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] });
/** Where a road with these tags lands: a parking candidate, a road a car only passes along, or not a road at all. */
const classify = (tags: Record<string, string>): "park" | "through" | "dropped" => {
  const d = parseRoadEnd({ elements: [way({ highway: "unclassified", ...tags })] })!;
  return d.roads.length ? "park" : d.through?.length ? "through" : "dropped";
};

describe("road tag rules: tunnels, covered roads and bridges (T20.02-3)", () => {
  it.each<[Record<string, string>, "park" | "through" | "dropped"]>([
    [{}, "park"],
    [{ tunnel: "no" }, "park"],
    [{ bridge: "no" }, "park"],
    [{ covered: "no" }, "park"],
    [{ layer: "-1" }, "park"],
    [{ tunnel: "yes" }, "dropped"],
    [{ tunnel: "yes", layer: "-1" }, "dropped"],
    [{ tunnel: "avalanche_protector" }, "dropped"],
    [{ covered: "yes" }, "dropped"],
    // A road through a building arch is at street level: still a road beside the stop, but nowhere to leave a car.
    [{ tunnel: "building_passage" }, "through"],
    [{ bridge: "yes" }, "through"],
    [{ bridge: "viaduct" }, "through"],
    [{ bridge: "yes", covered: "yes" }, "through"],
  ])("%o is %s", (tags, expected) => {
    expect(classify(tags)).toBe(expected);
  });
});

describe("road tag rules: who may drive and where a car may be left (T20.02-4)", () => {
  it.each<[Record<string, string>, "park" | "through" | "dropped"]>([
    [{ access: "yes" }, "park"],
    [{ access: "permissive" }, "park"],
    [{ access: "unknown" }, "park"],
    [{ access: "private" }, "dropped"],
    [{ access: "no" }, "dropped"],
    [{ access: "forestry" }, "dropped"],
    [{ access: "agricultural" }, "dropped"],
    [{ access: "agricultural;forestry" }, "dropped"],
    [{ access: "military" }, "dropped"],
    [{ access: "permit" }, "dropped"],
    [{ access: "delivery" }, "dropped"],
    [{ vehicle: "no" }, "dropped"],
    [{ vehicle: "private" }, "dropped"],
    [{ motor_vehicle: "no" }, "dropped"],
    [{ motor_vehicle: "private" }, "dropped"],
    [{ motor_vehicle: "forestry" }, "dropped"],
    [{ motorcar: "no" }, "dropped"],
    [{ motorcar: "private" }, "dropped"],
    // The more specific key wins: access < vehicle < motor_vehicle < motorcar.
    [{ access: "no", motor_vehicle: "yes" }, "park"],
    [{ access: "private", motorcar: "permissive" }, "park"],
    [{ vehicle: "no", motor_vehicle: "yes" }, "park"],
    [{ motor_vehicle: "no", motorcar: "yes" }, "park"],
    [{ access: "yes", motor_vehicle: "no" }, "dropped"],
    [{ motor_vehicle: "yes", motorcar: "no" }, "dropped"],
    // Drivable only to reach a place on it: counts as a road, never picked to park on.
    [{ access: "destination" }, "through"],
    [{ motor_vehicle: "destination" }, "through"],
    [{ access: "customers" }, "through"],
    [{ access: "no", motor_vehicle: "destination" }, "through"],
    // No stopping.
    [{ highway: "motorway" }, "through"],
    [{ highway: "motorway_link" }, "through"],
    [{ highway: "trunk_link" }, "through"],
    [{ highway: "trunk", motorroad: "yes" }, "through"],
    [{ highway: "trunk", expressway: "yes" }, "through"],
    [{ highway: "trunk", oneway: "yes" }, "through"],
    [{ highway: "primary", motorroad: "yes" }, "through"],
    // Ordinary roads stay, including two-way trunk roads (the only road in much of Iceland, Alaska and the rural US).
    [{ highway: "trunk" }, "park"],
    [{ highway: "primary", oneway: "yes" }, "park"],
    [{ highway: "primary_link" }, "park"],
    [{ highway: "residential" }, "park"],
    [{ highway: "service" }, "park"],
    [{ highway: "living_street" }, "park"],
  ])("%o is %s", (tags, expected) => {
    expect(classify(tags)).toBe(expected);
  });

  it("asks Overpass for every road in the box and leaves the access rules to the parser", () => {
    const q = roadEndQuery(STOP.lat, STOP.lng, 5000);
    expect(q).not.toContain('["access"');
    expect(q).not.toContain('["motor_vehicle"');
    expect(q).toContain('["service"!~');
  });
});

describe("chooseRoadEnd with roads a car must not stop on", () => {
  it("does not call a stop above a road tunnel near a road", () => {
    const data = parseRoadEnd({
      elements: [
        { type: "way", tags: { highway: "primary", tunnel: "yes", layer: "-1" }, geometry: roadAt(-30).map(([lon, lat]) => ({ lat, lon })) },
        { type: "way", tags: { highway: "residential" }, geometry: roadAt(-1500).map(([lon, lat]) => ({ lat, lon })) },
      ],
    })!;
    const c = chooseRoadEnd(data, STOP);
    expect(c.kind).toBe("road-end");
    if (c.kind === "road-end") expect(c.walkMeters).toBeCloseTo(1500, -2);
  });
  it("skips a motorway 400 m away for a road 2 km away, with or without a trail to the motorway", () => {
    for (const trails of [[], [trailTo(-400)]]) {
      const c = chooseRoadEnd({ roads: [roadAt(2000)], through: [roadAt(-400)], trails }, STOP);
      expect(c.kind).toBe("road-end");
      if (c.kind !== "road-end") continue;
      expect(c.point[1]).toBeCloseTo(STOP.lat + 2000 * M_LAT, 4);
      expect(c.trail).toBeNull();
    }
  });
  it("still treats a stop beside a bridge or other through road as near a road", () => {
    expect(chooseRoadEnd({ roads: [roadAt(2000)], through: [roadAt(-40)], trails: [] }, STOP)).toEqual({ kind: "near-road" });
    expect(chooseRoadEnd({ roads: [], through: [roadAt(-40)], trails: [] }, STOP)).toEqual({ kind: "near-road" });
  });
  it("answers none when the only roads in reach are ones a car must not stop on", () => {
    expect(chooseRoadEnd({ roads: [], through: [roadAt(-400)], trails: [trailTo(-400)] }, STOP)).toEqual({ kind: "none" });
    expect(chooseRoadEnd({ roads: [roadAt(-5200)], through: [roadAt(-400)], trails: [] }, STOP)).toEqual({ kind: "none" });
  });
});

describe("the antimeridian and the poles (T20.02-7)", () => {
  const boxes = (q: string) => [...new Set([...q.matchAll(/\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\)/g)].map((m) => m[0]))].map((b) => b.slice(1, -1).split(",").map(Number));

  it("keeps one box away from the antimeridian", () => {
    expect(boxes(roadEndQuery(STOP.lat, STOP.lng, 5000))).toHaveLength(1);
  });
  it.each([179.99, -179.99])("asks for both sides of the antimeridian at lng %f", (lng) => {
    const q = roadEndQuery(-16.8, lng, 5000);
    const [a, b] = boxes(q).sort((x, y) => x[1] - y[1]);
    expect(boxes(q)).toHaveLength(2);
    expect(a[1]).toBe(-180);
    expect(b[3]).toBe(180);
    const width = a[3] - a[1] + (b[3] - b[1]);
    expect(width).toBeCloseTo((2 * 5000) / (111_320 * Math.cos((16.8 * Math.PI) / 180)), 3);
    // Roads and trails are both asked for in both boxes.
    expect(q.match(/way\["highway"/g)).toHaveLength(4);
  });
  it("keeps the full radius at 85 degrees", () => {
    const [[, west, , east]] = boxes(roadEndQuery(85, 10, 5000));
    expect(((east - west) / 2) * 111_320 * Math.cos((85 * Math.PI) / 180)).toBeGreaterThan(4990);
  });
  it("never asks for an impossible box right at the pole", () => {
    for (const [s, w, n, e] of boxes(roadEndQuery(89.9999, 10, 5000))) {
      expect(s).toBeGreaterThanOrEqual(-90);
      expect(n).toBeLessThanOrEqual(90);
      expect(w).toBeGreaterThanOrEqual(-180);
      expect(e).toBeLessThanOrEqual(180);
      expect(w).toBeLessThan(e);
    }
  });
  it("picks the road just across the antimeridian over a farther one on this side, with in-range output", () => {
    const at = { lat: -16.8, lng: 179.999 };
    const across: LngLat[] = [[-179.994, -16.81], [-179.994, -16.79]]; // ~745 m east
    const near: LngLat[] = [[179.98, -16.81], [179.98, -16.79]]; // ~2 km west
    const c = chooseRoadEnd({ roads: [near, across], trails: [] }, at);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.point[0]).toBeCloseTo(-179.994, 5);
    expect(c.walkMeters).toBeGreaterThan(700);
    expect(c.walkMeters).toBeLessThan(800);
  });
  it("follows a trail across the antimeridian", () => {
    const at = { lat: -16.8, lng: 179.999 };
    const road: LngLat[] = [[-179.99, -16.81], [-179.99, -16.79]];
    const trail: LngLat[] = [[-179.99, -16.8], [-179.994, -16.8], [-179.997, -16.8], [-180, -16.8], [179.999, -16.8]];
    const c = chooseRoadEnd({ roads: [road], trails: [trail] }, at);
    expect(c.kind).toBe("road-end");
    if (c.kind !== "road-end") return;
    expect(c.trail).not.toBeNull();
    expect(c.walkMeters).toBeGreaterThan(1100);
    expect(c.walkMeters).toBeLessThan(1250);
    expect(c.trail!.every(([x]) => Math.abs(x) <= 180)).toBe(true);
    const capped = capTrail(c.trail!, at);
    expect(capped).not.toBeNull();
    expect(capped!.every(([x]) => Math.abs(x) <= 180)).toBe(true);
  });
});

describe("foot access on the walk's trails (T20.02-5)", () => {
  it.each<[Record<string, string>, boolean]>([
    [{}, true],
    [{ foot: "yes" }, true],
    [{ foot: "private" }, false],
    [{ foot: "no" }, false],
    [{ foot: "customers" }, false],
    [{ access: "private" }, false],
    [{ access: "no" }, false],
    [{ access: "customers" }, false],
    [{ access: "no", foot: "designated" }, true],
    [{ access: "private", foot: "permissive" }, true],
    [{ access: "customers", foot: "yes" }, true],
    [{ access: "yes", foot: "private" }, false],
  ])("%o walkable: %s", (tags, ok) => {
    expect(parseRoadEnd({ elements: [way({ highway: "path", ...tags })] })!.trails).toHaveLength(ok ? 1 : 0);
  });
});
