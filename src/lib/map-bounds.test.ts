import { describe, expect, it } from "vitest";
import { frameFor, latLngToPercent, MIN_FRAME_DEG, nearestLng, ONE_POINT_DEG, pixelToLatLng, previewFrame, unwrapForFit } from "./map-bounds";

describe("map-bounds", () => {
  const b = { minLat: 35.95, maxLat: 38.05, minLng: -120.05, maxLng: -117.95 };

  it("converts pixels to lat/lng and back to percentages", () => {
    const center = pixelToLatLng(b, 100, 50, 200, 100);
    expect(center.lat).toBeCloseTo(37);
    expect(center.lng).toBeCloseTo(-119);
    const pct = latLngToPercent(b, center);
    expect(pct.left).toBeCloseTo(50);
    expect(pct.top).toBeCloseTo(50);
  });
});

describe("unwrapForFit", () => {
  const span = (pts: [number, number][]) => {
    const l = unwrapForFit(pts).map((p) => p[0]);
    return Math.max(...l) - Math.min(...l);
  };
  it("frames an antimeridian trip the short way", () => {
    expect(span([[179.5, 0], [-179.5, 0]])).toBeCloseTo(1);
    expect(span([[150, 0], [-150, 0]])).toBeCloseTo(60);
  });
  it("leaves an ordinary trip alone", () => {
    expect(unwrapForFit([[-120, 36], [-118, 38]])).toEqual([[-120, 36], [-118, 38]]);
  });
  it("keeps a trip around the world when no side is shorter", () => {
    expect(span([[0, 0], [120, 0], [-120, 0]])).toBeCloseTo(240);
  });
  it("clamps polar latitudes and keeps a single point", () => {
    expect(unwrapForFit([[10, 89.99]])).toEqual([[10, 85]]);
    expect(unwrapForFit([[10, -89.9], [12, 0]])[0]).toEqual([10, -85]);
  });
});

describe("frameFor", () => {
  const size = { width: 1000, height: 600 };
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  const px = (f: NonNullable<ReturnType<typeof frameFor>>, lng: number, lat: number) => {
    const p = latLngToPercent(f.bounds, { lat, lng: nearestLng(lng, (f.bounds.minLng + f.bounds.maxLng) / 2) });
    return { x: p.left * 10, y: p.top * 6 };
  };

  it("has nothing to frame without a finite point", () => {
    expect(frameFor([], size, none)).toBeNull();
    expect(frameFor([[Number.NaN, 1]], size, none)).toBeNull();
  });
  it("keeps every point inside the padded part, centred in it", () => {
    const pad = { top: 100, right: 50, bottom: 40, left: 400 };
    const pts: [number, number][] = [[-73.997, 40.706], [-73.985, 40.748], [-73.968, 40.785]];
    const f = frameFor(pts, size, pad)!;
    for (const [lng, lat] of pts) {
      const { x, y } = px(f, lng, lat);
      expect(x).toBeGreaterThanOrEqual(pad.left - 0.01);
      expect(x).toBeLessThanOrEqual(size.width - pad.right + 0.01);
      expect(y).toBeGreaterThanOrEqual(pad.top - 0.01);
      expect(y).toBeLessThanOrEqual(size.height - pad.bottom + 0.01);
    }
    expect(f.centre.lat).toBeCloseTo((40.706 + 40.785) / 2, 5);
    expect(f.centre.lng).toBeCloseTo((-73.997 - 73.968) / 2, 5);
  });
  it("keeps the shape of the ground: a degree east is shorter than a degree north away from the equator", () => {
    const f = frameFor([[10, 60], [11, 61]], size, none)!;
    const east = px(f, 11, 60).x - px(f, 10, 60).x;
    const north = px(f, 10, 60).y - px(f, 10, 61).y;
    expect(east / north).toBeCloseTo(Math.cos((60.5 * Math.PI) / 180), 3);
  });
  const edinburgh: [number, number] = [-3.19, 55.95];
  it.each([
    ["one point", [edinburgh]],
    ["identical points", [edinburgh, edinburgh, edinburgh]],
  ])("shows the area the photo spot search covers around %s", (_name, pts) => {
    const f = frameFor(pts, size, none)!;
    expect(f.bounds.maxLat - f.bounds.minLat).toBeCloseTo(ONE_POINT_DEG, 6);
    expect(px(f, -3.19, 55.95).x).toBeCloseTo(500);
    expect(px(f, -3.19, 55.95).y).toBeCloseTo(300);
  });
  it("does not blow up points that are close together to fill the view", () => {
    const f = frameFor([[-3.19, 55.95], [-3.191, 55.951]], size, none)!;
    expect(f.bounds.maxLat - f.bounds.minLat).toBeCloseTo(MIN_FRAME_DEG, 6);
  });
  it("frames a trip across longitude 180 the short way", () => {
    const f = frameFor([[179.9, -17], [-179.9, -17.1]], size, none)!;
    expect(f.bounds.maxLng - f.bounds.minLng).toBeLessThan(1);
    expect(Math.abs(Math.abs(f.centre.lng) - 180)).toBeLessThan(0.001);
    expect(px(f, 179.9, -17).x).toBeLessThan(px(f, -179.9, -17.1).x);
    for (const [lng, lat] of [[179.9, -17], [-179.9, -17.1]]) {
      expect(px(f, lng!, lat!).x).toBeGreaterThanOrEqual(0);
      expect(px(f, lng!, lat!).x).toBeLessThanOrEqual(1000);
    }
  });
  it("frames a polar point without clamping it out of view", () => {
    const f = frameFor([[10, 89.9]], size, none)!;
    expect(px(f, 10, 89.9).y).toBeCloseTo(300);
  });
  it("survives padding larger than the view", () => {
    const f = frameFor([[1, 1], [2, 2]], { width: 100, height: 80 }, { top: 100, right: 64, bottom: 100, left: 400 })!;
    expect(Number.isFinite(f.bounds.minLng) && f.bounds.maxLng > f.bounds.minLng && f.bounds.maxLat > f.bounds.minLat).toBe(true);
  });
});

