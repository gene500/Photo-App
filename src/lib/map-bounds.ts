import { wrapLng } from "./geo";

export type Bounds = { minLat: number; maxLat: number; minLng: number; maxLng: number };
type LatLng = { lat: number; lng: number };

export function pixelToLatLng(b: Bounds, x: number, y: number, width: number, height: number): LatLng {
  return {
    lat: b.maxLat - (y / height) * (b.maxLat - b.minLat),
    lng: b.minLng + (x / width) * (b.maxLng - b.minLng),
  };
}

export function latLngToPercent(b: Bounds, p: LatLng): { left: number; top: number } {
  return {
    left: ((p.lng - b.minLng) / (b.maxLng - b.minLng)) * 100,
    top: ((b.maxLat - p.lat) / (b.maxLat - b.minLat)) * 100,
  };
}

/** Web Mercator cannot show the poles; fits are clamped to this latitude so a stop at 89.9 still frames. */
const MAX_FIT_LAT = 85;

/**
 * Points ready for a min/max bounding box: longitudes are unwrapped so a trip across the antimeridian (179.5 and -179.5)
 * is framed the short way (the west side gets +360, so the box runs 179.5..180.5), and latitudes are clamped to the
 * Mercator limit. The order and count of the points are kept.
 */
export function unwrapForFit(points: [lng: number, lat: number][]): [lng: number, lat: number][] {
  const clamped = points.map(([lng, lat]): [number, number] => [lng, Math.max(-MAX_FIT_LAT, Math.min(MAX_FIT_LAT, lat))]);
  if (clamped.length < 2) return clamped;
  const norm = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;
  const sorted = [...new Set(clamped.map(([lng]) => norm(lng)))].sort((a, b) => a - b);
  if (sorted.length < 2) return clamped.map(([lng, lat]) => [norm(lng), lat]);
  // The largest empty stretch of longitude is the part to leave out of the box.
  let gap = sorted[0]! + 360 - sorted[sorted.length - 1]!;
  let cutAfter = -1; // -1: the gap is the one across the antimeridian, nothing to shift
  for (let i = 0; i < sorted.length - 1; i++) {
    const g = sorted[i + 1]! - sorted[i]!;
    if (g > gap) { gap = g; cutAfter = i; }
  }
  const limit = cutAfter >= 0 ? sorted[cutAfter]! : -Infinity;
  return clamped.map(([lng, lat]) => {
    const n = norm(lng);
    return [n <= limit ? n + 360 : n, lat];
  });
}

type Size = { width: number; height: number };
type Insets = { top: number; right: number; bottom: number; left: number };
/** A flat view of part of the world: the whole view's bounds, and the middle of what it was framed on. */
export type Frame = { bounds: Bounds; centre: LatLng };

/** The least a frame spans (degrees of latitude): points close together are not blown up to fill the view. */
export const MIN_FRAME_DEG = 0.1;
/** The span around a lone point: room for the photo spot search around it (24 km each way). */
export const ONE_POINT_DEG = 0.45;

/** `lng` moved by whole turns to lie nearest `ref`, so places either side of longitude 180 sit together in one view. */
export function nearestLng(lng: number, ref: number): number {
  return lng + 360 * Math.round((ref - lng) / 360);
}

/** Fits a box into the part of the view inside `pad`, at the same scale east and north (taken at the box's middle). */
function frameBox(box: Bounds, size: Size, pad: Insets, minSpan: number): Frame {
  const lat = (box.minLat + box.maxLat) / 2;
  const lng = (box.minLng + box.maxLng) / 2;
  const k = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const innerW = Math.max(size.width - pad.left - pad.right, 40);
  const innerH = Math.max(size.height - pad.top - pad.bottom, 40);
  // Pixels per degree of latitude.
  const scale = Math.min(innerW / Math.max((box.maxLng - box.minLng) * k, minSpan), innerH / Math.max(box.maxLat - box.minLat, minSpan));
  const minLng = lng - (pad.left + innerW / 2) / (scale * k);
  const maxLat = lat + (pad.top + innerH / 2) / scale;
  return {
    bounds: { minLng, maxLng: minLng + size.width / (scale * k), maxLat, minLat: maxLat - size.height / scale },
    centre: { lat, lng: wrapLng(lng) },
  };
}

/** The view that shows every point (the short way across longitude 180); null when there is no finite point. */
export function frameFor(points: [lng: number, lat: number][], size: Size, pad: Insets): Frame | null {
  const finite = points.filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
  if (finite.length === 0) return null;
  // Longitudes unwrapped; latitudes as they are (a flat view has no Mercator limit to clamp to).
  const lngs = unwrapForFit(finite);
  const box = { minLng: Infinity, maxLng: -Infinity, minLat: Infinity, maxLat: -Infinity };
  finite.forEach(([, lat], i) => {
    const lng = lngs[i]![0];
    box.minLng = Math.min(box.minLng, lng);
    box.maxLng = Math.max(box.maxLng, lng);
    box.minLat = Math.min(box.minLat, lat);
    box.maxLat = Math.max(box.maxLat, lat);
  });
  const lone = box.minLng === box.maxLng && box.minLat === box.maxLat;
  return frameBox(box, size, pad, lone ? ONE_POINT_DEG : MIN_FRAME_DEG);
}

/** Whether a place shows in the view, outside the parts of it that something floats over. */
export function inSight(b: Bounds, p: LatLng, size: Size, covered: Insets): boolean {
  const at = latLngToPercent(b, { lat: p.lat, lng: nearestLng(p.lng, (b.minLng + b.maxLng) / 2) });
  const x = (at.left / 100) * size.width;
  const y = (at.top / 100) * size.height;
  return x >= covered.left && x <= size.width - covered.right && y >= covered.top && y <= size.height - covered.bottom;
}

/**
 * What the offline preview shows; null when there is nothing to show. The trip's own `content` ([lng, lat] stops, route and
 * so on) decides. With none, the place the map was last sent to (a searched place, or the trip name's), else the dropped pin.
 * A pin out of sight widens the view to take it in. `held` is the view a pin was clicked in: it stays put under that pin.
 */
export function previewFrame({ content, pending, flyTo, held, size, fit, covered }: {
  content: [lng: number, lat: number][];
  pending?: LatLng | null;
  flyTo?: (LatLng & { area?: { bbox?: [number, number, number, number] } }) | null;
  held?: { at: LatLng; frame: Frame } | null;
  size: Size;
  /** Room to leave around the framed points. */
  fit: Insets;
  /** The parts of the view that cannot be seen. */
  covered: Insets;
}): Frame | null {
  if (pending && held && held.at.lat === pending.lat && held.at.lng === pending.lng) return held.frame;
  const own = frameFor(content, size, fit);
  let current = own;
  if (!current && flyTo) {
    const b = flyTo.area?.bbox;
    // A place's box says which way round it goes (east below west: across longitude 180), however wide it is.
    current = b?.every(Number.isFinite)
      ? frameBox({ minLng: b[0], maxLng: b[2] < b[0] ? b[2] + 360 : b[2], minLat: b[1], maxLat: b[3] }, size, fit, MIN_FRAME_DEG)
      : frameFor([[flyTo.lng, flyTo.lat]], size, fit);
  }
  if (!pending || (current && inSight(current.bounds, pending, size, covered))) return current;
  const point: [number, number] = [pending.lng, pending.lat];
  const widened = frameFor(own ? [...content, point] : [point], size, fit);
  return widened && { bounds: widened.bounds, centre: { lat: pending.lat, lng: wrapLng(pending.lng) } };
}
