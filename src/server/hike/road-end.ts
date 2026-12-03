import type { LngLat } from "@/lib/types";
import { haversineMeters } from "@/lib/geo";
import { findHikePath, lineLengthMeters } from "./graph";
import { ROADLIKE, WALKABLE, walkAllowed } from "./osm";
import { LOT_MAX_WALK_M } from "./service";

/** A stop this close to a drivable road (straight line) needs no road end. */
export const ROAD_NEAR_M = 100;
/** How far around the stop roads are looked for (the box radius, and the longest straight walk to a road). */
export const ROAD_SEARCH_M = 5000;

const MAX_BYTES = 6_000_000;
const ROAD_HIGHWAYS = "motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link";
const ROAD_SET = new Set(ROAD_HIGHWAYS.split("|"));
const SERVICE_EXCLUDED = "driveway|parking_aisle|alley|emergency_access|drive-through";
const WALKABLE_RE = new RegExp(`^(${WALKABLE})$`);
const STOP_GAP_M = 5;
const ROAD_VERTEX_SPACING_M = 50;
const M_PER_DEG = 111_320;

/** `roads` are ones a car may be left on; `through` are ones it can drive but must not stop on (they still make a stop "near a road"). */
export type RoadData = { roads: LngLat[][]; trails: LngLat[][]; through?: LngLat[][] };
export type RoadEndChoice = { kind: "near-road" } | { kind: "none" } | { kind: "road-end"; point: LngLat; trail: LngLat[] | null; walkMeters: number };

/** A longitude moved to within 180 degrees of `ref`, so distances work across the antimeridian (the result may pass 180). */
export const lngNear = (lng: number, ref: number) => (lng - ref > 180 ? lng - 360 : lng - ref < -180 ? lng + 360 : lng);
/** A longitude brought back into -180..180. */
export const lngWrap = (lng: number) => lngNear(lng, 0);

/** The longitude ranges covering `lng` +/- `half` degrees: two when the span crosses the antimeridian. */
function lngSpans(lng: number, half: number): [number, number][] {
  if (half >= 180) return [[-180, 180]];
  const west = lng - half, east = lng + half;
  if (west < -180) return [[west + 360, 180], [-180, east]];
  if (east > 180) return [[west, 180], [-180, east - 360]];
  return [[west, east]];
}

/** One Overpass query for the roads and the walkable ways in a box (not `around:`) of the radius, printed with geometry. Who may drive or walk them is decided by `parseRoadEnd`. */
export function roadEndQuery(lat: number, lng: number, radiusM: number): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error("roadEndQuery needs finite lat and lng");
  const dLat = radiusM / M_PER_DEG;
  // The floor only matters within about half a degree of a pole, where there are no roads.
  const dLng = dLat / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const clampLat = (v: number) => Math.min(90, Math.max(-90, v)).toFixed(5);
  const boxes = lngSpans(lng, dLng).map(([w, e]) => `(${clampLat(lat - dLat)},${w.toFixed(5)},${clampLat(lat + dLat)},${e.toFixed(5)})`);
  const roads = `["highway"~"^(${ROAD_HIGHWAYS})$"]["service"!~"^(${SERVICE_EXCLUDED})$"]`;
  const trails = `["highway"~"^(${WALKABLE})$"]["footway"!~"^(sidewalk|crossing)$"]`;
  const ways = boxes.map((box) => `way${roads}${box};way${trails}${box};`).join("");
  return `[out:json][timeout:10][maxsize:${MAX_BYTES}];(${ways});out tags geom qt;`;
}

type Tags = Record<string, string | undefined>;
const validPoint = (lat: unknown, lng: unknown): boolean => typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/** Values that shut a road to a visitor's car. */
const CAR_CLOSED = new Set(["no", "private", "forestry", "agricultural", "delivery", "military", "emergency", "permit"]);
/** Values that allow driving only to reach a place on the road: not somewhere to send someone to park. */
const CAR_LIMITED = new Set(["destination", "customers"]);
const NO_STOPPING = new Set(["motorway", "motorway_link", "trunk_link"]);
const isSet = (v: string | undefined) => v !== undefined && v !== "no";

/**
 * What a road is to this lookup: "park" (a car can drive it and be left there), "through" (a car can drive it but should not be
 * sent there to park: motorways, dual carriageways, bridges, building passages, destination-only roads) or null (not a road a
 * visitor can use: closed to cars, in a tunnel or under cover).
 */
function roadUse(tags: Tags): "park" | "through" | null {
  // The most specific tag decides: access < vehicle < motor_vehicle < motorcar.
  const values = (tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access ?? "yes").split(";").map((v) => v.trim());
  if (values.every((v) => CAR_CLOSED.has(v))) return null;
  const passage = tags.tunnel === "building_passage";
  // A covered bridge is a bridge; anything else covered or in a tunnel is not where a stop on the surface is reached from.
  if (!passage && (isSet(tags.tunnel) || (isSet(tags.covered) && !isSet(tags.bridge)))) return null;
  if (passage || isSet(tags.bridge)) return "through";
  if (values.every((v) => CAR_CLOSED.has(v) || CAR_LIMITED.has(v))) return "through";
  const highway = tags.highway ?? "";
  // A plain two-way trunk road is often the only road for miles and can be pulled off; a dual or signed expressway cannot.
  const expressTrunk = highway === "trunk" && (tags.oneway === "yes" || tags.expressway === "yes");
  return NO_STOPPING.has(highway) || tags.motorroad === "yes" || expressTrunk ? "through" : "park";
}