describe("previewFrame", () => {
  const size = { width: 1000, height: 600 };
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  const base = { size, fit: none, covered: none };
  const walk: [number, number][] = [[-73.997, 40.706], [-73.968, 40.785]];

  it("has nothing to frame for an empty trip with no pin and no place", () => {
    expect(previewFrame({ ...base, content: [] })).toBeNull();
  });
  it("ignores an earlier move once the trip has content", () => {
    const f = previewFrame({ ...base, content: walk, flyTo: { lat: 55.95, lng: -3.19 } })!;
    expect(f.centre.lat).toBeCloseTo(40.7455, 4);
  });
  it("frames an empty trip on its name's place", () => {
    const f = previewFrame({ ...base, content: [], flyTo: { lat: 55.95, lng: -3.19, area: { bbox: [-3.45, 55.82, -3.07, 56.0] } } })!;
    expect(f.centre.lat).toBeCloseTo(55.91, 3);
    expect(f.centre.lng).toBeCloseTo(-3.26, 3);
    expect(f.bounds.minLat).toBeLessThanOrEqual(55.82);
    expect(f.bounds.maxLat).toBeGreaterThanOrEqual(56.0);
  });
  it("takes a place box that crosses longitude 180 the way it is written, and a wide one the long way", () => {
    const fiji = previewFrame({ ...base, content: [], flyTo: { lat: -17, lng: 179, area: { bbox: [177, -19, -178, -15] } } })!;
    expect(fiji.bounds.maxLng - fiji.bounds.minLng).toBeLessThan(20);
    const wide = previewFrame({ ...base, content: [], flyTo: { lat: 0, lng: 0, area: { bbox: [-150, -10, 150, 10] } } })!;
    expect(wide.centre.lng).toBeCloseTo(0);
  });
  it.each([
    ["a place with no box", { lat: 55.95, lng: -3.19, area: {} }],
    ["a place with a broken box", { lat: 55.95, lng: -3.19, area: { bbox: [Number.NaN, 1, 2, 3] as [number, number, number, number] } }],
    ["a searched point", { lat: 55.95, lng: -3.19 }],
  ])("frames %s around its point", (_name, flyTo) => {
    const f = previewFrame({ ...base, content: [], flyTo })!;
    expect(f.centre.lat).toBeCloseTo(55.95);
    expect(f.centre.lng).toBeCloseTo(-3.19);
    expect(f.bounds.maxLat - f.bounds.minLat).toBeCloseTo(ONE_POINT_DEG, 6);
  });
  it("keeps the view for a pin that is already in sight", () => {
    const without = previewFrame({ ...base, content: walk })!;
    expect(previewFrame({ ...base, content: walk, pending: { lat: 40.75, lng: -73.98 } })).toEqual(without);
  });
  it("widens the view to a pin out of sight and reports the pin as the centre", () => {
    const pin = { lat: 48.8566, lng: 2.3522 };
    const f = previewFrame({ ...base, content: walk, pending: pin })!;
    expect(f.centre).toEqual(pin);
    expect(f.bounds.minLng).toBeLessThanOrEqual(-73.997);
    expect(f.bounds.maxLng).toBeGreaterThanOrEqual(2.3522);
  });
  it("counts a pin behind the trip panel as out of sight, unless it was dropped by a click on the preview", () => {
    const covered = { ...none, left: 400 };
    const framed = { ...base, fit: { ...none, left: 420 }, covered, content: walk };
    const without = previewFrame(framed)!;
    const hidden = pixelToLatLng(without.bounds, 100, 300, size.width, size.height);
    expect(previewFrame({ ...framed, pending: hidden })!.centre).toEqual(hidden);
    expect(previewFrame({ ...framed, pending: hidden, held: { at: { ...hidden }, frame: without } })).toBe(without);
  });
  it("keeps the view a pin was clicked in, even one already widened; another pin lets it go", () => {
    const wide = previewFrame({ ...base, content: walk, pending: { lat: 48.8566, lng: 2.3522 } })!;
    const at = { lat: 45, lng: -30 };
    expect(previewFrame({ ...base, content: walk, pending: at, held: { at, frame: wide } })).toBe(wide);
    expect(previewFrame({ ...base, content: walk, pending: { lat: 40.75, lng: -73.98 }, held: { at, frame: wide } })).not.toBe(wide);
  });
  it("frames a lone pin on an empty trip", () => {
    const pin = { lat: 55.95, lng: -3.19 };
    const f = previewFrame({ ...base, content: [], pending: pin })!;
    expect(f.centre).toEqual(pin);
    expect(f.bounds.maxLat).toBeGreaterThan(55.95);
  });
});
