import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import { point, polygon } from "@turf/helpers";
import { describe, expect, it } from "vitest";
import type { LngLat } from "@/lib/types";
import { buildCorridor, buildOverpassQuery, CORRIDOR_KM, toOverpassPoly } from "./corridor";

// A 1-degree line along the equator, densely sampled like a real route geometry.
const ROUTE: LngLat[] = Array.from({ length: 101 }, (_, i) => [i / 100, 0]);

describe("buildCorridor", () => {
  it("defaults to a 2 km corridor", () => {
    expect(CORRIDOR_KM).toBe(2);
  });

  it("contains points near the route and excludes points far from it", () => {
    const ring = buildCorridor(ROUTE);
    const poly = polygon([ring]);
    expect(booleanPointInPolygon(point([0.5, 0.01]), poly)).toBe(true); // ~1.1 km off-route
    expect(booleanPointInPolygon(point([0.5, 0.03]), poly)).toBe(false); // ~3.3 km off-route
  });

  it("returns a closed ring that is much smaller than the input", () => {
    const ring = buildCorridor(ROUTE);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring.length).toBeLessThan(80);
  });

  it("rejects a route with fewer than two points", () => {
    expect(() => buildCorridor([[0, 0]])).toThrow("Route needs at least 2 coordinates");
  });

  // Adversarial zigzag: amplitude (0.1) is above the coarsest simplify tolerance
  // we ever try, so every point survives simplify()'s Douglas-Peucker pass,
  // defeating a raw-input-count cap. buffer()'s cost scales with this
  // POST-simplify point count, not the raw input size, so this must be
  // rejected before buffer() ever runs.
  const zigzag = (n: number): LngLat[] =>
    Array.from({ length: n }, (_, i) => [i * 0.001, i % 2 === 0 ? 0 : 0.1]);

  it("rejects a route whose simplified geometry is still too complex", () => {
    // raw=300 still has 258 points at the coarsest tolerance (over the 200-point guard).
    expect(() => buildCorridor(zigzag(300))).toThrow("too complex");
  });

  it("coarsens its simplification for long, winding routes instead of rejecting them", () => {
    // A 1,900 km-style route: ~1,500 points with gentle wiggles (0.012 deg amplitude)
    // that survive the finest tolerance but collapse at a coarser one.
    const winding: LngLat[] = Array.from({ length: 1500 }, (_, i) => [i * 0.01, 0.012 * Math.sin(i / 2)]);
    const ring = buildCorridor(winding);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
  });

  it("keeps every point of a coarsely simplified winding route inside the corridor", () => {
    // Tight, steep wiggles force the coarsest simplification steps.
    const winding: LngLat[] = Array.from({ length: 1500 }, (_, i) => [i * 0.01, 0.03 * Math.sin(i / 2)]);
    const poly = polygon([buildCorridor(winding)]);
    const outside = winding.filter((p) => !booleanPointInPolygon(point(p), poly));
    expect(outside.length).toBe(0);
  });

  it("accepts a route whose simplified geometry is within budget", () => {
    // 190 points that survive every tolerance, spaced about 1 km apart: under the point cap and not packed on itself.
    const spaced: LngLat[] = Array.from({ length: 190 }, (_, i) => [i * 0.01, i % 2 === 0 ? 0 : 0.1]);
    expect(() => buildCorridor(spaced)).not.toThrow();
  });
});

describe("toOverpassPoly", () => {
  it("emits lat-first pairs with 5 decimals", () => {
    expect(toOverpassPoly([[-119.5, 37.25], [-119.4, 37.3]])).toBe("37.25000 -119.50000 37.30000 -119.40000");
  });
});

describe("buildOverpassQuery", () => {
  it("queries viewpoints, attractions and peaks within the polygon", () => {
    const q = buildOverpassQuery("1 2 3 4 5 6");
    expect(q).toContain("[out:json][timeout:25];");
    expect(q).toContain('nwr["tourism"~"^(viewpoint|attraction)$"](poly:"1 2 3 4 5 6");');
    expect(q).toContain('node["natural"="peak"]["name"](poly:"1 2 3 4 5 6");');
    expect(q).toContain("out center 500;");
  });
});
