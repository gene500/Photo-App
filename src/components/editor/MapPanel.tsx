"use client";

import { motionReduced } from "@/lib/reduced-motion";
import type { Feature, FeatureCollection, LineString } from "geojson";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffIds } from "@/lib/diff-ids";
import { estimateLabelWidth, groupLots, hiddenLotLabels, LOT_LABEL_MIN_ZOOM, lotSignature } from "@/lib/lot-markers";
import { bearingEndpoint, wrapLng } from "@/lib/geo";
import { unwrapForFit } from "@/lib/map-bounds";
import { useSettings } from "@/components/settings/SettingsProvider";
import { applyMapTheme } from "@/lib/map-theme";
import { loadPlacePhoto } from "@/lib/place-photo-cache";
import { SUNRISE_COLOR, SUNSET_COLOR } from "@/lib/sky";
import { decideFit, routeKey, selectionPadding } from "./map-fit";
import { viewPadding } from "./view-padding";
import { fitMapToPoints, startRouteFlow } from "./route-flow-map";
import { fitTargets, ZoomFitControl } from "./zoom-fit";
import { MOVE_STOPS_HINT, MoveStopsControl } from "./move-stops";
import { casingLineWidth, firstLabelLayerId, routeLineWidth, simplifyBucket, simplifyRoute, simplifyToleranceDeg } from "./route-style";
import { fanOffsets } from "@/lib/marker-fan";
import { STOP_MARKER_CLASS, stopColor } from "@/lib/stop-style";
import type { LngLat, Suggestion } from "@/lib/types";
import type { MapViewProps } from "./map-types";
import { sendUsagePing } from "@/lib/usage-ping";
import { isHoverPointer } from "./hover-pointer";
import { ensureHikeLayer, HIKE_SOURCE } from "./hike-layer";
import { ACCESS_TRAIL_SOURCE, ensureTrailLayer } from "./trail-layer";
import { MapNotice } from "./MapNotice";
import { watchMapFailures } from "./map-watch";
import { trailLines } from "@/lib/trail-lines";
import { createSuggestionPopupContent } from "./suggestion-popup";

const ROUTE_SOURCE = "route";
/** Mapbox paint can't read CSS variables; this is the light-theme `--route` token. */
const ROUTE_COLOR = "#a8834b"; // the light-theme --route token
const SKY_SOURCE = "sky";
/** The names live in their own source: if the glyph font fails to load, the lines and arrows still draw. */
const SKY_LABEL_SOURCE = "sky-labels";
/** The app's own layers: what they load or fail to load says nothing about the map itself. */
const OWN_SOURCES: ReadonlySet<string> = new Set([ROUTE_SOURCE, SKY_SOURCE, SKY_LABEL_SOURCE, ACCESS_TRAIL_SOURCE, HIKE_SOURCE]);
/** The direction lines are this long on screen, whatever the zoom. */
const SKY_LINE_PX = 90;
const MARKER_CLASS = "map-marker";
const DEFAULT_CENTER: LngLat = [-98.5, 39.8];
// Visited markers are light, so they get dark numerals; the rest get white.
const textClass = (visited: boolean) => (visited ? "text-black/75" : "text-white");
/** A second click within this long is a double-click (a zoom), not a second pin. */
const DOUBLE_CLICK_MS = 280;
/** On touch screens the dot keeps its look but its tap area grows to 44px (an invisible ring around it). */
const TOUCH_HIT_DOT = "touch:before:absolute touch:before:-inset-[17px] touch:before:content-['']"; // 10px inside the border
const TOUCH_HIT_STOP = "touch:before:absolute touch:before:-inset-[9px] touch:before:content-['']"; // 26px inside the border
const PENDING_CLASS = "h-5 w-5 rounded-full border-2 border-white bg-[#3b3226] shadow-md";

/** Draws the route, smoothed to the map's current zoom so switchbacks and parallel roads don't clump when zoomed out. */
function drawRoute(map: mapboxgl.Map, geometry: LngLat[] | null, bucket: { current: number }) {
  bucket.current = simplifyBucket(map.getZoom());
  const line = geometry ? simplifyRoute(geometry, simplifyToleranceDeg(map.getZoom())) : null;
  (map.getSource(ROUTE_SOURCE) as mapboxgl.GeoJSONSource | undefined)?.setData(routeData(line));
}

function routeData(geometry: LngLat[] | null): Feature<LineString> {
  return { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: geometry ?? [] } };
}

const ARROW_FRACTION = 0.45;

/** A solid up-pointing arrowhead in `color`, registered as a map image so the sky layer can rotate it. */
function arrowImage(color: string): ImageData {
  const size = 48;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.beginPath();
  ctx.moveTo(size / 2, 3);
  ctx.lineTo(size - 7, size - 6);
  ctx.lineTo(size / 2, size - 16);
  ctx.lineTo(7, size - 6);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#ffffff";
  ctx.lineJoin = "round";
  ctx.stroke();
  return ctx.getImageData(0, 0, size, size);
}

function emptySky(): FeatureCollection {
  return { type: "FeatureCollection", features: [] };
}

