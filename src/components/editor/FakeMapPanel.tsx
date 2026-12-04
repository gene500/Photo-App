"use client";

import { motionReduced } from "@/lib/reduced-motion";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bearingEndpoint, wrapLng } from "@/lib/geo";
import { estimateLabelWidth, groupLots, hiddenLotLabels } from "@/lib/lot-markers";
import { fanOffsets } from "@/lib/marker-fan";
import { inSight, latLngToPercent, nearestLng, pixelToLatLng, previewFrame, type Bounds, type Frame } from "@/lib/map-bounds";
import { loadPlacePhoto } from "@/lib/place-photo-cache";
import { SUNRISE_COLOR, SUNSET_COLOR } from "@/lib/sky";
import { STOP_MARKER_CLASS, stopColor } from "@/lib/stop-style";
import { ACCESS_TRAIL_COLOR } from "@/lib/map-theme";
import { trailLines } from "@/lib/trail-lines";
import type { LngLat, Suggestion } from "@/lib/types";
import type { MapViewProps } from "./map-types";
import { FLOW_TOTAL_MS } from "./route-flow";
import { isHoverPointer } from "./hover-pointer";
import { createSuggestionPopupContent } from "./suggestion-popup";
import { previewInsets } from "./view-padding";
import { fitTargets, ZOOM_FIT_LABEL, ZOOM_FIT_SVG } from "./zoom-fit";
import { MOVE_STOPS_HINT, MOVE_STOPS_LABEL, MOVE_STOPS_SVG } from "./move-stops";
import { MapNotice } from "./MapNotice";

/**
 * The fake-map test build only (`testViewport`): a fixed view, so fake geocoding (lat 36-38, lng -121..-118) always lands
 * on screen and e2e clicks map to stable coordinates. Everyone else sees a view framed on their own trip.
 */
const FAKE_BOUNDS: Bounds = { minLat: 36, maxLat: 38, minLng: -121, maxLng: -118 };
const FAKE_CENTRE = { lat: 37, lng: -119.5 };
/** Used when there is nothing to frame: nothing is drawn then. */
const WORLD: Bounds = { minLat: -90, maxLat: 90, minLng: -180, maxLng: 180 };
/** The preview as laid out before it is measured (and for the fixed test view). */
const UNMEASURED = { size: { width: 1000, height: 600 }, fit: { top: 0, right: 0, bottom: 0, left: 0 }, covered: { top: 0, right: 0, bottom: 0, left: 0 } };
const SKY_LINE_PX = 90;

/** Mounts the same DOM popup body the real map uses, so e2e exercises the real content builder. */
function SuggestionPopup({ suggestion, left, top }: { suggestion: Suggestion; left: number; top: number }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const { osmId, name, lat, lng, kind, popularity } = suggestion;
    hostRef.current?.replaceChildren(
      createSuggestionPopupContent({ name, kind, popularity }, () => loadPlacePhoto({ key: osmId, name, lat, lng })),
    );
  }, [suggestion]);
  return (
    <div
      ref={hostRef}
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full overflow-hidden rounded-xl shadow-lg ring-1 ring-border"
      style={{ left: `${left}%`, top: `calc(${top}% - 14px)` }}
    />
  );
}

const SKY_LINE_KM = 30;