/** Roads (split by whether a car may be left on them) and walkable ways from an `out geom` answer. null when the answer has no element list. */
export function parseRoadEnd(json: unknown): RoadData | null {
  const elements = (json as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements)) return null;
  const out: Required<RoadData> = { roads: [], through: [], trails: [] };
  for (const e of elements as { type?: string; tags?: Tags; geometry?: { lat?: number; lon?: number }[] }[]) {
    if (e?.type !== "way" || !Array.isArray(e.geometry)) continue;
    const tags = e.tags ?? {};
    const hw = tags.highway ?? "";
    const pts = e.geometry.filter((p) => p && validPoint(p.lat, p.lon)).map((p): LngLat => [p.lon as number, p.lat as number]);
    if (pts.length < 2) continue;
    if (ROAD_SET.has(hw)) {
      if (hw === "service" && tags.service && SERVICE_EXCLUDED.split("|").includes(tags.service)) continue;
      const use = roadUse(tags);
      if (use) out[use === "park" ? "roads" : "through"].push(pts);
    } else if (WALKABLE_RE.test(hw)) {
      if (!walkAllowed(tags)) continue;
      if (tags.footway === "sidewalk" || tags.footway === "crossing" || tags.footway === "traffic_island") continue;
      if (hw === "track" && tags.name && ROADLIKE.test(tags.name.trim())) continue;
      out.trails.push(pts);
    }
  }
  return out;
}

type Hit = { d: number; point: LngLat };

/** The nearest point of the roads to `at`, in a flat metre grid around `at`. */
function nearestOnRoads(roads: LngLat[][], at: { lat: number; lng: number }): Hit | null {
  const kx = Math.cos((at.lat * Math.PI) / 180) * M_PER_DEG;
  let best: Hit | null = null;
  for (const road of roads) {
    for (let i = 1; i < road.length; i++) {
      const ax = (road[i - 1][0] - at.lng) * kx, ay = (road[i - 1][1] - at.lat) * M_PER_DEG;
      const bx = (road[i][0] - at.lng) * kx, by = (road[i][1] - at.lat) * M_PER_DEG;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
      const x = ax + t * dx, y = ay + t * dy;
      const d = Math.hypot(x, y);
      if (!best || d < best.d) best = { d, point: [at.lng + x / kx, at.lat + y / M_PER_DEG] };
    }
  }
  return best;
}

/** Distance in metres from `at` to the nearest road segment (Infinity when there are no roads). */
export function nearestRoadDistanceM(roads: LngLat[][], at: { lat: number; lng: number }): number {
  return nearestOnRoads(roads, at)?.d ?? Infinity;
}

/** Every vertex of every road within ROAD_SEARCH_M of `at`, with extra points so none are more than 50 m apart. */
function roadVertices(roads: LngLat[][], at: { lat: number; lng: number }): LngLat[] {
  const out: LngLat[] = [];
  const near = (p: LngLat) => haversineMeters(at, { lat: p[1], lng: p[0] }) <= ROAD_SEARCH_M;
  for (const road of roads) {
    for (let i = 0; i < road.length; i++) {
      if (near(road[i])) out.push(road[i]);
      if (i === 0) continue;
      const [a, b] = [road[i - 1], road[i]];
      const steps = Math.ceil(haversineMeters({ lat: a[1], lng: a[0] }, { lat: b[1], lng: b[0] }) / ROAD_VERTEX_SPACING_M);
      for (let s = 1; s < steps; s++) {
        const p: LngLat = [a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps];
        if (near(p)) out.push(p);
      }
    }
  }
  return out;
}

const round10 = (m: number) => Math.round(m / 10) * 10;

/** Where the car stops for an off-road stop: nothing needed, no road to park on in reach, or a road point with the trail from it (when OSM has one). */
export function chooseRoadEnd(data: RoadData, at: { lat: number; lng: number }): RoadEndChoice {
  // Longitudes are moved next to the stop first, so the flat geometry below also works across the antimeridian.
  const near = (lines: LngLat[][]) => lines.map((line) => line.map(([lng, lat]): LngLat => [lngNear(lng, at.lng), lat]));
  const roads = near(data.roads);
  const trails = near(data.trails);
  const meters = (p: LngLat) => haversineMeters(at, { lat: p[1], lng: p[0] });
  const wrap = ([lng, lat]: LngLat): LngLat => [lngWrap(lng), lat];

  const anyRoad = nearestOnRoads([...roads, ...near(data.through ?? [])], at);
  if (!anyRoad) return { kind: "none" };
  if (meters(anyRoad.point) <= ROAD_NEAR_M) return { kind: "near-road" };

  // From here on only roads a car may be left on count.
  const vertices = roadVertices(roads, at);
  if (vertices.length > 0 && trails.length > 0) {
    const hike = findHikePath(trails, at, { trailheadTiers: [vertices], tierMaxM: [LOT_MAX_WALK_M], snapTrailheadM: 25, minM: 0 });
    if (hike && hike.start.kind === "tier") {
      const point = vertices[hike.start.index];
      const trail = hike.coords.slice();
      if (haversineMeters({ lat: point[1], lng: point[0] }, { lat: trail[0][1], lng: trail[0][0] }) > 1) trail.unshift(point);
      if (meters(trail[trail.length - 1]) > STOP_GAP_M) trail.push([at.lng, at.lat]);
      const total = lineLengthMeters(trail);
      if (total <= LOT_MAX_WALK_M) return { kind: "road-end", point: wrap(point), trail: trail.map(wrap), walkMeters: round10(total) };
    }
  }
  const nearest = nearestOnRoads(roads, at);
  if (!nearest) return { kind: "none" };
  const nearestM = meters(nearest.point);
  if (nearestM > ROAD_SEARCH_M) return { kind: "none" };
  return { kind: "road-end", point: wrap(nearest.point), trail: null, walkMeters: round10(nearestM) };
}
