import type { LngLat, Stop, Suggestion } from "@/lib/types";

type LatLng = { lat: number; lng: number };

export type MapViewProps = {
  /** Public share view: markers cannot be dragged and there is no "Move stops" toggle (elsewhere they drag only while it is on). */
  readOnly?: boolean;
  /** False: do not start the real map (this month's map-load budget is spent); the offline preview shows instead. Default true. */
  mapAllowed?: boolean;
  /** Where notices about the map go (the editor's top card column; null until it is on the page). Omitted: on the map itself. */
  noticeSlot?: HTMLElement | null;
  stops: Stop[];
  routeGeometry: LngLat[] | null;
  /** Temporary pin for a search result / clicked spot / suggestion being considered. */
  pending?: LatLng | null;
  suggestions?: Suggestion[];
  highlightedSuggestionId?: string | null;
  selectedId?: string | null;
  /** Fly to a point; a new `nonce` re-triggers the move. With `area` (a trip name's place) the map frames its box, and only if the viewer has not moved the map yet. */
  flyTo?: (LatLng & { nonce: number; area?: { bbox?: [number, number, number, number] } }) | null;
  /** The selected stop with its sunrise/sunset compass bearings (degrees clockwise from north); null draws no lines. */
  sky?: { lat: number; lng: number; sunrise: number | null; sunset: number | null } | null;
  /** Hike lines to draw (a dotted green line each, in their own map layer: never part of the route). Empty/absent: none. */
  hikes?: { id: string; geometry: LngLat[] }[];
  /** Counts up with every successful Optimize: a new value zooms out to show every stop, then runs the water-flow animation along the route. 0/absent: never. */
  routeFlowId?: number;
  /** The Edit stop drawer is open: the selected stop is re-centred clear of it. */
  drawerOpen?: boolean;
  onMapClick: (p: LatLng) => void;
  onStopClick: (stopId: string) => void;
  onStopMove?: (stopId: string, p: LatLng) => void;
  onSuggestionClick?: (osmId: string) => void;
  /** Called after the map settles (and once on load) with the current centre. */
  /** null: the map has no centre to search around (the offline preview with nothing to show). */
  onCenterChange?: (p: LatLng | null) => void;
};