/** A line and a label point per known bearing, each SKY_LINE_PX long on screen at this zoom and latitude. */
function skyData(sky: MapViewProps["sky"], zoom: number): { lines: FeatureCollection; labels: FeatureCollection } {
  if (!sky) return { lines: emptySky(), labels: emptySky() };
  const km = (SKY_LINE_PX * 78271.51696 * Math.cos((sky.lat * Math.PI) / 180)) / 2 ** zoom / 1000;
  const features: Feature[] = [];
  const labels: Feature[] = [];
  for (const [kind, name, bearing] of [["sunrise", "Sunrise", sky.sunrise], ["sunset", "Sunset", sky.sunset]] as const) {
    if (bearing === null) continue;
    const end = bearingEndpoint(sky, bearing, km);
    // The arrowhead sits ARROW_FRACTION of the way out and points back at the stop: light travels from the sun to it.
    const arrowAt = bearingEndpoint(sky, bearing, km * ARROW_FRACTION);
    features.push(
      { type: "Feature", properties: { kind, arrow: true, rotation: (bearing + 180) % 360 }, geometry: { type: "Point", coordinates: arrowAt } },
      { type: "Feature", properties: { kind }, geometry: { type: "LineString", coordinates: [[sky.lng, sky.lat], end] } },
    );
    labels.push({ type: "Feature", properties: { kind, name }, geometry: { type: "Point", coordinates: end } });
  }
  return { lines: { type: "FeatureCollection", features }, labels: { type: "FeatureCollection", features: labels } };
}

/** The last background written to each stop marker element, so an unchanged colour is not rewritten. */
const markerColors = new WeakMap<HTMLElement, string>();

function markerElement(className: string, label: string, text = ""): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = `${MARKER_CLASS} ${className}`;
  el.textContent = text;
  setElementLabel(el, label);
  return el;
}

function setElementLabel(el: HTMLElement, label: string) {
  el.setAttribute("aria-label", label);
  el.title = label;
}

/**
 * Puts marker elements back in list order in the page, which is their Tab and overlap order, by moving the others around
 * `keep`, which stays put (taking it out would drop its focus). `onMove` is told about each element before it moves.
 */
function orderElements(els: HTMLElement[], keep: HTMLElement | undefined, onMove: (el: HTMLElement) => void) {
  const from = keep ? Math.max(0, els.indexOf(keep)) : 0;
  const inOrder = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  for (let i = from - 1; i >= 0; i--) {
    if (inOrder(els[i], els[i + 1])) continue;
    onMove(els[i]);
    els[i + 1].before(els[i]);
  }
  for (let i = from + 1; i < els.length; i++) {
    if (inOrder(els[i - 1], els[i])) continue;
    onMove(els[i]);
    els[i - 1].after(els[i]);
  }
}

/** Puts a marker back on its stop's saved position. */
function restoreMarker(marker: mapboxgl.Marker, stops: MapViewProps["stops"], id: string) {
  const s = stops.find((x) => x.id === id);
  if (s) marker.setLngLat([s.lng, s.lat]);
}

