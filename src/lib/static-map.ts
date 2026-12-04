import { downsampleRoute } from "./downsample";
import { ACCESS_TRAIL_COLOR, MAP_COLORS } from "./map-theme";
import type { LngLat } from "./types";

export const STATIC_MAP_MAX_URL = 7500;
export const STATIC_MAP_WIDTH = 640;
export const STATIC_MAP_HEIGHT = 400;

const MAX_SIDE = 1280;
const START_POINTS = 1000;
/** The app's route colour (--route) and manual stop colour, so the printed map matches the screen. */
const STATIC_MAP_ROUTE_COLOR = "a8834b";
const PIN_COLOR = "3b3226";
/** Road-end trails: ACCESS_TRAIL_COLOR without "#". Static images have no dashes, so this is a thin solid line. */
const STATIC_MAP_TRAIL_COLOR = ACCESS_TRAIL_COLOR.replace("#", "");
const TRAIL_MAX_POINTS = 20;
/**
 * The beige look. The app recolours light-v11 layer by layer at runtime, which a static image cannot: the API takes one
 * style parameter per request and no paint overrides. So one opaque background in the app's land colour is added under
 * light-v11's first water layer, covering its land, parks and land use; water, roads, buildings and names stay stock.
 */
const BEIGE_STYLE_QUERY = `addlayer=${encodeURIComponent(
  JSON.stringify({ id: "beige-land", type: "background", paint: { "background-color": MAP_COLORS.land } }),
)}&before_layer=waterway`;

const pinColor = (c: string | undefined) => (c && /^#?[0-9a-f]{6}$/i.test(c) ? c.replace("#", "").toLowerCase() : PIN_COLOR);

function encodeValue(value: number): string {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = "";
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return out + String.fromCharCode(v + 63);
}

/** Google polyline algorithm, precision 5. Input is [lng, lat]; output is unescaped. */
export function encodePolyline(points: LngLat[]): string {
  let prevLat = 0;
  let prevLng = 0;
  let out = "";
  for (const [lng, lat] of points) {
    const la = Math.round(lat * 1e5);
    const ln = Math.round(lng * 1e5);
    out += encodeValue(la - prevLat) + encodeValue(ln - prevLng);
    prevLat = la;
    prevLng = ln;
  }
  return out;
}

const clampSide = (n: number) => Math.max(1, Math.min(MAX_SIDE, Math.round(n)));

export function staticMapUrl(a: {
  stops: { lat: number; lng: number; /** Hex pin colour such as "#b4572f"; defaults to the manual stop colour. */ color?: string }[];
  geometry: LngLat[];
  token: string | null;
  width?: number;
  height?: number;
  /** Road-end trails; each is cut to 20 points, and all are dropped first when the URL would be too long. */
  trails?: LngLat[][];
}): string | null {
  if (!a.token || a.stops.length < 2) return null;
  // A pin written as "NaN" is refused by Mapbox, after the request has been counted.
  if (a.stops.some((s) => !Number.isFinite(s.lat) || !Number.isFinite(s.lng))) return null;
  const w = clampSide(a.width ?? STATIC_MAP_WIDTH);
  const h = clampSide(a.height ?? STATIC_MAP_HEIGHT);
  const pins = a.stops.map((s, i) => {
    const label = i + 1 <= 99 ? `-${i + 1}` : "";
    return `pin-s${label}+${pinColor(s.color)}(${s.lng.toFixed(5)},${s.lat.toFixed(5)})`;
  });
  const trailPaths = (a.trails ?? [])
    .filter((t) => t.length >= 2)
    .map((t) => `path-2+${STATIC_MAP_TRAIL_COLOR}-0.9(${encodeURIComponent(encodePolyline(downsampleRoute(t, TRAIL_MAX_POINTS)))})`);
  const build = (paths: string[]) =>
    `https://api.mapbox.com/styles/v1/mapbox/light-v11/static/${[...paths, ...pins].join(",")}/auto/${w}x${h}@2x?${BEIGE_STYLE_QUERY}&access_token=${encodeURIComponent(a.token!)}`;

  const noPath = build([]);
  if (noPath.length > STATIC_MAP_MAX_URL) return null;
  // Extras go on only while the URL still fits: all the trails first, then the route's casing.
  const finish = (line: string | null) => {
    const route = line === null ? [] : [`path-4+${STATIC_MAP_ROUTE_COLOR}-0.9(${line})`];
    const withTrails = [...route, ...trailPaths];
    const paths = build(withTrails).length <= STATIC_MAP_MAX_URL ? withTrails : route;
    if (line !== null) {
      // The white line under the route, as in the app: it lifts the route off the beige land.
      const cased = build([`path-7+ffffff-0.9(${line})`, ...paths]);
      if (cased.length <= STATIC_MAP_MAX_URL) return cased;
    }
    return build(paths);
  };
  if (a.geometry.length < 2) return finish(null);

  for (let target = START_POINTS; target >= 2; target = Math.floor(target / 2)) {
    const line = encodeURIComponent(encodePolyline(downsampleRoute(a.geometry, target)));
    if (build([`path-4+${STATIC_MAP_ROUTE_COLOR}-0.9(${line})`]).length <= STATIC_MAP_MAX_URL) return finish(line);
  }
  return finish(null);
}