/** No-network stand-in for Mapbox GL: the simple preview shown when the live map is off, and the map of the e2e tests. */
export function FakeMapPanel({ stops, routeGeometry, pending, suggestions = [], highlightedSuggestionId, selectedId, flyTo, readOnly, sky, hikes, routeFlowId, onMapClick, onStopClick, onSuggestionClick, onCenterChange, noticeSlot, testViewport = false }: MapViewProps & { testViewport?: boolean }) {
  // The suggestion whose dot is hovered or focused; the panel's highlighted card also opens its popup.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // Test view only: it is fixed and already frames every test stop, so "Zoom to fit" just counts the presses (e2e asserts on it).
  const [fitCount, setFitCount] = useState(0);
  // Test view only: the "Move stops" toggle as on the real map, for its looks and layout (nothing here can be dragged).
  const [moveStops, setMoveStops] = useState(false);

  // Water-flow after Optimize: "running" while the sweep plays, "done" after (at once with reduced motion, which draws no sweep).
  // The preview already frames every stop, so there is no zoom to do. Edits to the stops or route end it early.
  const hasRoute = (routeGeometry?.length ?? 0) >= 2;
  const sig = `${stops.map((s) => `${s.id}:${s.lat},${s.lng}`).join("|")}#${routeGeometry ? `${routeGeometry.length}:${routeGeometry[0]}:${routeGeometry[routeGeometry.length - 1]}` : ""}`;
  const [flowState, setFlowState] = useState<{ phase: "running" | "done" | null; handled: number; sig: string }>({ phase: null, handled: routeFlowId ?? 0, sig });
  let cur = flowState;
  if (cur.sig !== sig) {
    cur = { ...cur, sig, phase: cur.phase === "running" ? "done" : cur.phase };
    setFlowState(cur);
  }
  if (routeFlowId && routeFlowId !== cur.handled && hasRoute) {
    const reduced = typeof window !== "undefined" && motionReduced();
    cur = { phase: reduced ? "done" : "running", handled: routeFlowId, sig };
    setFlowState(cur);
  }
  const flow = cur.phase;
  const flowRun = cur.handled;
  useEffect(() => {
    if (flow !== "running") return;
    const t = setTimeout(() => setFlowState((f) => (f.phase === "running" && f.handled === flowRun ? { ...f, phase: "done" } : f)), FLOW_TOTAL_MS);
    return () => clearTimeout(t);
  }, [flow, flowRun]);

  // The preview's size and what floats over it, to frame the trip in the part that can be seen.
  const rootRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(UNMEASURED);
  useLayoutEffect(() => {
    if (testViewport) return;
    const measure = () => {
      // Read off the ref here: the lint rule then knows this state comes from a layout measurement.
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect || !(rect.width > 0 && rect.height > 0)) return;
      const next = { size: { width: rect.width, height: rect.height }, ...previewInsets(readOnly) };
      setView((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (rootRef.current) observer?.observe(rootRef.current);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
  }, [testViewport, readOnly, sig]);
  // Framed on what the live map frames (stops and route), plus the parking lots and access trails drawn around them.
  const content = useMemo<LngLat[]>(() => [
    ...fitTargets(stops, routeGeometry),
    ...trailLines(stops).flatMap((t) => t.geometry),
    ...stops.flatMap((s): LngLat[] => (s.access ? [[s.access.lng, s.access.lat]] : [])),
  ], [stops, routeGeometry]);
  // The view a pin was clicked in is held, so that a click never moves the preview under the pointer.
  const viewKey = `${sig}@${view.size.width}x${view.size.height}`;
  const [clicked, setClicked] = useState<{ at: { lat: number; lng: number }; frame: Frame; key: string } | null>(null);
  const frame = testViewport ? null : previewFrame({ content, pending, flyTo, held: clicked?.key === viewKey ? clicked : null, ...view });
  /** Nothing of the viewer's to show: no centre is reported and a click places nothing. */
  const blank = !testViewport && !frame;
  const bounds = testViewport ? FAKE_BOUNDS : frame?.bounds ?? WORLD;
  const midLng = (bounds.minLng + bounds.maxLng) / 2;
  const pos = (p: { lat: number; lng: number }) => latLngToPercent(bounds, testViewport ? p : { lat: p.lat, lng: nearestLng(p.lng, midLng) });
  const { size } = view;
  const px = (p: { lat: number; lng: number }) => { const at = pos(p); return { x: (at.left * size.width) / 100, y: (at.top * size.height) / 100 }; };
  const centre = testViewport ? FAKE_CENTRE : frame?.centre;
  const centreLat = centre?.lat;
  const centreLng = centre?.lng;
  // null: there is no centre to search around (also takes back one reported earlier, once what it showed is gone).
  useEffect(() => {
    onCenterChange?.(centreLat !== undefined && centreLng !== undefined ? { lat: centreLat, lng: centreLng } : null);
  }, [centreLat, centreLng, onCenterChange]);
  // Test view: 30 km (it never changes scale). Otherwise about the same length on screen whatever the scale.
  const skyKm = testViewport ? SKY_LINE_KM : (SKY_LINE_PX * (bounds.maxLat - bounds.minLat) * 111.32) / size.height;
  // A dot that cannot be seen is not drawn, so keyboard focus never lands out of sight (the list still shows the suggestion).
  const shownSuggestions = testViewport ? suggestions : suggestions.filter((s) => frame && inSight(frame.bounds, s, size, view.covered));
  const routePoints = (routeGeometry ?? [])
    .map(([lng, lat]) => pos({ lat, lng }))
    .map((p) => `${p.left},${p.top}`)
    .join(" ");

  const skyLines = sky
    ? ([["sunrise", sky.sunrise, SUNRISE_COLOR], ["sunset", sky.sunset, SUNSET_COLOR]] as const).flatMap(([name, bearing, color]) => {
        if (bearing === null) return [];
        const [lng, lat] = bearingEndpoint(sky, bearing, skyKm);
        const a = pos(sky);
        const b = pos({ lat, lng });
        // Arrowhead 45% of the way out, pointing back at the stop (the light travels from the sun to it).
        const ax = a.left + (b.left - a.left) * 0.45;
        const ay = a.top + (b.top - a.top) * 0.45;
        const len = Math.hypot(b.left - a.left, b.top - a.top) || 1;
        const ux = (a.left - b.left) / len;
        const uy = (a.top - b.top) / len;
        const tip = [ax + ux * 1.2, ay + uy * 1.2];
        const l = [ax - ux * 1.2 - uy * 1, ay - uy * 1.2 + ux * 1];
        const r = [ax - ux * 1.2 + uy * 1, ay - uy * 1.2 - ux * 1];
        return [{ name, bearing, color, points: `${a.left},${a.top} ${b.left},${b.top}`, arrow: `${tip} ${l} ${r}` }];
      })
    : [];

  // Display-only: stops whose markers overlap are fanned out (the test view is treated as 1000x600 px).
  const fan = fanOffsets(stops.map((s) => ({ id: s.id, ...px(s) })));

  // While the water runs the route itself is drawn in behind it (the real map trims the line the same way).
  const running = flow === "running";
  const revealing = running ? { className: "route-reveal", pathLength: 100 } : {};
  // Every stop's parking lot (the route drives there), merged when they coincide; every stop's own marker stays at the stop.
  const lots = groupLots(stops, selectedId);
  // Labels that would overlap are hidden (the P stays).
  const lotLabelHidden = hiddenLotLabels(lots.map((g) => ({ ...px(g), width: estimateLabelWidth(g.label), selected: g.selected })));
  const popupId = hoveredId ?? highlightedSuggestionId;
  const popupSuggestion = shownSuggestions.find((s) => s.osmId === popupId);

  return (
    <div
      ref={rootRef}
      data-testid="map"
      data-route-flow={flow ?? undefined}
      data-fit-count={fitCount}
      className={`relative h-full min-h-[50vh] w-full overflow-hidden bg-[#d8d1bd] short-landscape:ml-[clamp(17.5rem,40%,23.75rem)] short-landscape:w-[calc(100%-clamp(17.5rem,40%,23.75rem))] ${readOnly || blank ? "" : "cursor-crosshair"}`}
      onClick={(e) => {
        if (blank) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const p = pixelToLatLng(bounds, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
        if (!frame) return onMapClick(p);
        const at = { lat: Math.max(-90, Math.min(90, p.lat)), lng: wrapLng(p.lng) };
        setClicked({ at, frame, key: viewKey });
        onMapClick(at);
      }}
    >
      <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
        {routePoints && <polyline key={`c${running ? flowRun : 0}`} data-testid="route-casing" {...revealing} points={routePoints} fill="none" stroke="#ffffff" strokeOpacity={0.85} strokeWidth={1.1} strokeLinecap="round" strokeLinejoin="round" />}
        {routePoints && <polyline key={`l${running ? flowRun : 0}`} data-testid="route-line" {...revealing} points={routePoints} fill="none" stroke="#a8834b" strokeWidth={0.6} strokeLinecap="round" strokeLinejoin="round" />}
        {routePoints && flow === "running" && (
          <polyline key={flowRun} data-testid="route-flow" className="route-flow-line" points={routePoints} pathLength={100} fill="none" stroke="#8fd3f7" strokeOpacity={0.9} strokeWidth={0.9} strokeLinecap="round" strokeLinejoin="round" />
        )}
        {trailLines(stops).map((t) => (
          <polyline key={`trail-${t.id}`} data-testid="access-trail" data-stop-id={t.id} data-mapped={t.mapped}
            points={t.geometry.map(([lng, lat]) => pos({ lat, lng })).map((p) => `${p.left},${p.top}`).join(" ")}
            fill="none" stroke={ACCESS_TRAIL_COLOR} strokeWidth={0.4} strokeDasharray="1.2 0.9" strokeLinejoin="round" />
        ))}
        {(hikes ?? []).filter((h) => h.geometry.length >= 2).map((h) => (
          <polyline key={h.id} data-testid="hike-line" data-stop-id={h.id} data-points={h.geometry.length}
            points={h.geometry.map(([lng, lat]) => pos({ lat, lng })).map((p) => `${p.left},${p.top}`).join(" ")}
            fill="none" stroke="#3f6b3a" strokeWidth={0.5} strokeDasharray="0.01 1.3" strokeLinecap="round" strokeLinejoin="round" />
        ))}
        {skyLines.map((l) => (
          <g key={l.name}>
            <polyline data-testid={`sky-line-${l.name}`} data-bearing={l.bearing} points={l.points} fill="none" stroke={l.color} strokeWidth={0.5} strokeDasharray="1.5 1" strokeLinecap="round" />
            <polygon data-testid={`sky-arrow-${l.name}`} points={l.arrow} fill={l.color} />
          </g>
        ))}
      </svg>
      {stops.map((s, i) => {
        const p = pos(s);
        const o = fan.get(s.id);
        return (
          <button
            key={s.id}
            type="button"
            aria-label={`Stop ${i + 1}: ${s.name}`}
            aria-pressed={s.id === selectedId}
            title={s.name}
            className={`map-marker absolute -translate-x-1/2 -translate-y-1/2 ${STOP_MARKER_CLASS} touch:before:absolute touch:before:-inset-[9px] touch:before:content-[''] ${s.visited ? "text-black/75" : "text-white"} ${
              s.id === selectedId ? "ring-2 ring-route" : ""
            }`}
            style={{
              left: o ? `calc(${p.left}% + ${o.dx.toFixed(1)}px)` : `${p.left}%`,
              top: o ? `calc(${p.top}% + ${o.dy.toFixed(1)}px)` : `${p.top}%`,
              background: stopColor(s),
            }}
            onClick={(e) => {
              e.stopPropagation();
              onStopClick(s.id);
            }}
          >
            {i + 1}
          </button>
        );
      })}
      {lots.map((g, gi) => (
        <span
          key={`${g.lat},${g.lng}`}
          role="img"
          aria-label={g.ariaLabel}
          className={`lot-marker pointer-events-none absolute -translate-x-1/2 -translate-y-1/2${g.selected ? " lot-marker-selected" : ""}${lotLabelHidden[gi] ? " lot-label-hidden" : ""}`}
          style={{ left: `${pos(g).left}%`, top: `${pos(g).top}%` }}
        >
          P<span className="lot-label">{g.label}</span>
        </span>
      ))}
      {shownSuggestions.map((s) => (
        <button
          key={s.osmId}
          type="button"
          aria-label={`Suggestion: ${s.name}`}
          title={s.name}
          className={`map-marker absolute -translate-x-1/2 -translate-y-1/2 touch:before:absolute touch:before:-inset-[17px] touch:before:content-[''] rounded-full border-2 border-white bg-accent shadow ${
            s.osmId === highlightedSuggestionId ? "h-5 w-5 opacity-100" : "h-3.5 w-3.5 opacity-70"
          }`}
          style={{ left: `${pos(s).left}%`, top: `${pos(s).top}%` }}
          onPointerEnter={(e) => isHoverPointer(e) && setHoveredId(s.osmId)}
          onFocus={() => setHoveredId(s.osmId)}
          onPointerLeave={() => setHoveredId(null)}
          onBlur={() => setHoveredId(null)}
          onKeyDown={(e) => { if (e.key === "Escape") setHoveredId(null); }}
          onClick={(e) => {
            e.stopPropagation();
            setHoveredId(null);
            onSuggestionClick?.(s.osmId);
          }}
        />
      ))}
      {popupSuggestion && <SuggestionPopup suggestion={popupSuggestion} left={pos(popupSuggestion).left} top={pos(popupSuggestion).top} />}
      {pending && (
        <span
          role="img"
          aria-label="Selected place on the map"
          className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[#3b3226] shadow-md"
          style={{ left: `${pos(pending).left}%`, top: `${pos(pending).top}%` }}
        />
      )}
      {testViewport && stops.length > 0 && (
        <div className="zoom-fit-ctrl zoom-fit-fake" onClick={(e) => e.stopPropagation()}>
          <button type="button" aria-label={ZOOM_FIT_LABEL} title={ZOOM_FIT_LABEL} onClick={() => setFitCount((n) => n + 1)} dangerouslySetInnerHTML={{ __html: ZOOM_FIT_SVG }} />
        </div>
      )}
      {testViewport && !readOnly && stops.length > 0 && (
        <div className="move-stops-ctrl move-stops-fake" onClick={(e) => e.stopPropagation()}>
          <button type="button" aria-label={MOVE_STOPS_LABEL} aria-pressed={moveStops} title={MOVE_STOPS_LABEL} onClick={() => setMoveStops((v) => !v)} dangerouslySetInnerHTML={{ __html: MOVE_STOPS_SVG }} />
        </div>
      )}
      {testViewport && !readOnly && moveStops && stops.length > 0 && <MapNotice slot={noticeSlot}>{MOVE_STOPS_HINT}</MapNotice>}
      {testViewport ? (
        <p className="absolute bottom-1 right-1 text-xs text-[#4a4538]">Offline map preview</p>
      ) : blank ? (
        // The editor lays its own empty-trip hint over the map; only the shared page needs words here.
        readOnly && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-center" style={{ paddingTop: view.fit.top, paddingRight: view.fit.right, paddingBottom: view.fit.bottom, paddingLeft: view.fit.left }}>
            <p className="text-sm text-[#4a4538]">No stops to show yet.</p>
          </div>
        )
      ) : (
        <p className="pointer-events-none absolute right-1 text-xs text-[#4a4538]" style={{ bottom: view.covered.bottom + 4 }}>
          {readOnly ? "Simple preview: you can't move or zoom it." : "Simple preview: you can't zoom it or drag stops."}
        </p>
      )}
    </div>
  );
}