/** The theme in effect now: the Settings override on <html>, else the OS preference. */
function isDarkNow(): boolean {
  const t = document.documentElement.getAttribute("data-theme");
  if (t) return t === "dark";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

export default function MapPanel({
  stops, routeGeometry, pending, suggestions = [], highlightedSuggestionId, selectedId, flyTo, readOnly, sky, hikes, drawerOpen, routeFlowId,
  onMapClick, onStopClick, onStopMove, onSuggestionClick, onCenterChange, onUnavailable, noticeSlot,
}: MapViewProps & { onUnavailable?: () => void }) {
  /** What to tell the viewer when the map is blank. */
  const [mapNotice, setMapNotice] = useState<string | null>(null);
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { settings } = useSettings();
  // Read when the map is created: a change in Settings applies on the next load (the route layers are added once).
  const mapStyleRef = useRef(settings.mapStyle);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const userMovedRef = useRef(false);
  /** A fly-to asks the selection re-centre (same commit) to keep its zoom-in; the request lapses after a second so a later marker click keeps the current zoom. */
  const minZoomRef = useRef({ zoom: 0, until: 0 });
  const stopMarkersRef = useRef<Map<string, mapboxgl.Marker>>(new Map());
  const draggingRef = useRef<Set<string>>(new Set());
  const stopIdsRef = useRef<Set<string>>(new Set());
  /** By osmId. `suggestion` is the newest data for the place: the dot's listeners read it from here. */
  const suggestionMarkersRef = useRef(new Map<string, { marker: mapboxgl.Marker; el: HTMLElement; suggestion: Suggestion }>());
  // Places that have had a dot, so only newly revealed ones fade in (one that drops out of the list and returns does not).
  const seenSuggestionsRef = useRef(new Set<string>());
  const pendingMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const lotMarkersRef = useRef<mapboxgl.Marker[]>([]);
  const popupRef = useRef<mapboxgl.Popup | null>(null);
  /** The suggestion the open popup belongs to. */
  const popupIdRef = useRef<string | null>(null);
  const routeGeometryRef = useRef(routeGeometry);
  const drawnBucketRef = useRef(NaN);
  const handlersRef = useRef({ onMapClick, onStopClick, onStopMove, onSuggestionClick, onCenterChange });
  const initialRef = useRef({ center: (stops[0] ? [stops[0].lng, stops[0].lat] : DEFAULT_CENTER) as LngLat, zoom: stops.length ? 7 : 3.5 });
  const fittedRef = useRef(false);
  const prevStopCountRef = useRef(0);
  const fittedRouteRef = useRef<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const flowRef = useRef<{ cancel: () => void } | null>(null);
  const zoomFitRef = useRef<ZoomFitControl | null>(null);
  /** Stop markers are locked until "Move stops" is turned on; never remembered, so every load starts locked. */
  const [moveStops, setMoveStops] = useState(false);
  /** The same, for the marker and control listeners: set in the press itself, ahead of the render. */
  const moveStopsRef = useRef(false);
  const moveStopsCtrlRef = useRef<MoveStopsControl | null>(null);
  /** Drags the toggle locked while they were under way: their markers go back and nothing is saved. */
  const droppedDragsRef = useRef(new Set<string>());
  /** Counts dropped drags, so markers skipped while being dragged are brought up to date afterwards. */
  const [redraw, setRedraw] = useState(0);
  const fitDataRef = useRef({ stops, routeGeometry, readOnly });
  /** The last Optimize run that was started (or dropped as stale), and when each new run id was first seen. */
  const flowHandledRef = useRef(routeFlowId ?? 0);
  const flowSeenRef = useRef({ id: routeFlowId ?? 0, at: 0 });
  const hikesRef = useRef(hikes);
  const trailsRef = useRef(trailLines(stops));
  /** One map-load ping per component instance: React strict mode runs the create effect twice in development. */
  const pingedRef = useRef(false);

  useEffect(() => {
    routeGeometryRef.current = routeGeometry;
  }, [routeGeometry]);
  useEffect(() => {
    fitDataRef.current = { stops, routeGeometry, readOnly };
    zoomFitRef.current?.setVisible(stops.length > 0);
    moveStopsCtrlRef.current?.setVisible(stops.length > 0);
  }, [stops, routeGeometry, readOnly]);
  useEffect(() => {
    handlersRef.current = { onMapClick, onStopClick, onStopMove, onSuggestionClick, onCenterChange };
  }, [onMapClick, onStopClick, onStopMove, onSuggestionClick, onCenterChange]);

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current) return;
    // No WebGL (old device, blocked GPU): hand over to the offline preview instead of taking the whole page down.
    let map: mapboxgl.Map;
    try {
      if (typeof mapboxgl.supported === "function" && !mapboxgl.supported()) throw new Error("WebGL unavailable");
      map = new mapboxgl.Map({
        container: containerRef.current,
        accessToken: process.env.NEXT_PUBLIC_MAPBOX_TOKEN,
        style: mapStyleRef.current === "standard" && isDarkNow() ? "mapbox://styles/mapbox/dark-v11" : "mapbox://styles/mapbox/light-v11",
        center: initialRef.current.center,
        zoom: initialRef.current.zoom,
        attributionControl: false,
        logoPosition: "top-right",
        // Mapbox's optional "gljs.performance" report (browser, screen and graphics details). Its required usage events
        // (map load, daily turnstile) are not covered by this option and still go out.
        performanceMetricsCollection: false,
      });
    } catch {
      onUnavailable?.();
      return;
    }
    // Count this map start against the monthly budget (fire and forget; never blocks or breaks the map).
    if (!pingedRef.current) {
      pingedRef.current = true;
      void sendUsagePing("map-load");
    }
    // A rejected token, failing tiles or a lost graphics context leave a blank map; say so once (see map-watch.ts).
    watchMapFailures(map, OWN_SOURCES, setMapNotice);
    // Top-right (offset below the search bar on phones, see globals.css) so the bottom sheet never covers them.
    // Set by a drag, scroll or pinch of the viewer's own (those events carry `originalEvent`), never by a flyTo.
    for (const type of ["dragstart", "zoomstart", "rotatestart"] as const) {
      map.on(type, (e) => { if ((e as { originalEvent?: unknown }).originalEvent) userMovedRef.current = true; });
    }
    map.addControl(new mapboxgl.NavigationControl(), "top-right");
    map.addControl(new mapboxgl.AttributionControl({ compact: true }), "top-right");
    // Added last, so it stacks directly under the (i). Fits every stop and the route; never starts the Optimize animation.
    const zoomFit = new ZoomFitControl(() => {
      const { stops: s, routeGeometry: r, readOnly: ro } = fitDataRef.current;
      const points = unwrapForFit(fitTargets(s, r));
      if (points.length === 0) return;
      flowRef.current?.cancel();
      flowRef.current = null;
      const reduced = motionReduced();
      fitMapToPoints(map, points, viewPadding(ro), reduced ? { duration: 0 } : undefined);
    });
    zoomFit.setVisible(fitDataRef.current.stops.length > 0);
    zoomFitRef.current = zoomFit;
    map.addControl(zoomFit, "top-right");
    // Right after Zoom to fit: the CSS puts it in the same row. A read-only map has nothing to move.
    if (!fitDataRef.current.readOnly) {
      const toggle = new MoveStopsControl(() => {
        moveStopsRef.current = !moveStopsRef.current;
        setMoveStops(moveStopsRef.current);
      });
      toggle.setVisible(fitDataRef.current.stops.length > 0);
      moveStopsCtrlRef.current = toggle;
      map.addControl(toggle, "top-right");
    }
    const reportCenter = () => {
      const c = map.getCenter();
      handlersRef.current.onCenterChange?.({ lat: c.lat, lng: wrapLng(c.lng) });
    };
    // Recolour the stock light style to the beige theme; `style.load` covers any later style swap.
    const theme = () => {
      if (mapStyleRef.current === "beige") applyMapTheme(map);
    };
    map.on("style.load", theme);
    map.on("load", () => {
      theme();
      // lineMetrics lets the Optimize water-flow highlight use a line-gradient along the route.
      map.addSource(ROUTE_SOURCE, { type: "geojson", data: routeData(null), lineMetrics: true });
      // Under the style's labels, so road and place names stay readable over the line.
      const belowLabels = firstLabelLayerId(map.getStyle()?.layers);
      // A slightly wider white line underneath gives the route a soft casing on the pale map.
      map.addLayer({
        id: "route-casing",
        type: "line",
        source: ROUTE_SOURCE,
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": "#ffffff", "line-width": casingLineWidth() as mapboxgl.Expression, "line-opacity": 0.9 },
      }, belowLabels);
      map.addLayer({
        id: "route-line",
        type: "line",
        source: ROUTE_SOURCE,
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": ROUTE_COLOR, "line-width": routeLineWidth() as mapboxgl.Expression },
      }, belowLabels);
      // Sunrise/sunset direction lines for the selected stop (data is set by the sky effect).
      map.addSource(SKY_SOURCE, { type: "geojson", data: emptySky() });
      for (const [kind, color] of [["sunrise", SUNRISE_COLOR], ["sunset", SUNSET_COLOR]] as const) {
        map.addLayer({
          id: `sky-${kind}`,
          type: "line",
          source: SKY_SOURCE,
          filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], kind]],
          layout: { "line-cap": "round" },
          paint: { "line-color": color, "line-width": 3, "line-dasharray": [2, 1.5] },
        });
      }
      for (const [kind, color] of [["sunrise", SUNRISE_COLOR], ["sunset", SUNSET_COLOR]] as const) {
        map.addImage(`sky-arrow-${kind}`, arrowImage(color), { pixelRatio: 2 });
        map.addLayer({
          id: `sky-arrow-${kind}`,
          type: "symbol",
          source: SKY_SOURCE,
          filter: ["all", ["==", ["get", "arrow"], true], ["==", ["get", "kind"], kind]],
          layout: {
            "icon-image": `sky-arrow-${kind}`,
            "icon-rotate": ["get", "rotation"],
            "icon-rotation-alignment": "map",
            "icon-allow-overlap": true,
            "icon-ignore-placement": true,
          },
        });
      }
      map.addSource(SKY_LABEL_SOURCE, { type: "geojson", data: emptySky() });
      map.addLayer({
        id: "sky-names",
        type: "symbol",
        source: SKY_LABEL_SOURCE,
        filter: ["has", "name"],
        layout: {
          "text-field": ["get", "name"],
          // The stock light/dark styles serve these glyph ranges.
          "text-font": ["DIN Pro Medium", "Arial Unicode MS Regular"],
          "text-size": 12,
          "text-offset": [0, -1],
          "text-allow-overlap": true,
        },
        paint: {
          "text-color": ["match", ["get", "kind"], "sunrise", SUNRISE_COLOR, SUNSET_COLOR],
          "text-halo-color": "#ffffff",
          "text-halo-width": 1.5,
        },
      });
      ensureTrailLayer(map, trailsRef.current);
      ensureHikeLayer(map, hikesRef.current);
      setLoaded(true);
      reportCenter();
    });
    // Rotating or resizing re-frames the stops, unless the viewer has moved the map themselves.
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const { stops: s, routeGeometry: r, readOnly: ro } = fitDataRef.current;
        if (userMovedRef.current || !fittedRef.current || flowRef.current || s.length === 0) return;
        fitMapToPoints(map, unwrapForFit(fitTargets(s, r)), viewPadding(ro), { duration: 0 });
      }, 200);
    };
    window.addEventListener("resize", onResize);
    map.on("remove", () => { clearTimeout(resizeTimer); window.removeEventListener("resize", onResize); });
    map.on("moveend", reportCenter);
    // Redraw the (zoom-smoothed) route when the zoom level changes; the saved geometry is never altered.
    map.on("zoomend", () => {
      if (simplifyBucket(map.getZoom()) !== drawnBucketRef.current) drawRoute(map, routeGeometryRef.current, drawnBucketRef);
    });
    map.on("click", (e) => {
      const target = e.originalEvent.target as HTMLElement | null;
      if (target?.closest(`.${MARKER_CLASS}`)) return; // marker clicks select, they don't drop pins
      // A double-click/tap zooms: the pin waits a moment and is dropped only if no second click follows.
      const at = { lat: e.lngLat.lat, lng: wrapLng(e.lngLat.lng) };
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
      clickTimerRef.current = setTimeout(() => { clickTimerRef.current = null; handlersRef.current.onMapClick(at); }, DOUBLE_CLICK_MS);
    });
    map.on("dblclick", () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    });
    mapRef.current = map;
    const suggestionMarkers = suggestionMarkersRef.current;
    return () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
      popupRef.current?.remove();
      popupRef.current = null;
      suggestionMarkers.clear(); // their dots go with this map
      flowRef.current?.cancel();
      flowRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // Created once; onUnavailable is only used at creation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Route line; fit the view the first time a route arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    drawRoute(map, routeGeometry, drawnBucketRef);
    const key = routeKey(routeGeometry);
    const fit = decideFit({ prevCount: prevStopCountRef.current, count: stops.length, route: key, fittedRoute: fittedRouteRef.current, fitted: fittedRef.current });
    if (fit) {
      // A route frames itself; without one (before Optimize) the stops are framed.
      const points: LngLat[] = unwrapForFit(fit === "route" ? routeGeometry! : stops.map((s): LngLat => [s.lng, s.lat]));
      const bounds = new mapboxgl.LngLatBounds(points[0], points[0]);
      for (const c of points) bounds.extend(c);
      map.fitBounds(bounds, { padding: viewPadding(readOnly), duration: 0, maxZoom: 14 }); // stops almost on top of each other would otherwise zoom to the maximum
      fittedRef.current = true;
    }
    // Forgotten while no route is drawn, so the same route coming back (Undo) is framed again.
    fittedRouteRef.current = fit === "route" ? key : key === null ? null : fittedRouteRef.current;
    prevStopCountRef.current = stops.length;
    // Only the stop count matters here (not their positions), so a drag does not reframe the map.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, routeGeometry, readOnly, stops.length]);

  // A running water flow is dropped as soon as the stops or the route change under it (an edit, Undo, another Optimize).
  const stopsSig = stops.map((s) => `${s.id}:${s.lat},${s.lng}`).join("|");
  const flowRouteKey = routeKey(routeGeometry);
  useEffect(() => {
    return () => {
      flowRef.current?.cancel();
      flowRef.current = null;
    };
  }, [stopsSig, flowRouteKey]);

  // After a successful Optimize: show every stop, wait for that move to end, then run the water along the route.
  // Waits for the route if it has not arrived yet; a run id that never found a route within 10 s is dropped.
  useEffect(() => {
    const map = mapRef.current;
    const id = routeFlowId ?? 0;
    if (!map || !loaded || !id || id === flowHandledRef.current) return;
    if (flowSeenRef.current.id !== id) flowSeenRef.current = { id, at: Date.now() };
    if (!routeGeometry || routeGeometry.length < 2) {
      if (Date.now() - flowSeenRef.current.at > 10_000) flowHandledRef.current = id;
      return;
    }
    flowHandledRef.current = id;
    flowRef.current?.cancel();
    const points: LngLat[] = unwrapForFit([...stops.map((s): LngLat => [s.lng, s.lat]), ...routeGeometry]);
    const reducedMotion = motionReduced();
    const run = startRouteFlow(map, {
      points,
      padding: viewPadding(readOnly),
      reducedMotion,
      source: ROUTE_SOURCE,
      hideLayers: ["route-casing", "route-line"],
      // Just above the route, under the labels (like the route itself); the sky layers if the style has no labels.
      beforeId: firstLabelLayerId(map.getStyle()?.layers) ?? (map.getLayer("sky-sunrise") ? "sky-sunrise" : undefined),
      onEnd: () => { if (flowRef.current === run) flowRef.current = null; },
    });
    flowRef.current = run;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- starts per run id (or when the route arrives), not on stop edits
  }, [loaded, routeFlowId, routeGeometry]);

  // Hike lines (the selected stop's and toggled-on ones): a separate dotted layer, never the route. Emptied when there are none, and put back if a style reload dropped it.
  const trails = useMemo(() => trailLines(stops), [stops]);
  useEffect(() => {
    hikesRef.current = hikes;
    trailsRef.current = trails;
    const map = mapRef.current;
    if (!map || !loaded) return;
    const apply = () => {
      ensureTrailLayer(map, trailsRef.current);
      ensureHikeLayer(map, hikesRef.current);
    };
    apply();
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
    };
  }, [loaded, hikes, trails]);

  // Sunrise/sunset lines for the selected stop; redrawn after each zoom so they stay SKY_LINE_PX long.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    const update = () => {
      const data = skyData(sky, map.getZoom());
      (map.getSource(SKY_SOURCE) as mapboxgl.GeoJSONSource | undefined)?.setData(data.lines);
      (map.getSource(SKY_LABEL_SOURCE) as mapboxgl.GeoJSONSource | undefined)?.setData(data.labels);
    };
    update();
    map.on("zoomend", update);
    return () => {
      map.off("zoomend", update);
    };
  }, [loaded, sky]);

  // "Move stops": lock or unlock every stop marker. Locking in the middle of a drag drops that drag.
  useEffect(() => {
    moveStopsCtrlRef.current?.setPressed(moveStops);
    for (const [id, marker] of stopMarkersRef.current) {
      marker.setDraggable(moveStops);
      if (!moveStops && draggingRef.current.has(id)) {
        droppedDragsRef.current.add(id);
        restoreMarker(marker, fitDataRef.current.stops, id);
      }
    }
  }, [moveStops]);

  // Numbered stop markers (draggable only while "Move stops" is on), diffed by stop id so a state update never destroys a marker mid-drag.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const markers = stopMarkersRef.current;
    stopIdsRef.current = new Set(stops.map((s) => s.id));
    const { add, keep, remove } = diffIds(markers.keys(), stops.map((s) => s.id));
    for (const id of remove) {
      if (draggingRef.current.has(id)) continue; // leave it alone until the drag ends
      markers.get(id)?.remove();
      markers.delete(id);
    }
    const addSet = new Set(add);
    const keepSet = new Set(keep);
    stops.forEach((s, i) => {
      const label = `Stop ${i + 1}: ${s.name}`;
      const selected = s.id === selectedId;
      if (keepSet.has(s.id)) {
        const marker = markers.get(s.id)!;
        if (draggingRef.current.has(s.id)) return;
        const el = marker.getElement();
        const ll = marker.getLngLat();
        if (ll.lng !== s.lng || ll.lat !== s.lat) marker.setLngLat([s.lng, s.lat]);
        if (el.textContent !== String(i + 1)) el.textContent = String(i + 1);
        // Toggle only our ring classes: mapbox owns the rest of the element's classes.
        // Each write is skipped when the element already holds the value (this runs on every stops change, e.g. typing in the editor).
        const setClass = (name: string, on: boolean) => { if (el.classList.contains(name) !== on) el.classList.toggle(name, on); };
        setClass("ring-2", selected);
        setClass("ring-route", selected);
        setClass("text-black/75", s.visited);
        setClass("text-white", !s.visited);
        const color = stopColor(s);
        if (markerColors.get(el) !== color) { el.style.background = color; markerColors.set(el, color); } // the browser rewrites the style string, so the last value written is remembered instead
        const setAttr = (name: string, value: string) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };
        setAttr("aria-label", label);
        setAttr("aria-pressed", String(selected));
        setAttr("role", "button"); // Mapbox sets role=img on markers, which would drop the button semantics
        if (el.title !== label) el.title = label;
      } else if (addSet.has(s.id)) {
        const el = markerElement(`${STOP_MARKER_CLASS} ${TOUCH_HIT_STOP} ${textClass(s.visited)} ${selected ? "ring-2 ring-route" : ""}`, label, String(i + 1));
        const color = stopColor(s);
        el.style.background = color;
        markerColors.set(el, color);
        el.setAttribute("aria-pressed", String(selected));
        const id = s.id;
        el.addEventListener("click", () => handlersRef.current.onStopClick(id));
        el.addEventListener("mousedown", () => {
          if (!moveStopsRef.current) return;
          // Mapbox only hears a release over its own canvas. One over a button or panel on top of the map would leave the
          // drag running, with the marker following a pointer that holds nothing: drop that drag and end it.
          window.addEventListener("mouseup", (up) => {
            const canvas = mapRef.current?.getCanvasContainer();
            if (!canvas || canvas.contains(up.target as Node)) return;
            if (draggingRef.current.has(id)) droppedDragsRef.current.add(id);
            canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: up.button, clientX: up.clientX, clientY: up.clientY }));
          }, { once: true });
        });
        const marker = new mapboxgl.Marker({ element: el, draggable: moveStopsRef.current }).setLngLat([s.lng, s.lat]).addTo(map);
        el.setAttribute("role", "button");
        marker.on("dragstart", () => {
          draggingRef.current.add(id);
          // A press made before the lock still turns into a drag: Mapbox only stops listening for new presses.
          if (!moveStopsRef.current) droppedDragsRef.current.add(id);
        });
        // Mapbox keeps following the pointer of a dropped drag until it is released.
        marker.on("drag", () => { if (droppedDragsRef.current.has(id)) restoreMarker(marker, fitDataRef.current.stops, id); });
        marker.on("dragend", () => {
          draggingRef.current.delete(id);
          const dropped = droppedDragsRef.current.delete(id);
          if (!stopIdsRef.current.has(id)) {
            // The stop was deleted mid-drag: the deferred removal never got another effect run.
            marker.remove();
            markers.delete(id);
            return;
          }
          if (dropped) {
            restoreMarker(marker, fitDataRef.current.stops, id);
            setRedraw((n) => n + 1);
            return;
          }
          // A fanned marker is drawn at its true point plus the fan offset, but Mapbox drags from the true point: the
          // spot the owner dropped it on is the drawn one.
          const { x: ox, y: oy } = marker.getOffset();
          const { lat, lng } = map.unproject(map.project(marker.getLngLat()).add(new mapboxgl.Point(ox, oy)));
          marker.setLngLat([lng, lat]).setOffset([0, 0]);
          handlersRef.current.onStopMove?.(id, { lat, lng: wrapLng(lng) });
        });
        markers.set(id, marker);
      }
    });
  }, [stops, selectedId, redraw]);

  // Display-only: fan out stop markers that overlap on screen at the current zoom (stored coordinates are untouched).
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const update = () => {
      const markers = stopMarkersRef.current;
      const pts = stops.filter((s) => markers.has(s.id)).map((s) => {
        const p = map.project([s.lng, s.lat]);
        return { id: s.id, x: p.x, y: p.y };
      });
      const fan = fanOffsets(pts);
      for (const [id, m] of markers) {
        if (draggingRef.current.has(id)) continue;
        const o = fan.get(id);
        m.setOffset(o ? [o.dx, o.dy] : [0, 0]);
      }
    };
    update();
    map.on("zoomend", update);
    return () => {
      map.off("zoomend", update);
    };
  }, [stops, loaded, redraw]);

  // Remove all stop markers on unmount (the map teardown also drops them; this clears our bookkeeping).
  useEffect(() => {
    const markers = stopMarkersRef.current;
    return () => {
      for (const m of markers.values()) m.remove();
      markers.clear();
    };
  }, []);

  // Faint suggestion markers (bigger when highlighted from the panel). Hovering/focusing one shows a photo popup
  // (the panel card has its own, beside the list); only one popup exists at a time. Markers are matched by osmId: a
  // changed list only adds, removes and reorders the difference, and a highlight only resizes dots in place.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const hidePopup = () => {
      popupRef.current?.remove();
      popupRef.current = null;
      popupIdRef.current = null;
    };
    const popupContent = (s: Suggestion) => createSuggestionPopupContent(s, () => loadPlacePhoto({ key: s.osmId, name: s.name, lat: s.lat, lng: s.lng }));
    const showPopup = (s: Suggestion) => {
      hidePopup();
      popupRef.current = new mapboxgl.Popup({ closeButton: false, closeOnClick: false, closeOnMove: false, offset: 14, maxWidth: "220px", className: "suggestion-popup" })
        .setLngLat([s.lng, s.lat])
        .setDOMContent(popupContent(s))
        .addTo(map);
      popupIdRef.current = s.osmId;
    };
    const markers = suggestionMarkersRef.current;
    const listed = new Set(suggestions.map((s) => s.osmId));
    for (const [id, m] of markers) {
      if (listed.has(id)) continue;
      if (popupIdRef.current === id) hidePopup();
      m.marker.remove();
      markers.delete(id);
    }
    if (suggestions.length === 0) seenSuggestionsRef.current.clear();
    let fresh = 0;
    const added = new Set<HTMLElement>();
    for (const s of suggestions) {
      let entry = markers.get(s.osmId);
      if (!entry) {
        const el = markerElement(`${TOUCH_HIT_DOT} rounded-full border-2 border-white bg-accent shadow`, `Suggestion: ${s.name}`);
        if (!seenSuggestionsRef.current.has(s.osmId)) {
          seenSuggestionsRef.current.add(s.osmId);
          el.classList.add("anim-dot-in");
          el.style.animationDelay = `${Math.min(fresh++, 10) * 45}ms`;
        }
        const made = { el, suggestion: s, marker: new mapboxgl.Marker({ element: el }).setLngLat([s.lng, s.lat]).addTo(map) };
        const show = () => showPopup(made.suggestion);
        el.addEventListener("click", () => {
          hidePopup(); // touch has no mouseleave; the place card shows the photo from here
          handlersRef.current.onSuggestionClick?.(made.suggestion.osmId);
        });
        // Pointer events, ignoring touch: a hover-added popup makes iOS WebKit swallow the tap's click.
        el.addEventListener("pointerenter", (e) => isHoverPointer(e) && show());
        el.addEventListener("focus", show);
        el.addEventListener("keydown", (e) => { if (e.key === "Escape") hidePopup(); });
        el.addEventListener("pointerleave", hidePopup);
        el.addEventListener("blur", hidePopup);
        markers.set(s.osmId, made);
        added.add(el);
        entry = made;
      } else if (entry.suggestion !== s) {
        if (entry.suggestion.lat !== s.lat || entry.suggestion.lng !== s.lng) {
          entry.marker.setLngLat([s.lng, s.lat]);
          if (popupIdRef.current === s.osmId) popupRef.current?.setLngLat([s.lng, s.lat]);
        }
        const old = entry.suggestion;
        if (old.name !== s.name) setElementLabel(entry.el, `Suggestion: ${s.name}`);
        entry.suggestion = s;
        // An open popup is rewritten when something it says changed (popularity arrives after the list does).
        if (popupIdRef.current === s.osmId && (old.name !== s.name || old.kind !== s.kind || old.popularity !== s.popularity)) {
          popupRef.current?.setDOMContent(popupContent(s));
        }
      }
      const big = s.osmId === highlightedSuggestionId;
      for (const c of ["h-5", "w-5"]) entry.el.classList.toggle(c, big);
      for (const c of ["h-3.5", "w-3.5", "opacity-70"]) entry.el.classList.toggle(c, !big);
    }
    // A re-rank reorders kept dots too. The focused dot (else the one with the popup) is the one the others move around.
    const dots = suggestions.flatMap((s) => markers.get(s.osmId)?.el ?? []);
    const keep = dots.find((el) => el === document.activeElement) ?? markers.get(popupIdRef.current ?? "")?.el;
    // Putting an element back in the page restarts its CSS animation, so a dot that has already appeared gives it up.
    orderElements(dots, keep, (el) => { if (!added.has(el)) el.classList.remove("anim-dot-in"); });
  }, [suggestions, highlightedSuggestionId]);

  // Every stop's parking lot (the route drives there): a small "P" with the lot name, merged when lots coincide. Plain DOM markers (no map layer).
  // Rebuilt only when the set of lots changes; a selection change only toggles the emphasis class. The stop's own marker stays at the stop.
  const lots = groupLots(stops, selectedId);
  const lotsRef = useRef(lots);
  const lotSig = lotSignature(lots);
  const lotSelSig = lots.map((g) => (g.selected ? "1" : "0")).join("");
  useEffect(() => { lotsRef.current = lots; }); // first, so the effects below read this render's lots
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const made = lotsRef.current.map((g) => {
      const el = document.createElement("span");
      el.className = `${MARKER_CLASS} lot-marker${g.selected ? " lot-marker-selected" : ""}`;
      el.textContent = "P";
      const label = document.createElement("span");
      label.className = "lot-label";
      label.textContent = g.label;
      el.append(label);
      el.setAttribute("role", "img"); // decorative: not focusable, named for screen readers
      el.setAttribute("aria-label", g.ariaLabel);
      return new mapboxgl.Marker({ element: el }).setLngLat([g.lng, g.lat]).addTo(map);
    });
    lotMarkersRef.current = made;
    return () => {
      for (const m of made) m.remove();
      lotMarkersRef.current = [];
    };
  }, [lotSig, loaded]);
  useEffect(() => {
    lotMarkersRef.current.forEach((m, i) => m.getElement().classList.toggle("lot-marker-selected", lotsRef.current[i]?.selected ?? false));
  }, [lotSelSig, lotSig, loaded]);
  // Zoomed far out the labels would overlap: only the P shows (CSS keys off this attribute). In between, a label that would overlap
  // an earlier visible one (the selected lot first) is hidden too; recomputed from the screen positions when the map moves or zooms.
  useEffect(() => {
    const map = mapRef.current;
    const box = containerRef.current;
    if (!map || !box) return;
    const update = () => {
      box.dataset.lotLabels = map.getZoom() >= LOT_LABEL_MIN_ZOOM ? "on" : "off";
      const gs = lotsRef.current;
      const hidden = hiddenLotLabels(gs.map((g) => { const p = map.project([g.lng, g.lat]); return { x: p.x, y: p.y, width: estimateLabelWidth(g.label), selected: g.selected }; }));
      lotMarkersRef.current.forEach((m, i) => m.getElement().classList.toggle("lot-label-hidden", hidden[i] ?? false));
    };
    update();
    map.on("moveend", update);
    map.on("zoomend", update);
    return () => { map.off("moveend", update); map.off("zoomend", update); };
  }, [lotSig, lotSelSig, loaded]);

  // The temporary pin.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    pendingMarkerRef.current?.remove();
    pendingMarkerRef.current = pending
      ? new mapboxgl.Marker({ element: markerElement(PENDING_CLASS, "Selected place on the map") }).setLngLat([pending.lng, pending.lat]).addTo(map)
      : null;
  }, [pending]);

  // Fly to a requested point (new nonce = new request).
  const flyNonce = flyTo?.nonce;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !flyTo) return;
    if (flyTo.area) {
      // A trip name's place only replaces the world view; it never undoes where the viewer has moved to.
      if (userMovedRef.current) return;
      const b = flyTo.area.bbox;
      if (b) map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: viewPadding(readOnly), maxZoom: 11 });
      else map.flyTo({ center: [flyTo.lng, flyTo.lat], zoom: 10, padding: viewPadding(readOnly) });
      return;
    }
    minZoomRef.current = { zoom: 12, until: Date.now() + 1000 };
    map.flyTo({ center: [flyTo.lng, flyTo.lat], zoom: Math.max(map.getZoom(), 12), padding: viewPadding(readOnly) });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the request nonce only
  }, [flyNonce]);

  // Selecting a stop (or opening/closing its drawer) centres it, and the arrows around it, in the uncovered part of the map.
  // Runs after the fly-to effect so a stop opened from the list keeps that zoom-in; a plain marker click keeps the zoom.
  const skyLat = sky?.lat;
  const skyLng = sky?.lng;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || skyLat === undefined || skyLng === undefined) return;
    const phone = window.matchMedia("(max-width: 1023px)").matches;
    const drawer = phone ? null : document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Edit "]');
    map.easeTo({
      center: [skyLng, skyLat],
      zoom: Math.max(map.getZoom(), Date.now() <= minZoomRef.current.until ? minZoomRef.current.zoom : 0),
      padding: selectionPadding(viewPadding(readOnly), drawer?.offsetWidth ?? 0),
    });
    minZoomRef.current = { zoom: 0, until: 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-centre per selected stop and drawer state only
  }, [loaded, skyLat, skyLng, drawerOpen]);

  // mapbox-gl.css sets `.mapboxgl-map { position: relative }` on the container, which beats Tailwind's
  // `absolute` and collapses it to zero height. The wrapper does the positioning; the container just fills it.
  return (
    <div className="absolute inset-0">
      <div ref={containerRef} data-testid="map" className="h-full w-full" />
      {mapNotice && <MapNotice slot={noticeSlot}>{mapNotice}</MapNotice>}
      {moveStops && stops.length > 0 && <MapNotice slot={noticeSlot}>{MOVE_STOPS_HINT}</MapNotice>}
    </div>
  );
}
