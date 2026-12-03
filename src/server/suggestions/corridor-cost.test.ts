import buffer from "@turf/buffer";
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import { point, polygon } from "@turf/helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LngLat } from "@/lib/types";
import { buildCorridor, CorridorError } from "./corridor";

// buffer() is the expensive step (its cost grows with how many parts of the line lie on top of each other), so these
// tests look at what it is given rather than at timings.
vi.mock("@turf/buffer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@turf/buffer")>();
  return { ...real, default: vi.fn(real.default) };
});

const bufferedPoints = () =>
  vi.mocked(buffer).mock.calls.map(([line]) => (line as unknown as { geometry: { coordinates: LngLat[] } }).geometry.coordinates.length);

// A tight spiral a few kilometres across near the pole: under 200 km of "road", every part within 4 km of every other.
const TIGHT_SPIRAL: LngLat[] = Array.from({ length: 200 }, (_, i) => {
  const a = i * 2.4;
  return [0.1 * (i / 200) * Math.cos(a), 85 + 0.012 * (i / 200) * Math.sin(a)];
});

// A zigzag with swings too large to simplify away, packed about 100 m apart.
const PACKED_ZIGZAG: LngLat[] = Array.from({ length: 200 }, (_, i) => [i * 0.001, i % 2 === 0 ? 0 : 0.1]);

describe("corridor cost cap (F21-21)", () => {
  beforeEach(() => {
    vi.mocked(buffer).mockClear();
  });

  it("simplifies a small dense route harder before buffering it, and still covers it", () => {
    const ring = polygon([buildCorridor(TIGHT_SPIRAL)]);
    expect(bufferedPoints()).toHaveLength(1);
    expect(bufferedPoints()[0]).toBeLessThanOrEqual(100);
    expect(TIGHT_SPIRAL.filter((p) => !booleanPointInPolygon(point(p), ring))).toEqual([]);
  });

  it("refuses a route that stays packed at every simplification step, without buffering it", () => {
    expect(() => buildCorridor(PACKED_ZIGZAG)).toThrow(CorridorError);
    expect(() => buildCorridor(PACKED_ZIGZAG)).toThrow("too complex");
    expect(buffer).not.toHaveBeenCalled();
  });

  it("keeps full detail for a route that goes out and comes back along the same winding road", () => {
    const out: LngLat[] = Array.from({ length: 90 }, (_, i) => [-120 + i * 0.02, 37 + (i % 2 === 0 ? 0 : 0.02)]);
    const back = [...out].reverse().map(([lng, lat]) => [lng, lat + 0.001] as LngLat);
    buildCorridor([...out, ...back]);
    expect(bufferedPoints()[0]).toBeGreaterThanOrEqual(150);
  });
});
