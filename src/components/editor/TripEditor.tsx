"use client";

import { noticeNotes } from "@/lib/notice-notes";
import { StartTimeControl } from "./StartTimeControl";
import { retickTarget } from "./swap-undo";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { WRITE_LANDED_EVENT } from "@/components/RefreshWhenStale";
import { useSettings } from "@/components/settings/SettingsProvider";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { btnGhost, btnSecondary } from "@/components/ui/styles";
import { trailLines } from "@/lib/trail-lines";
import { api } from "@/lib/api-client";
import { downsampleRoute, routeTooLongForSuggestions } from "@/lib/downsample";
import { adoptPrewarm, PREWARM_DELAY_MS, startPrewarm, type Prewarm } from "@/lib/suggestion-prewarm";
import { loadSuggestions, removeSuggestions, saveSuggestions } from "@/lib/suggestions-store";
import { prefetchPlacePhotos } from "@/lib/place-photo-cache";
import { useSuggestionWeather } from "@/lib/use-weather";
import { useHikes } from "@/lib/use-hike";
import { dismissLimitNotice, useLimitNotice } from "@/lib/limit-notice";
import { holdWeather } from "@/lib/weather-cache";
import { loadPopularityInBatches, POPULARITY_BATCH, rankSuggestions } from "@/lib/suggestion-popularity";
import { clampToSolarDay, computeArrivals, computeBestTimes, computeLotArrivals, formatClock } from "@/lib/best-time";
import { useMounted } from "@/lib/use-mounted";
import { fromTimeValue, toTimeValue } from "./StartTimeControl";
import { DEFAULT_SETTINGS } from "@/lib/settings";
import { useOfflineCopy, type Freshness } from "@/lib/use-offline-copy";
import { isExactOptimization } from "@/lib/optimize-schedule";
import { leadingVisited, pinVisitedFirst } from "@/lib/visited-run";
import { fromAnchor, planAnchor } from "@/lib/schedule-from-anchor";
import { localDateOnly } from "@/lib/dates";
import { routeSignature } from "@/lib/route-signature";
import { stopWalkMinutes } from "@/lib/walk-time";
import { defaultLightPref } from "@/lib/light-windows";
import { formatDistance, formatDuration } from "@/lib/format";
import { coordsLabel, haversineMeters } from "@/lib/geo";
import { getSkyInfo } from "@/lib/sky";
import type { LightPref, LngLat, Place, RouteResult, Stop, StopPriority, StopSource, Suggestion, Trip, TripMember, TripWithStops } from "@/lib/types";
import { MAX_ROUTE_WAYPOINTS, MAX_STOP_NAME, MAX_SUGGESTIONS_ROUTE_KM, longEnoughToSearch } from "@/lib/limits";
import type { StopPatch, TripPatch } from "@/lib/validation";
import { MapView } from "./MapView";
import { MapUsageBanner } from "@/components/ui/MapUsageBanner";
import { focusFirst, focusLost } from "@/lib/focus";
import { PlaceCard } from "./PlaceCard";
import { SearchBar } from "./SearchBar";
import { StopCard } from "./StopCard";
import { StopDrawer } from "./StopDrawer";
import { StopList } from "./StopList";
import { routePoints } from "@/lib/route-points";
import { useAccessResolver } from "./use-access-resolver";
import { removeTripCopy } from "@/lib/offline-store";
import { SYNC_STOPPED_GONE, useTripSync } from "./use-trip-sync";
import { geolocationSupported, getPosition, type PositionResult } from "@/lib/geolocation";
import { originNearStops } from "@/lib/optimize-origin";
import { TripPlan } from "./TripPlan";
import { TripPlanList } from "./TripPlanList";
import { StopsPanel } from "./StopsPanel";
import { SuggestionsPanel, type SuggestionsStatus } from "./SuggestionsPanel";
import { TripHeader } from "./TripHeader";

/** Hide suggestions that sit on top of an existing stop. */
const ALREADY_A_STOP_M = 100;
/** A lone stop within this distance of an earlier search point is already covered by that search's suggestions. */
const SAME_AREA_M = 15_000;
/** Alternatives for a stop are local: a tighter circle than the first-stop suggestions, and a short list. */
const ALTERNATIVES_RADIUS_KM = 10;
const MAX_ALTERNATIVES = 8;

type LatLng = { lat: number; lng: number };
/** A place being considered: a search result, a clicked spot, or a suggestion. */
type Pending = LatLng & { name: string; source: StopSource; osmId?: string; lightPref?: LightPref; resolving: boolean };

const NO_SUGGESTIONS: Suggestion[] = [];
const TRIP_GONE_MESSAGE = "Trip not found";
/** Shown in the drawer when a stop save found the trip gone: the typed text stays, so the message says why it cannot be saved. */
const NO_LONGER_SHARED_MESSAGE = "This trip is no longer shared with you, or it was deleted. Copy your text if you need it.";
const errorMessage = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
/** No answer, or a server error: the write may or may not have been saved. */
/** The reorder was refused because stops were added or removed elsewhere. */
const STOPS_CHANGED_MESSAGE = "Someone else added or removed a stop. The list was refreshed; try the new order again.";
const answerLost = (e: unknown) => {
  const status = (e as { status?: unknown }).status;
  return status === 0 || (typeof status === "number" && status >= 500);
};

/** While parking lots are still arriving, a route request waits for this much quiet, but never longer than the max since the first change it is holding back (25 stops looked up 3 at a time otherwise made a request per lot). */
const DIRECTIONS_DEBOUNCE_MS = 1200;
const DIRECTIONS_MAX_WAIT_MS = 5000;
/** Optimize waits at most this long for pending parking lots, then plans with what it has. */
const LOT_WAIT_MAX_MS = 8000;
/** After the lookups finish, one short pause lets React apply the last lot to the stops before Optimize reads them. */
const LOT_SETTLE_MS = 30;
/** How long the browser may take over the location prompt before Optimize says it is waiting. */
const LOCATION_HINT_MS = 2_000;

/** Sentences joined by ". ", without doubling a full stop that one of them already ends with; the last one keeps its own. */
function joinNotes(parts: (string | null)[]): string {
  const kept = parts.filter((t): t is string => !!t);
  // A single trailing dot is a sentence end and is not doubled; "..", "..." (an ellipsis) and a name that ends in a dot keep theirs.
  const trim = (t: string) => (/[^.]\.$/.test(t) ? t.slice(0, -1) : t);
  return kept.map((t, i) => (i < kept.length - 1 ? trim(t) : /\.$/.test(t) ? t : `${t}.`)).join(". ");
}

/** The stop fields a patch changed (the merge base sent with a checklist and the conflict bases are not fields of the stop). */
function patchKeys(patch: StopPatch): (keyof Stop)[] {
  return Object.keys(patch).filter((k) => k !== "shotChecklistBase" && k !== "base") as (keyof Stop)[];
}

/** Takes the server's `updatedAt` and `updatedByName` for a stop that was just saved, so the next save carries the right `expectedUpdatedAt`. */
function withFreshness(into: Stop, from: Stop): Stop {
  return { ...into, ...(from.updatedAt === undefined ? {} : { updatedAt: from.updatedAt }), ...(from.updatedByName === undefined ? {} : { updatedByName: from.updatedByName }) };
}

/** True when `a` carries an older stamp than `b`. */
function isOlder(a: Stop, b: Stop): boolean {
  return !!a.updatedAt && !!b.updatedAt && Date.parse(a.updatedAt) < Date.parse(b.updatedAt);
}

/** The message api-client gives when a request fails because the browser is offline or the server is unreachable. */
const OFFLINE_ERROR = /offline or the server can't be reached/;
const OPTIMIZED_ANNOUNCEMENT = "Route optimized. Undo is available.";

/** JSON with sorted keys, so two copies of the same data compare equal whatever order their keys were built in. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val,
  );
}

/** True when both are the same moment (or both absent), whatever their ISO spelling. */
function sameInstant(a: string | null, b: string | null): boolean {
  return a === b || (a !== null && b !== null && Date.parse(a) === Date.parse(b));
}

/** After leaving a trip: a full page load of the trips list, so no state of the trip you left stays in memory. */
function leaveToTrips() {
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload (see above)
  window.location.assign("/trips");
}

export function TripEditor({ initialTrip, userId, mapAllowed = true, mapUsageHigh = false, sharedMapOff }: { initialTrip: TripWithStops; /** Signed-in user; enables the offline copy. */ userId?: string; /** False: the real map is not started (monthly map-load budget); the offline preview shows. */ mapAllowed?: boolean; /** Show the "map usage is high" banner. */ mapUsageHigh?: boolean; /** Whether shared links have lost the live map; the banner says so. */ sharedMapOff?: boolean }) {
  const { stops: initialStops, ...initialFields } = initialTrip;
  const { settings } = useSettings();
  const { confirm, dialog } = useConfirm();
  const [trip, setTrip] = useState<Trip>(initialFields);
  const [stops, setStops] = useState<Stop[]>(initialStops);
  // --- Keeping local state and the server in step -----------------------------
  // Writes in flight and a counter that moves when one starts or ends. A fresher copy of the trip from the server
  // (the page refreshed itself after Back/Forward, a stale tab refetching) is merged into the live state only when no
  // write overlapped the request that fetched it: otherwise it may predate that write and would undo it.
  const writesRef = useRef(0);
  const epochRef = useRef(0);
  const staleRef = useRef(false);
  const aliveRef = useRef(true);
  const [idleTick, setIdleTick] = useState(0);
  const latestRef = useRef({ trip, stops });
  const adoptRef = useRef<(server: TripWithStops, epoch: number) => boolean>(() => false);
  const refetchRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  /** Runs a server write, counting it as in flight. A write that lands after the editor was left tells the list page to reload. */
  async function tracked<T>(fn: () => Promise<T>): Promise<T> {
    writesRef.current += 1;
    epochRef.current += 1;
    try {
      return await fn();
    } finally {
      writesRef.current -= 1;
      epochRef.current += 1;
      if (writesRef.current === 0) {
        if (aliveRef.current) setIdleTick((n) => n + 1);
        else window.dispatchEvent(new Event(WRITE_LANDED_EVENT));
      }
    }
  }
  /** The server said this tab's view is out of date (409, or a stop that is gone): fetch the trip again once nothing is in flight. */
  function markStale() {
    staleRef.current = true;
    setIdleTick((n) => n + 1);
  }
  const markStaleOn = (e: unknown) => {
    const status = (e as { status?: unknown }).status;
    if (status === 404 || status === 409 || answerLost(e)) markStale();
  };
  function adopt(server: TripWithStops, epoch: number): boolean {
    if (writesRef.current > 0 || epochRef.current !== epoch) return false;
    const { stops: serverStops, ...fields } = server;
    const sorted = [...serverStops].sort((a, b) => a.order - b.order);
    if (canon([fields, sorted]) !== canon([latestRef.current.trip, latestRef.current.stops])) {
      setTrip(fields);
      setStops(sorted);
    }
    return true;
  }
  /** A re-read that could not reach the server, to be tried again when the connection is back. */
  const rereadRef = useRef(false);
  async function refetchTrip() {
    const epoch = epochRef.current;
    try {
      const { trip: server } = await api.getTrip(trip.id);
      rereadRef.current = false;
      if (!adopt(server, epoch)) markStale(); // a write overlapped: ask again when it is done
    } catch (e) {
      // Offline: the earlier error message stands. The trip was deleted in another tab: say so instead of leaving a stale view.
      if ((e as { status?: unknown }).status === 404) setStopsError(TRIP_GONE_MESSAGE);
      else rereadRef.current = true;
    }
  }
  useEffect(() => {
    const onOnline = () => {
      if (!rereadRef.current) return;
      rereadRef.current = false;
      staleRef.current = true;
      setIdleTick((n) => n + 1);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);
  useEffect(() => {
    latestRef.current = { trip, stops };
    adoptRef.current = adopt;
    refetchRef.current = refetchTrip;
  });
  useEffect(() => {
    if (!staleRef.current || writesRef.current > 0) return;
    staleRef.current = false;
    void refetchRef.current();
  }, [idleTick]);
  // The page refreshed itself (Back/Forward showed a cached copy first): merge the fresh data instead of remounting, so typed
  // text, an open Edit trip form and requests in flight survive. It was requested when this editor opened (epoch 0).
  const incomingKey = useMemo(() => canon([initialFields, initialStops]), [initialTrip]); // eslint-disable-line react-hooks/exhaustive-deps
  const handledIncomingRef = useRef(incomingKey);
  useEffect(() => {
    if (handledIncomingRef.current === incomingKey) return;
    handledIncomingRef.current = incomingKey;
    if (!adoptRef.current(initialTrip, 0)) markStale();
  });
  /** Before an offline copy is stored: is what this tab shows what the server has? */
  async function verifyCopy(): Promise<Freshness> {
    if (writesRef.current > 0) return "unknown";
    const epoch = epochRef.current;
    try {
      const { trip: server } = await api.getTrip(trip.id);
      if (writesRef.current > 0 || epochRef.current !== epoch) return "unknown";
      const { stops: serverStops, ...fields } = server;
      if (canon([fields, serverStops]) === canon([trip, stops])) return "fresh";
      adopt(server, epoch); // this tab is behind: catch up (the copy is then saved from the new state)
      return "stale";
    } catch (e) {
      return (e as { status?: unknown }).status === 404 ? "gone" : "unknown";
    }
  }
  useOfflineCopy(trip, stops, userId, undefined, verifyCopy);
  // The outcome of the last route fetch, tagged with the waypoints it was for so a
  // stale result is never shown for different stops.
  const [routeResult, setRouteResult] = useState<{ key: string; route: RouteResult | null; error: string | null; dismissed: boolean } | null>(null);
  const [stopsError, setStopsError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  // Screen-reader announcements for results that otherwise only change the map (a stop added, a place picked, Optimize/Undo done).
  const [announcement, setAnnouncement] = useState("");
  /** Where the map puts its notices: in the top card column, under the search field. */
  const [noticeSlot, setNoticeSlot] = useState<HTMLDivElement | null>(null);
  const [sheetFull, setSheetFull] = useState(false); // the phone sheet is at full height, so what floats under the search bar is over its header
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const [cardId, setCardId] = useState<string | null>(null);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const drawerIdRef = useRef<string | null>(null);
  /** Whether the open drawer holds unsaved edits (reported by the drawer). */
  const drawerDirtyRef = useRef(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const deletingStopsRef = useRef(new Set<string>());
  const [flyTo, setFlyTo] = useState<(LatLng & { nonce: number; area?: { bbox?: [number, number, number, number] } }) | null>(null);
  // Tagged with the waypoints they were found for, like routeResult: a change of stops
  // makes them stale, so they are simply not shown (and a late response is dropped).
  const [suggestionsState, setSuggestionsState] = useState<{ key: string; items: Suggestion[]; status: SuggestionsStatus; error: string | null; shown?: number; /** Read back from sessionStorage after a reload: popularity was already ranked, so it is not asked for again. */ restored?: boolean } | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  /** True when the browser has not answered the location prompt for a couple of seconds (it may be waiting on the owner). */
  const [waitingForLocation, setWaitingForLocation] = useState(false);
  /** Counts up with each successful Optimize; on a new value the map zooms out to every stop and runs the water-flow animation. */
  const [routeFlowId, setRouteFlowId] = useState(0);
  const [undoing, setUndoing] = useState(false);
  // Remembered so the optimization can be undone. Only honoured while the list still
  // matches `appliedIds`, so any later add/remove/reorder retires it without bookkeeping.
  const [undo, setUndo] = useState<{
    previousIds: string[];
    appliedIds: string[];
    previousDepartAt: string | null;
    appliedDepartAt: string | null;
    previousOptimizedFor: string | null;
    /** The order was restored but the trip save failed: Undo stays offered until it goes through. */
    retry?: boolean;
  } | null>(null);
  // The start-time move is kept as an instant and written out at render, so it follows the time-format setting.
  const [optimizeNote, setOptimizeNote] = useState<{ moveAt: string | null; notes: (string | null)[]; idsKey: string; planKey: string } | null>(null);
  // Alternatives found for one stop, tagged with the stop and the waypoints they were found for (stale ones are not shown).
  const [alternativesState, setAlternativesState] = useState<{ stopId: string; key: string; items: Suggestion[]; status: SuggestionsStatus; error: string | null } | null>(null);
  const alternativesSeq = useRef(0);
  const suggestionsSeq = useRef(0);
  // The last swap, kept client-side so it can be undone once. Honoured only while the stop is still where the swap put it.
  const [swapNote, setSwapNote] = useState<{
    stopId: string;
    fromName: string;
    toName: string;
    previous: { name: string; lat: number; lng: number; source: StopSource; visited: boolean };
    /** What the swap wrote; Undo is offered only while the stop still matches all of it, so it cannot overwrite newer edits. */
    applied: LatLng & { name: string; visited: boolean; source: StopSource };
    lostPhoto: boolean;
    /** Later stops that were ticked visited and that the swap's visited:false unticked too; Undo ticks them again. */
    cascadedIds: string[];
  } | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const centerRef = useRef<LatLng | null>(null);
  // With no stops, a search needs the map's centre. "nothing": the offline preview has nothing to show, so it has none (and a click on it does nothing).
  const [mapCentre, setMapCentre] = useState<"unknown" | "known" | "nothing">("unknown");
  // A closed or finished place/stop card takes its focused button with it; the search box (always there) gets keyboard focus instead.
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => searchRef.current?.focus();
  // The marker that opened the stop card: Escape or Close hands focus back to it (the search box if it is gone).
  const markerOpenerRef = useRef<HTMLElement | null>(null);
  const focusMarkerOrSearch = useCallback(() => {
    const el = markerOpenerRef.current;
    markerOpenerRef.current = null;
    if (el && el.isConnected && el !== document.body) el.focus();
    else searchRef.current?.focus();
  }, []);
  const lookupSeq = useRef(0);
  const refocusAfterAddRef = useRef(false);
  const pendingRef = useRef<Pending | null>(null);
  // After a successful add the place card (with the focused Add stop button) is gone: if focus fell to the page, the search box gets it.
  // (Not if the user moved on while the add was in flight.)
  useEffect(() => {
    drawerIdRef.current = drawerId;
  }, [drawerId]);
  useEffect(() => {
    pendingRef.current = pending;
    if (!refocusAfterAddRef.current) return;
    refocusAfterAddRef.current = false;
    if (pending) return; // another place card opened meanwhile: leave focus with it
    if (focusLost()) focusSearch();
  }, [pending]);

  const handleCenter = useCallback((c: LatLng | null) => {
    centerRef.current = c;
    setMapCentre(c ? "known" : "nothing");
  }, []);

  // A trip with no stops opens on the world view; its name ("LA", "Yosemite") says where it is, so look it up once per
  // name and frame that place. The map itself ignores this once the viewer has moved it, and any stop takes over.
  const nameLocatedRef = useRef<string | null>(null);
  const noStops = stops.length === 0;
  const stopCountRef = useRef(stops.length);
  const optimizeRef = useRef<((opts?: { departAt: string | null }, quiet?: boolean) => Promise<void>) | null>(null);
  // Re-optimize after a stop is ticked: one debounced, quiet run at a time (see scheduleAutoOptimize).
  const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoRunningRef = useRef(false);
  const autoQueuedRef = useRef(false);
  /** Counts the user's own reorders: a quiet run, or a tick, that started before one no longer re-plans. */
  const manualOrderRef = useRef(0);
  /** The quiet run in flight: a manual Optimize waits for it so the two never overwrite each other. */
  const autoPromiseRef = useRef<Promise<void> | null>(null);
  /** The order save of a quiet run while it is in flight (a visited tick waits for it, so the server cascades by the final order). */
  const quietReorderRef = useRef<Promise<boolean> | null>(null);
  const autoRunRef = useRef<(() => Promise<void>) | null>(null);
  /** The start-time save in flight, if any: Optimize waits for it so it plans from the time just typed. It resolves to the saved departAt (undefined if the save failed). */
  const startSaveRef = useRef<Promise<string | null | undefined> | null>(null);
  // The start-time control's whole save chain (first save plus any newer pick saved after it) and the outcome of the newest save.
  const startChainRef = useRef<Promise<void> | null>(null);
  const startSavedRef = useRef<string | null | undefined>(undefined);
  /** Set from the Optimize click until the run ends, so a second click (while waiting for the start-time save) is ignored. */
  const optimizeClickRef = useRef(false);
  const [optimizeWaiting, setOptimizeWaiting] = useState(false);
  // Whether the first start was saved.
  const firstStartSavedRef = useRef(false);
  useEffect(() => () => { if (autoTimerRef.current) clearTimeout(autoTimerRef.current); }, []);
  // Any stop settles the question for good: deleting it later must not re-frame the map.
  useEffect(() => {
    if (noStops) return;
    nameLocatedRef.current = trip.name.trim();
  }, [noStops, trip.name]);
  // A lookup that failed (offline, say) is tried again when the browser reports the connection is back.
  const [locateRetry, setLocateRetry] = useState(0);
  useEffect(() => {
    const retry = () => setLocateRetry((n) => n + 1);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);
  // The "offline or the server can't be reached" banner goes away when the browser reports the connection is back
  // (the next successful action clears an error banner too); the dismiss button works as before.
  // A route that failed to load is fetched again at the same moment (routeRetry is in the directions effect's deps).
  const [routeRetry, setRouteRetry] = useState(0);
  /** A stop save found that this person can no longer open the trip: the same "no longer shared" state the poll shows. */
  const [tripGone, setTripGone] = useState(false);
  const routeFailedRef = useRef(false);
  useEffect(() => {
    routeFailedRef.current = routeResult !== null && routeResult.error !== null;
  });
  useEffect(() => {
    const clearOffline = () => {
      if (routeFailedRef.current) setRouteRetry((n) => n + 1);
      setStopsError((prev) => (prev !== null && OFFLINE_ERROR.test(prev) ? null : prev));
      setRouteResult((r) => (r && r.error !== null && OFFLINE_ERROR.test(r.error) ? { ...r, dismissed: true } : r));
    };
    window.addEventListener("online", clearOffline);
    return () => window.removeEventListener("online", clearOffline);
  }, []);
  useEffect(() => {
    const name = trip.name.trim();
    if (!noStops || !longEnoughToSearch(name) || nameLocatedRef.current === name) return;
    let live = true;
    const timer = setTimeout(() => {
      nameLocatedRef.current = name;
      api.locate(name).then(
        ({ area }) => {
          if (!live || !area) return;
          // The name only frames the map; it never adds a stop.
          setFlyTo({ lat: area.lat, lng: area.lng, nonce: Date.now(), area: { bbox: area.bbox } });
        },
        () => { nameLocatedRef.current = null; }, // a failed lookup may be retried; it never shows an error
      );
    }, 700);
    return () => { live = false; clearTimeout(timer); };
  }, [trip.name, noStops, locateRetry]);

  // Route through the stops in order. A string key so edits that don't move anything
  // (visited, notes) don't refetch. Fewer than 2 stops means no route at all.
  const waypointKey = useMemo(() => JSON.stringify(routePoints(stops)), [stops]);
  // The live route runs from the last visited stop (the owner is there now) to the end: the legs already driven are not drawn or counted.
  const routeAnchor = planAnchor(stops);
  const routeCoords = useMemo(() => (routeAnchor === 0 ? waypointKey : JSON.stringify(routePoints(stops.slice(routeAnchor)))), [stops, routeAnchor, waypointKey]);
  const routeKey = `${routeAnchor}|${routeCoords}`;
  // The Optimize stale-result guard uses the stops' own places (not the lot-aware key above), so a parking lot
  // arriving mid-run does not discard the result; adding, removing, reordering or moving a stop still does.
  const ownPlacesKey = useMemo(() => JSON.stringify(stops.map((s) => [s.id, s.lat, s.lng])), [stops]);
  const ownPlacesKeyRef = useRef(ownPlacesKey);
  useEffect(() => {
    ownPlacesKeyRef.current = ownPlacesKey;
  }, [ownPlacesKey]);
  const idsKey = useMemo(() => stops.map((s) => s.id).join(","), [stops]);
  const idsKeyRef = useRef(idsKey);
  useEffect(() => {
    idsKeyRef.current = idsKey;
  }, [idsKey]);
  // What the optimizer reads besides positions (including the trip date and which stops are visited): a change to it mid-flight makes the result stale.
  const prefsKey = useMemo(() => JSON.stringify([trip.plannedDate, stops.map((s) => [s.lightPref, s.priority, s.dwellMinutes, s.visited])]), [trip.plannedDate, stops]);
  // What an optimize note was written for: the date and each stop's light, priority and dwell, whatever the order. Editing any of them
  // makes the note stale (it would describe a plan that no longer applies), the same fields that un-optimize the route.
  const planKey = useMemo(() => JSON.stringify([trip.plannedDate, stops.map((s) => [s.id, s.lightPref, s.priority, s.dwellMinutes]).sort((a, b) => (a[0] < b[0] ? -1 : 1))]), [trip.plannedDate, stops]);
  const prefsKeyRef = useRef(prefsKey);
  useEffect(() => {
    prefsKeyRef.current = prefsKey;
  }, [prefsKey]);
  // Generated suggestions stay on the page whatever happens to the stops (the tag only says which search made them);
  // a new search happens when the owner asks, or when a lone stop moves somewhere the list does not cover.
  const freshSuggestions = suggestionsState;
  const suggestionsStateRef = useRef(suggestionsState);
  useEffect(() => {
    suggestionsStateRef.current = suggestionsState;
  }, [suggestionsState]);
  // After a reload the finished list comes back from sessionStorage (read in an effect, not in the initial state, so the
  // server and first client render agree). This effect is declared before the single-stop search below, so that search sees
  // the restored list through the ref and does not fetch again. No network call is made here.
  const restoredRef = useRef<typeof suggestionsState>(null);
  useEffect(() => {
    if (suggestionsStateRef.current) return;
    const saved = loadSuggestions(trip.id);
    if (!saved) return;
    const restored = { key: saved.key, items: saved.items, status: "done" as const, error: null, restored: true };
    restoredRef.current = restored;
    suggestionsStateRef.current = restored;
    // Deliberate: reading storage must wait until after hydration (see above).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSuggestionsState(restored);
  }, [trip.id]);
  // Keep the saved copy in step with the list (a Dismiss or Accept saves again). Only a fully ranked list is saved (`shown` is
  // set while popularity is still revealing it), so a reload never freezes a half-ranked one. A search in flight leaves the saved copy
  // alone; one that failed but kept the old (complete) list on screen saves it again, so a Dismiss sticks; anything else clears it.
  useEffect(() => {
    if (!suggestionsState || suggestionsState === restoredRef.current) return;
    const { status, items, key, shown } = suggestionsState;
    if (status === "done") {
      if (shown === undefined) saveSuggestions(trip.id, { key, items });
      else removeSuggestions(trip.id);
    } else if (status === "error" && items.length > 0) saveSuggestions(trip.id, { key, items }); // the kept list is a complete one
    else if (status === "loading") return;
    else removeSuggestions(trip.id);
  }, [suggestionsState, trip.id]);
  // A place that is now a stop is not suggested again.
  // With no stops only a list found around the map for this empty trip shows (its key is "[]"); a list left from stops since deleted is hidden.
  const staleForEmpty = stops.length === 0 && freshSuggestions?.key !== waypointKey;
  const allSuggestions = useMemo(() => {
    const items = staleForEmpty ? undefined : freshSuggestions?.items;
    if (!items) return NO_SUGGESTIONS;
    const kept = items.filter((x) => !stops.some((st) => haversineMeters(st, x) < ALREADY_A_STOP_M));
    return kept.length === items.length ? items : kept;
  }, [freshSuggestions?.items, staleForEmpty, stops]);
  // Only the first chunk is shown at first; the rest is revealed 5 at a time as popularity ranks it (undefined = all).
  const shownCount = freshSuggestions?.shown;
  const suggestions = useMemo(() => (shownCount === undefined ? allSuggestions : allSuggestions.slice(0, shownCount)), [allSuggestions, shownCount]);
  const suggestionsStatus: SuggestionsStatus = staleForEmpty ? "idle" : freshSuggestions?.status ?? (stops.length === 1 ? "loading" : "idle");
  const suggestionsError = staleForEmpty ? null : freshSuggestions?.error ?? null;
  // Places show up as soon as they are found; popularity then fills in 10 at a time and re-ranks the list.
  const suggestionItemsRef = useRef<Suggestion[]>(NO_SUGGESTIONS);
  useEffect(() => {
    suggestionItemsRef.current = allSuggestions;
  }, [allSuggestions]);
  const popularityKey = freshSuggestions?.status === "done" && !freshSuggestions.restored ? freshSuggestions.key : null;
  useEffect(() => {
    if (popularityKey === null) return;
    return loadPopularityInBatches(
      suggestionItemsRef.current,
      (counts, notable) => {
        setSuggestionsState((prev) =>
          prev && prev.key === popularityKey
            ? {
                ...prev,
                items: rankSuggestions(
                  prev.items.map((s) => ({
                    ...s,
                    ...(counts.has(s.osmId) ? { popularity: counts.get(s.osmId) } : {}),
                    ...(notable.has(s.osmId) ? { notable: notable.get(s.osmId) } : {}),
                  })),
                ),
                shown: prev.shown === undefined ? undefined : prev.shown + POPULARITY_BATCH,
              }
            : prev,
        );
      },
      () => setSuggestionsState((prev) => (prev && prev.key === popularityKey ? { ...prev, shown: undefined } : prev)),
    );
  }, [popularityKey]);
  // Weather is fetched last: it waits while places are being found or ranked (status "loading", or "done" with popularity still revealing).
  const suggestionsBusy = suggestionsStatus === "loading" || (freshSuggestions?.status === "done" && freshSuggestions.shown !== undefined);
  useEffect(() => {
    if (!suggestionsBusy) return;
    return holdWeather();
  }, [suggestionsBusy]);
  const suggestionWeather = useSuggestionWeather(suggestions, trip.plannedDate, !suggestionsBusy);
  // As soon as places are found, fetch their photos in the background so popups and cards open with the picture ready.
  useEffect(() => {
    if (suggestions.length === 0) return;
    return prefetchPlacePhotos(suggestions.map((s) => ({ key: s.osmId, name: s.name, lat: s.lat, lng: s.lng })));
  }, [suggestions]);
  /** A parking lot found by the resolver: copy only the lot onto the latest local stop, and only if the stop is still where it was looked up (a moved stop's old answer is dropped). */
  const mergeResolvedAccess = useCallback((stop: Stop) => {
    setStops((prev) =>
      prev.map((s) => (s.id === stop.id && s.lat === stop.lat && s.lng === stop.lng ? { ...s, access: stop.access, accessResolvedAt: stop.accessResolvedAt } : s)),
    );
  }, []);
  // Stops whose move is being saved: no lot lookup for them until the server has the new position (it would answer for the old one).
  const movingRef = useRef(new Set<string>());
  // Per stop with a move in flight: `seq` numbers its moves, `pending` counts unanswered saves, `saved` is the last place the server confirmed (what a failed latest move goes back to).
  const movesRef = useRef(new Map<string, { seq: number; pending: number; saved: Pick<Stop, "lat" | "lng" | "access" | "accessResolvedAt"> }>());
  const liveStopsRef = useRef(stops);
  const limitNotice = useLimitNotice();
  const resolver = useAccessResolver(stops, mergeResolvedAccess, { isHeld: (id) => movingRef.current.has(id) });
  const askedRouteRef = useRef(false); // a first route request has gone out
  const heldSinceRef = useRef<number | null>(null); // when the oldest held-back route change began waiting

  useEffect(() => {
    const coordinates = JSON.parse(routeCoords) as LngLat[];
    if (coordinates.length < 2) return;
    let cancelled = false;
    const load = () => {
      askedRouteRef.current = true;
      heldSinceRef.current = null;
      return api.directions(coordinates).then(
        ({ route: next }) => {
          if (cancelled) return;
          setRouteResult({ key: routeKey, route: next, error: null, dismissed: false });
        },
        (e: unknown) => {
          if (cancelled) return;
          setRouteResult({ key: routeKey, route: null, error: errorMessage(e, "Couldn't load the route"), dismissed: false });
        },
      );
    };
    // Parking lots still arriving each change the key: once a first request has gone out, wait a moment so lots that land
    // together make one request. The first draw, and any request with no lookup pending, goes out at once.
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (askedRouteRef.current && resolver.isBusy()) {
      const t = Date.now();
      heldSinceRef.current ??= t;
      timer = setTimeout(load, Math.max(0, Math.min(DIRECTIONS_DEBOUNCE_MS, heldSinceRef.current + DIRECTIONS_MAX_WAIT_MS - t)));
    } else void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `resolver` is a stable object; only the route changes refetch
  }, [routeKey, routeRetry]);

  // With a single stop there is no route to follow, so look around that stop automatically
  // (with two or more, suggestions follow the route and are found on request).
  useEffect(() => {
    const coordinates = JSON.parse(waypointKey) as LngLat[];
    if (coordinates.length !== 1) return;
    const [lng, lat] = coordinates[0];
    // A finished list that already covers this stop stays; only a stop that moved out of its reach searches again.
    const have = suggestionsStateRef.current;
    if (have?.status === "done" && (JSON.parse(have.key) as LngLat[]).some(([x, y]) => haversineMeters({ lat, lng }, { lat: y, lng: x }) < SAME_AREA_M)) return;
    let cancelled = false;
    // This search replaces any the owner asked for along the route: a late answer from that one must not overwrite this list.
    const prevSeq = suggestionsSeq.current;
    const seq = ++suggestionsSeq.current;
    api.suggestions({ around: [lng, lat] }, { enrich: false }).then(
      ({ suggestions: found }) => {
        if (cancelled || seq !== suggestionsSeq.current) return;
        const items = found; // places near a stop are hidden by the list filter, which follows the current stops
        setSuggestionsState({ key: waypointKey, items, status: "done", error: null, shown: POPULARITY_BATCH });
      },
      (e: unknown) => {
        if (cancelled || seq !== suggestionsSeq.current) return;
        setSuggestionsState({ key: waypointKey, items: [], status: "error", error: errorMessage(e, "Couldn't load suggestions. Please retry.") });
      },
    );
    return () => {
      cancelled = true;
      // Cancelled before anyone replaced it: give the number back, so the search it displaced can still write (else "Searching…" sticks).
      if (suggestionsSeq.current === seq) suggestionsSeq.current = prevSeq;
    };
  }, [waypointKey]);

  const enoughForRoute = stops.length >= 2;
  const current = enoughForRoute && routeResult?.key === routeKey ? routeResult : null;
  const activeRoute = current?.route ?? null;
  const activeRouteError = current?.error ?? null;
  // The unsaved Start time edit lives here so it survives a switch to another tab.
  const [startDraft, setStartDraft] = useState<string | null>(null);
  // Optimized only while the stored signature still matches the stops: any edit that matters turns it off by itself.
  const optimized = stops.length >= 2 && trip.routeOptimizedFor === routeSignature(trip.plannedDate, stops);
  const optimizeStale = !optimized && stops.length >= 2 && !!trip.routeOptimizedFor;
  // Once the route has been steady for a moment, fetch the place list quietly (popularity waits for the click), so
  // "Find photo spots" answers from what has already come in. Dropped when the stops change.
  const prewarmRef = useRef<{ key: string; prewarm: Prewarm } | null>(null);
  const askedKeyRef = useRef<string | null>(null); // the route "Find" last searched, so a pending prewarm does not repeat it
  useEffect(() => {
    if (!activeRoute) return;
    // The server refuses a route this long (400): no quiet search for it, and Find says so.
    if (routeTooLongForSuggestions(activeRoute.geometry)) return;
    // A list restored after a reload is already on screen: no quiet place search behind it (Find searches afresh if asked).
    const shown = suggestionsStateRef.current;
    if (shown?.restored && shown.key === waypointKey) return;
    const geometry = activeRoute.geometry;
    let entry: { key: string; prewarm: Prewarm } | null = null;
    const timer = setTimeout(() => {
      if (askedKeyRef.current === waypointKey) return;
      entry = { key: waypointKey, prewarm: startPrewarm(async () => {
          const r = await api.suggestions(downsampleRoute(geometry), { enrich: false });
          if (r.degraded) throw new Error("incomplete"); // a stand-in, not the full answer: Find searches again
          return r.suggestions;
        }) };
      prewarmRef.current = entry;
    }, PREWARM_DELAY_MS);
    return () => {
      clearTimeout(timer);
      if (entry && prewarmRef.current === entry) prewarmRef.current = null;
    };
  }, [activeRoute, waypointKey]);
  const legDurations = activeRoute ? activeRoute.legs.map((l) => l.duration) : null;

  // With no saved start time the trip starts now (fixed when the editor opened), on the trip's day.
  const mounted = useMounted();
  const [openedAt, setOpenedAt] = useState(() => new Date().toISOString());
  const defaultDepartAt = useMemo(
    () => (mounted ? fromTimeValue(trip.plannedDate, toTimeValue(openedAt), stops[0]?.lng) : null),
    [mounted, trip.plannedDate, openedAt, stops[0]?.lng], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const departAt = trip.departAt ?? defaultDepartAt;

  // With visited stops the plan starts at the last of them: today the clock restarts from when the owner last ticked a stop (or opened the editor), another day keeps the trip's start time.
  const [tickedAt, setTickedAt] = useState<string | null>(null);
  const anchorDepartAt = routeAnchor > 0 && mounted && trip.plannedDate === localDateOnly(new Date()) ? tickedAt ?? openedAt : null;
  const bestTimes = useMemo(
    () => fromAnchor((t, l) => computeBestTimes(t, l), { plannedDate: trip.plannedDate, departAt, stops }, legDurations, routeAnchor, anchorDepartAt),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- legDurations is derived from activeRoute
    [trip.plannedDate, departAt, stops, activeRoute, routeAnchor, anchorDepartAt],
  );
  const arrivals = useMemo(
    () => fromAnchor((t, l) => computeArrivals(t, l), { plannedDate: trip.plannedDate, departAt, stops }, legDurations, routeAnchor, anchorDepartAt),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- legDurations is derived from activeRoute
    [trip.plannedDate, departAt, stops, activeRoute, routeAnchor, anchorDepartAt],
  );

  // When the car reaches each stop's lot (the same as `arrivals` for a stop without one); `arrivals` is the subject, one walk later.
  const lotArrivals = useMemo(
    () => fromAnchor((t, l) => computeLotArrivals(t, l), { plannedDate: trip.plannedDate, departAt, stops }, legDurations, routeAnchor, anchorDepartAt),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- legDurations is derived from activeRoute
    [trip.plannedDate, departAt, stops, activeRoute, routeAnchor, anchorDepartAt],
  );

  // The header's export payload: rebuilt only when what it reads changes (the header re-renders for unrelated state such as typing the trip name).
  const exportData = useMemo(() => ({
      stops,
      route: activeRoute?.geometry ?? null,
      pdf: {
        departAt: departAt ? new Date(departAt) : null,
        totalDistanceM: activeRoute?.distance ?? null,
        totalDurationS: activeRoute?.duration ?? null,
        trails: trailLines(stops),
        stops: stops.map((s, i) => ({ name: s.name, lat: s.lat, lng: s.lng, notes: s.notes, shotNotes: s.shotNotes, lightPref: s.lightPref, arrival: arrivals[i] ?? null, lotArrival: lotArrivals[i] ?? null, source: s.source, visited: s.visited, priority: s.priority, access: s.access, walkMeters: s.access?.walkMeters ?? null })),
      },
  }), [stops, activeRoute, departAt, arrivals, lotArrivals]);

  async function saveTrip(patch: TripPatch) {
    await tracked(async () => {
      try {
        const { trip: updated } = await api.updateTrip(trip.id, patch);
        setTrip(updated);
        // The tab title follows a rename (the page title was set when it loaded).
        document.title = `${updated.name} · Photo Op Planner`;
      } catch (e) {
        // A 404 is shown by the header's own banner; a re-read would raise a second "Trip not found" alert.
        if ((e as { status?: unknown }).status !== 404) markStaleOn(e);
        throw e;
      }
    });
  }

  async function addStop(input: { name: string; lat: number; lng: number; source: StopSource; lightPref?: LightPref }) {
    return tracked(() => addStopInner(input));
  }

  /** Places whose add got no usable answer, each with the stop ids known before it was sent. */
  const lostAddsRef = useRef(new Map<string, Set<string>>());

  async function addStopInner(input: { name: string; lat: number; lng: number; source: StopSource; lightPref?: LightPref }) {
    const place = `${input.lat},${input.lng}`;
    const knownIds = new Set(latestRef.current.stops.map((s) => s.id));
    try {
      // The last add of this place may have reached the server after all: look before sending it again.
      const before = lostAddsRef.current.get(place);
      if (before) {
        const { trip: server } = await api.getTrip(trip.id);
        lostAddsRef.current.delete(place);
        const arrived = server.stops.find((s) => !before.has(s.id) && haversineMeters(s, input) < 1);
        if (arrived) {
          setStops((prev) => (prev.some((s) => s.id === arrived.id) ? prev : [...prev, arrived]));
          setStopsError(null);
          setAnnouncement(`${arrived.name} was already added.`);
          return arrived;
        }
      }
      // Only a changed default is sent; otherwise the server's own default (30) applies, exactly as before.
      const dwell = settings.defaultDwellMinutes === DEFAULT_SETTINGS.defaultDwellMinutes ? {} : { dwellMinutes: settings.defaultDwellMinutes };
      // The server refuses a name over 200 characters (a long search result); shorten it here instead of failing the add.
      // It measures the composed (NFC) form, so compose first.
      const composed = input.name.normalize("NFC");
      const name = composed.length > MAX_STOP_NAME ? composed.slice(0, MAX_STOP_NAME).trimEnd() : composed;
      const { stop } = await api.addStop(trip.id, { ...dwell, ...input, name });
      setStops((prev) => [...prev, stop]);
      setStopsError(null);
      const count = stopCountRef.current + 1;
      const nowFull = count >= MAX_ROUTE_WAYPOINTS ? " The trip is now full." : "";
      setAnnouncement(`Added ${stop.name}. ${count} ${count === 1 ? "stop" : "stops"} in your trip.${nowFull}`);
      if (stops.length === 0 && trip.departAt === null && !firstStartSavedRef.current) {
        firstStartSavedRef.current = true;
        void saveFirstStart(stop.lng);
      }
      return stop;
    } catch (e) {
      markStaleOn(e);
      if (answerLost(e) && !lostAddsRef.current.has(place)) lostAddsRef.current.set(place, knownIds);
      setStopsError(errorMessage(e, "Couldn't add the stop"));
      return null;
    }
  }

  /**
   * A new trip is created without a start time (it has no stops, so no solar day yet). With its first stop the start is
   * saved as now on the planned day at that stop, so shared and offline views show the same start as this editor.
   */
  async function saveFirstStart(lng: number) {
    const now = new Date();
    const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const iso = fromTimeValue(trip.plannedDate, clock, lng);
    if (!iso) return;
    try {
      await saveTrip({ departAt: iso });
    } catch (e) {
      firstStartSavedRef.current = false;
      setStopsError(errorMessage(e, "Couldn't save the start time"));
    }
  }

  // --- Picking a place -------------------------------------------------------

  /** Map click: show the pin immediately, then name it (falling back to coordinates). */
  async function pickPoint(p: LatLng) {
    const seq = ++lookupSeq.current;
    setCardId(null);
    setPending({ ...p, name: "Looking up place…", source: "manual", resolving: true });
    let name: string;
    try {
      name = (await api.reverseGeocode(p.lat, p.lng)).place.name;
    } catch {
      name = coordsLabel(p);
    }
    if (seq === lookupSeq.current) {
      setPending({ ...p, name, source: "manual", resolving: false });
      setAnnouncement(`Selected ${name}. Use Add stop to include it.`);
    }
  }

  function selectSearchResult(place: Place) {
    lookupSeq.current++; // cancel any in-flight click lookup
    setCardId(null);
    setPending({ lat: place.lat, lng: place.lng, name: place.name, source: "manual", resolving: false });
    setAnnouncement(`Selected ${place.name}. Use Add stop to include it.`);
    setFlyTo({ lat: place.lat, lng: place.lng, nonce: Date.now() });
  }

  function pickSuggestion(osmId: string) {
    const s = suggestions.find((x) => x.osmId === osmId);
    if (!s) return;
    lookupSeq.current++;
    setCardId(null);
    setPending({ lat: s.lat, lng: s.lng, name: s.name, source: "suggested", osmId: s.osmId, lightPref: defaultLightPref(s.kind, settings.suggestionLightPref), resolving: false });
    setAnnouncement(`Selected ${s.name}. Use Add stop to include it.`);
  }

  async function addPending() {
    // A synchronous guard: several clicks in one tick would all pass the `adding` state, which only changes on the next render.
    if (!pending || pending.resolving || addingRef.current) return;
    // A place that already became a stop (accepted from the panel while its card was open) is not added a second time.
    if (pending.osmId && latestRef.current.stops.some((st) => haversineMeters(st, pending) < ALREADY_A_STOP_M)) {
      takeSuggestion(pending.osmId);
      setPending((cur) => (cur === pending ? null : cur));
      return;
    }
    addingRef.current = true;
    setAdding(true);
    let placed: Stop | null;
    try {
      placed = await addStop({ name: pending.name, lat: pending.lat, lng: pending.lng, source: pending.source, lightPref: pending.lightPref });
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
    if (!placed) return;
    if (pending.osmId) takeSuggestion(pending.osmId);
    // Only close the card we added from; the user may have opened another meanwhile.
    const added = pending;
    setPending((cur) => (cur === added ? null : cur));
    // The card unmounts on the next render, so the focus check waits for that (see the effect on `pending`).
    refocusAfterAddRef.current = pendingRef.current === null || pendingRef.current === added;
  }

  // --- Stops -----------------------------------------------------------------

  /** Apply an order-by-id map onto the latest state and re-sort by it, without
   *  touching any other field — safe against a concurrent mutation (e.g.
   *  toggling Visited) that lands on `stops` while a reorder is in flight. */
  function applyOrder(orderById: Map<string, number>) {
    setStops((cur) =>
      cur
        .map((s) => ({ ...s, order: orderById.get(s.id) ?? s.order }))
        .sort((a, b) => a.order - b.order),
    );
  }

  const reorderSeq = useRef(0);
  // The last order the server is known to hold, and the order saves still unanswered: once they have all answered and the
  // newest one failed, the list goes back to that order rather than to an earlier move that was never saved.
  const savedOrderRef = useRef({ seq: 0, byId: new Map<string, number>() });
  const reordersInFlightRef = useRef(0);
  const failedReorderRef = useRef(0);

  /** Resolves true when the new order was saved (false: reverted, error shown). */
  async function reorder(ids: string[], announce = false, movedId?: string, quiet = false): Promise<boolean> {
    return tracked(() => reorderInner(ids, announce, movedId, quiet));
  }

  async function reorderInner(requested: string[], announce: boolean, movedId?: string, quiet = false): Promise<boolean> {
    // Visited stops stay first, as the server also enforces; only the unvisited ones take the requested order.
    const ids = pinVisitedFirst(stops, requested);
    const seq = ++reorderSeq.current;
    const previousOrderById = new Map(stops.map((s) => [s.id, s.order]));
    if (reordersInFlightRef.current === 0) savedOrderRef.current = { seq: seq - 1, byId: previousOrderById };
    reordersInFlightRef.current += 1;
    // Applied onto the latest state so an edit that landed since this render is never reverted.
    applyOrder(new Map(ids.map((id, order) => [id, order])));
    try {
      // A user's order made while a quiet re-plan is saving its own is sent after it, so the server keeps the user's.
      if (!quiet && quietReorderRef.current) await quietReorderRef.current;
      const { stops: reordered } = await api.reorderStops(trip.id, ids);
      const byId = new Map(reordered.map((s) => [s.id, s.order]));
      if (seq > savedOrderRef.current.seq) savedOrderRef.current = { seq, byId };
      // A newer drag has been sent since: its answer decides the order, not this one.
      if (seq === reorderSeq.current) {
        applyOrder(byId);
        setStopsError(null);
        if (announce) announceMove(previousOrderById, ids, reordered, movedId);
      }
      return true;
    } catch (e) {
      markStaleOn(e);
      if (seq !== reorderSeq.current) return false; // superseded: do not revert over the newer order
      failedReorderRef.current = seq;
      applyOrder(previousOrderById);
      if (!quiet) setStopsError((e as { status?: unknown }).status === 409 ? STOPS_CHANGED_MESSAGE : errorMessage(e, "Couldn't save the new order"));
      return false;
    } finally {
      reordersInFlightRef.current -= 1;
      if (reordersInFlightRef.current === 0 && failedReorderRef.current === reorderSeq.current) applyOrder(savedOrderRef.current.byId);
    }
  }

  /** A drag or keyboard reorder by the user: it wins over a background re-plan that is pending, queued or in flight. */
  function userReorder(ids: string[], movedId?: string) {
    manualOrderRef.current += 1;
    if (autoTimerRef.current) { clearTimeout(autoTimerRef.current); autoTimerRef.current = null; }
    autoQueuedRef.current = false;
    void reorder(ids, true, movedId);
  }

  /** Says which stop moved where (a drag or keyboard reorder changes nothing else a screen reader would hear). */
  function announceMove(previous: Map<string, number>, ids: string[], saved: Stop[], movedId?: string) {
    const before = [...previous.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    let first = 0;
    while (first < ids.length && before[first] === ids[first]) first++;
    if (first >= ids.length) return;
    let last = ids.length - 1;
    while (last > first && before[last] === ids[last]) last--;
    // The stop the user moved is known from the drag; guessing from the order is ambiguous for a one-step move (two stops swap places).
    const moved = movedId && ids.includes(movedId) ? movedId : before[first] === ids[last] ? ids[last] : ids[first];
    const name = latestRef.current.stops.find((s) => s.id === moved)?.name ?? "Stop";
    // The position the server saved, which can differ from the one asked for (another tab ticked a stop, which stays first).
    const savedIds = [...saved].sort((a, b) => a.order - b.order).map((s) => s.id);
    const result = savedIds.includes(moved) ? savedIds : ids;
    const position = result.indexOf(moved) + 1;
    const spot = `position ${position} of ${result.length}.`;
    setAnnouncement(position === before.indexOf(moved) + 1 ? `${name} stayed at ${spot}` : `Moved ${name} to ${spot}`);
  }

  /** `opts.departAt` is a start time just saved that this render may not show yet; it is used instead of `trip.departAt`. */
  async function optimizeRoute(opts?: { departAt: string | null }, quiet = false) {
    if (optimizing || stops.length < 2) return;
    const startKey = idsKey;
    const startPlaces = ownPlacesKey;
    const startPrefs = prefsKey;
    const startPlan = planKey;
    const before = stops;
    const previousDepartAt = opts ? opts.departAt : trip.departAt;
    const previousOptimizedFor = trip.routeOptimizedFor ?? null;
    // A quiet run is dropped, at whatever step it has reached, once the user reorders the stops themselves.
    const startManualOrder = manualOrderRef.current;
    const overtaken = () => quiet && manualOrderRef.current !== startManualOrder;
    // A background run (quiet) shows no busy state and no error: on any failure the order is simply left as it was.
    if (!quiet) setOptimizing(true);
    if (!quiet) setOptimizeNote(null);
    try {
      // Visited stops are behind the owner: they stay where they are, and the last of them is the fixed start of the re-plan.
      const done = leadingVisited(before);
      const anchor = Math.max(done - 1, 0);
      const head = before.slice(0, anchor);
      const tail = before.slice(anchor);
      // The re-plan starts at the last visited stop: when the current route says the owner got there. The optimizer adds that stop's dwell itself.
      // anchorDepartAt does not wait for a route, so a re-plan right after a tick never falls back to the trip's start time.
      const anchorArrival = done > 1 ? (anchorDepartAt ? new Date(anchorDepartAt) : lotArrivals[anchor]) : null;
      // With no saved start the Start time field shows "now": plan from that, not from sunrise, so the answer matches what is on screen.
      const planFrom = anchorArrival ? anchorArrival.toISOString() : (previousDepartAt ?? departAt);
      if (done >= before.length) {
        if (quiet) return;
        setOptimizeNote({ moveAt: null, notes: ["Every stop is already visited, so there is nothing left to reorder"], idsKey: startKey, planKey: startPlan });
        return;
      }
      // Two stops have nothing to reorder, so without a light preference to plan the start time around Optimize only records the state.
      // (The visited anchor does not count: only the unvisited stops are being planned.)
      // With one, the optimizer still runs: it keeps the order and searches the start time, as it does for three or more.
      if (tail.length < 2 || (tail.length === 2 && before.slice(done).every((s) => s.lightPref === "any"))) {
        await saveTrip({ routeOptimizedFor: routeSignature(trip.plannedDate, before) });
        setRouteFlowId((n) => n + 1);
        return;
      }
      // Only a click-driven run with nothing visited yet starts from the owner's position (the browser asks now, never on load).
      // With visited stops the last of them is the anchor and the position is ignored. Any failure just optimizes without it.
      let position: PositionResult | null = null;
      if (!quiet && locationWillBeUsed(done, tail.length)) {
        const hint = setTimeout(() => setWaitingForLocation(true), LOCATION_HINT_MS);
        try {
          position = await getPosition();
        } finally {
          clearTimeout(hint);
          setWaitingForLocation(false);
        }
      }
      // A position far from every stop (a trip planned elsewhere) says nothing about where this trip starts: leave it out.
      const farAway = !!position?.ok && !originNearStops(position, tail);
      const origin = position?.ok && !farAway ? { lat: position.lat, lng: position.lng } : undefined;
      const locationNote = farAway
        ? "Your location is far from this trip, so it was not used."
        : position && !position.ok ? "Couldn't get your location, optimized without it."
        : !quiet && settings.startFromLocation && !position ? locationSkipReason(done, tail.length) : null;
      const result = await api.optimizeOrder(routePoints(tail), {
        ...(origin ? { origin } : {}),
        stops: tail.map((s) => ({ lightPref: s.lightPref, priority: s.priority, dwellMinutes: s.dwellMinutes, ...(stopWalkMinutes(s) > 0 ? { walkMinutes: stopWalkMinutes(s) } : {}) })),
        plannedDate: trip.plannedDate,
        ...(planFrom ? { departAt: planFrom } : {}),
        focus: settings.optimizeFocus,
        // A trip under way keeps its start: the order and the notes are worked out for the time that will actually apply.
        // A background run only reorders: it never moves the start time (nothing the owner asked for).
        ...(done > 0 || quiet ? { fixDeparture: true } : {}),
      });
      if (overtaken()) return;
      // A malformed answer (an index outside the stops, or a repeat) is refused rather than crashing on it.
      if (!Array.isArray(result.order) || result.order.length !== tail.length || new Set(result.order).size !== tail.length || result.order.some((i) => !Number.isInteger(i) || i < 0 || i >= tail.length)) {
        throw new Error("The optimizer returned an unexpected answer. Please try again.");
      }
      if (
        idsKeyRef.current !== startKey ||
        ownPlacesKeyRef.current !== startPlaces ||
        prefsKeyRef.current !== startPrefs
      ) {
        if (!quiet) setStopsError("Your stops changed while optimizing, so the result was discarded. Try again.");
        return;
      }
      const ids = [...head, ...result.order.map((i) => tail[i])].map((s) => s.id);
      const missed = (result.misses ?? []).flatMap((m) => (tail[m.stopIndex] && !tail[m.stopIndex].visited ? [{ name: tail[m.stopIndex].name, must: m.priority === "must" }] : []));
      const misses = missed.map((m) => m.name);
      // Under Time focus Must has no special weight, so there is no must-have note.
      const mustMisses = settings.optimizeFocus === "time" ? [] : missed.filter((m) => m.must).map((m) => m.name);
      const missNote = misses.length
        ? `Can't fit ${misses.length} ${misses.length === 1 ? "stop in its light" : "stops in their light"}: ${misses.join(", ")}.`
        : null;
      // Its own note (joined with ". " like the others) so the long list of names above can be collapsed on its own.
      const mustNote = mustMisses.length ? `${mustMisses.join(", ")} ${mustMisses.length === 1 ? "is a must-have" : "are must-haves"}: try fewer stops or a different order.` : null;
      // Stops visited wholly in the dark (leaving out the ones already reported for their light), and stops with no sunrise or sunset that day.
      const darkNames = (result.dark ?? []).flatMap((m) => (tail[m.stopIndex] && !tail[m.stopIndex].visited && !misses.includes(tail[m.stopIndex].name) ? [tail[m.stopIndex].name] : []));
      const darkNote = darkNames.length ? `Can't fit ${darkNames.length} ${darkNames.length === 1 ? "stop" : "stops"} in daylight: ${darkNames.join(", ")}` : null;
      const polarNames = (result.polar ?? []).flatMap((i) => (tail[i] ? [tail[i].name] : []));
      const polarNote = polarNames.length ? `No sunrise or sunset that day at ${polarNames.join(", ")}, so no daylight rule applies there` : null;
      // The search ran out of time: say so, since a better order may exist (the unchanged case below already says "No faster order found").
      const cutShortNote = result.complete === false ? "The search stopped at its time limit, so a better order may exist." : null;
      const notes = [missNote, mustNote, darkNote, polarNote, locationNote, ...noticeNotes(result.notices, tail), ...(result.noticeLimits ?? []), cutShortNote];
      // null means the departure was not searched (no light preference and no dark visit): leave it alone.
      // The optimizer's pick is kept on the planned solar day too (at the first stop of the new order, as the server checks it): the trips API refuses a start time on a neighbouring day.
      // With visited stops the trip has already started, so its start time is left alone.
      const nextDepartAt = result.departAt && done === 0 && !quiet ? clampToSolarDay(new Date(result.departAt), trip.plannedDate, before[result.order[0] ?? 0].lng).toISOString() : previousDepartAt;
      const orderChanged = ids.join(",") !== startKey;
      const departChanged = !sameInstant(nextDepartAt, previousDepartAt);
      // Marks the trip optimized for the new order, in the same save as the departure.
      const optimizedFor = routeSignature(trip.plannedDate, ids.map((id) => before.find((s) => s.id === id)!));
      if (!orderChanged && !departChanged) {
        await saveTrip({ routeOptimizedFor: optimizedFor });
        setRouteFlowId((n) => n + 1);
        const usesLight = tail.some((s) => s.lightPref !== "any") || result.departAt != null;
        // Two stops have no other order to compare, so there is no verdict to give, only the light notes.
        const verdict = tail.length < 3 ? null : isExactOptimization(tail.length + (origin ? 1 : 0), usesLight) && result.complete !== false ? "Already the fastest order" : "No faster order found";
        if (!quiet && (verdict || notes.some(Boolean))) setOptimizeNote({ moveAt: null, notes: [verdict, ...notes], idsKey: startKey, planKey: startPlan });
        return;
      }
      const previousIds = before.map((s) => s.id);
      if (orderChanged) {
        const saving = reorder(ids, false, undefined, quiet);
        if (quiet) quietReorderRef.current = saving;
        try {
          if (!(await saving) || overtaken()) return;
        } finally {
          if (quietReorderRef.current === saving) quietReorderRef.current = null;
        }
      }
      let appliedDepartAt = previousDepartAt;
      try {
        await saveTrip({ ...(departChanged && { departAt: nextDepartAt }), routeOptimizedFor: optimizedFor });
        appliedDepartAt = nextDepartAt;
        setRouteFlowId((n) => n + 1); // the route is marked optimized: the map shows every stop and runs the water along it
      } catch (e) {
        markStale(); // the trip (its planned date, say) may have changed in another tab: load it again
        if (!quiet) setStopsError(errorMessage(e, "Couldn't save the route"));
      }
      if (overtaken()) return;
      setUndo({ previousIds, appliedIds: ids, previousDepartAt, appliedDepartAt, previousOptimizedFor });
      // Say so when the start time moved, so the change in the Start time field is not a surprise (written out when shown).
      const moveAt = !sameInstant(appliedDepartAt, previousDepartAt) && appliedDepartAt ? appliedDepartAt : null;
      // A note is read out by the notice's own live region; announcing here as well would say it twice.
      setAnnouncement(!quiet && (moveAt || notes.some(Boolean)) ? "" : OPTIMIZED_ANNOUNCEMENT);
      // A quiet (automatic) run shows no note: the order just updates.
      if (!quiet && (moveAt || notes.some(Boolean))) setOptimizeNote({ moveAt, notes, idsKey: ids.join(","), planKey: startPlan });
    } catch (e) {
      if (!quiet) setStopsError(errorMessage(e, "Couldn't optimize the route"));
    } finally {
      if (!quiet) setOptimizing(false);
    }
  }

  /** False when Optimize would only record the state (two stops, no light preference): it then never asks for a position. */
  function optimizeWillRun() {
    const done = leadingVisited(stops);
    const tail = stops.slice(Math.max(done - 1, 0));
    if (done >= stops.length) return false;
    return !(tail.length < 2 || (tail.length === 2 && stops.slice(done).every((s) => s.lightPref === "any")));
  }

  /** Why "Start from my location" is on but was not used for this run (null when it is not applicable). */
  function locationSkipReason(visitedCount: number, unvisitedCount: number): string | null {
    if (trip.plannedDate !== localDateOnly(new Date())) return "Start from my location only applies to a trip planned for today, so it was not used.";
    if (visitedCount > 0) return "Start from my location is not used once a stop is visited.";
    if (unvisitedCount >= MAX_ROUTE_WAYPOINTS) return "Start from my location needs room for one more waypoint, so it was not used.";
    return null;
  }

  /** Will Optimize ask for the owner's position? Only on a click, with the setting on, nothing visited, the trip planned for today (viewer's local date) and room for one more waypoint. */
  function locationWillBeUsed(visitedCount: number, unvisitedCount: number) {
    return settings.startFromLocation && visitedCount === 0 && unvisitedCount < MAX_ROUTE_WAYPOINTS && trip.plannedDate === localDateOnly(new Date()) && geolocationSupported();
  }

  /** Ticking or unticking a stop re-plans the unvisited rest, after ~600 ms of quiet so a run of ticks makes one request. */
  function scheduleAutoOptimize() {
    if (!settings.autoReoptimize) return;
    armAutoTimer();
  }

  function armAutoTimer() {
    if (autoTimerRef.current) clearTimeout(autoTimerRef.current);
    autoTimerRef.current = setTimeout(() => {
      autoTimerRef.current = null;
      void autoRunRef.current?.();
    }, 600);
  }

  /** After a manual Optimize or Undo ends: run the re-plan that was held back while it was busy. */
  function flushAutoQueue() {
    if (autoQueuedRef.current && aliveRef.current) {
      autoQueuedRef.current = false;
      armAutoTimer();
    }
  }

  async function runAutoOptimize() {
    // One at a time: a tick that lands while a run is in flight queues exactly one more run for when it ends.
    if (autoRunningRef.current) { autoQueuedRef.current = true; return; }
    if (!settings.autoReoptimize) return;
    // Offline: hold the re-plan until the connection is back (the window's online event arms it again).
    if (typeof navigator !== "undefined" && navigator.onLine === false) { autoQueuedRef.current = true; return; }
    // A manual Optimize or Undo in progress holds the run back; it is re-queued for when that ends.
    if (optimizeClickRef.current || optimizing || undoing || optimizeWaiting) { autoQueuedRef.current = true; return; }
    if (stops.filter((s) => !s.visited).length < 2) return;
    autoRunningRef.current = true;
    const startManualOrder = manualOrderRef.current;
    const run = (async () => {
      try {
        await waitForLots();
        if (manualOrderRef.current !== startManualOrder) return;
        await optimizeRef.current?.(undefined, true);
      } catch {
        /* background run: stay silent */
      }
    })();
    autoPromiseRef.current = run;
    try {
      await run;
    } finally {
      autoRunningRef.current = false;
      autoPromiseRef.current = null;
    }
    if (autoQueuedRef.current && aliveRef.current) {
      autoQueuedRef.current = false;
      scheduleAutoOptimize();
    }
  }

  // Back online: run the re-plan that was held back while offline.
  useEffect(() => {
    const onOnline = () => flushAutoQueue();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  });

  // Latest-callback refs for timers and async continuations; assigned after the functions they point at are declared.
  useEffect(() => {
    stopCountRef.current = stops.length;
    liveStopsRef.current = stops;
    optimizeRef.current = optimizeRoute;
    autoRunRef.current = runAutoOptimize;
  });

  async function undoOptimize() {
    if (!undo || undoing) return;
    const { previousIds, previousDepartAt, previousOptimizedFor } = undo;
    setUndoing(true);
    try {
      // Stops ticked visited since the optimize stay first, so the old order may not come back in full.
      const fullyRestorable = pinVisitedFirst(stops, previousIds).join(",") === previousIds.join(",");
      if (previousIds.join(",") !== idsKey && !(await reorder(previousIds))) return;
      // One save for both, so the optimized mark and the start time cannot disagree.
      try {
        await saveTrip({ ...(previousDepartAt !== trip.departAt && { departAt: previousDepartAt }), routeOptimizedFor: previousOptimizedFor });
      } catch {
        // The order is back but the trip is not saved: say so, and keep Undo so it can be pressed again.
        setStopsError(`${previousDepartAt !== trip.departAt ? "Couldn't restore the departure time" : "Couldn't finish undoing"}. Press Undo to try again.`);
        setUndo({ ...undo, appliedIds: pinVisitedFirst(stops, previousIds), retry: true });
        setAnnouncement("");
        return;
      }
      setStopsError(null);
      setAnnouncement(fullyRestorable ? "Optimize undone. Your previous order is back." : "Optimize undone, but the previous order could not be fully restored because visited stops stay first.");
    } finally {
      setUndoing(false);
      flushAutoQueue();
    }
  }

  async function saveStartTime(departAt: string | null) {
    const p = tracked(async () => {
      try {
        const { trip: updated } = await api.updateTrip(trip.id, { departAt });
        setTrip(updated);
        setStopsError(null); // an earlier failed attempt's message is stale now
        startSavedRef.current = updated.departAt;
        return updated.departAt;
      } catch (e) {
        markStaleOn(e);
        const text = errorMessage(e, "Couldn't save the start time");
        startSavedRef.current = undefined;
        setStopsError(/planned day/.test(text) ? `${text}. That clock time falls on a neighbouring day at the first stop (this can happen on a daylight-saving change day); pick a time a little later or earlier.` : text);
        return undefined;
      }
    });
    startSaveRef.current = p;
    try {
      await p;
    } finally {
      if (startSaveRef.current === p) startSaveRef.current = null;
    }
  }

  /** Optimize and the background re-plan wait here so they order by drive times that include the parking lots (capped, never hangs). */
  async function waitForLots() {
    if (await resolver.whenIdle(LOT_WAIT_MAX_MS)) await new Promise<void>((r) => setTimeout(r, LOT_SETTLE_MS));
  }

  /** Optimize after a start time typed a moment ago (its blur save may still be running): wait for the save, then plan from the saved time itself. */
  async function optimizeAfterStartSave() {
    if (optimizeClickRef.current || optimizing || undoing) return;
    optimizeClickRef.current = true;
    setOptimizeWaiting(true);
    // A manual run supersedes a pending background re-plan, and waits for one already in flight.
    if (autoTimerRef.current) { clearTimeout(autoTimerRef.current); autoTimerRef.current = null; }
    autoQueuedRef.current = false;
    try {
      if (autoPromiseRef.current) await autoPromiseRef.current;
      await waitForLots();
      // Wait for the whole chain: a minute picked while the hour's save was in flight is saved after it, and Optimize must plan from that newest time.
      let saved: string | null | undefined;
      while (startChainRef.current || startSaveRef.current) {
        await (startChainRef.current ?? startSaveRef.current);
        saved = startSavedRef.current;
      }
      await optimizeRef.current?.(saved === undefined ? undefined : { departAt: saved });
    } finally {
      optimizeClickRef.current = false;
      setOptimizeWaiting(false);
      flushAutoQueue();
    }
  }

  async function resetDeparture() {
    try {
      // "Now" on the trip's day is saved as a real start (as with the first stop), so the share page and PDF show the same time as this editor.
      const now = new Date();
      const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      await saveTrip({ departAt: stops.length > 0 ? fromTimeValue(trip.plannedDate, clock, stops[0].lng) : null });
      setOpenedAt(now.toISOString()); // the field's "now" moves with it, so the Reset button goes away
    } catch (e) {
      setStopsError(errorMessage(e, "Couldn't reset the departure time"));
    }
  }

  // Undo is offered only while it would change something: after ticking the remaining stops visited (they stay first) the old order cannot come back.
  const undoChangesSomething = undo !== null && (pinVisitedFirst(stops, undo.previousIds).join(",") !== idsKey || undo.previousDepartAt !== trip.departAt ||
    (undo.retry === true && (trip.routeOptimizedFor ?? null) !== undo.previousOptimizedFor)); // an undo whose trip save failed
  const canUndo = undo !== null && undo.appliedIds.join(",") === idsKey && undo.appliedDepartAt === trip.departAt && undoChangesSomething;
  // Once the list or start time has moved on, this Undo is retired for good: matching them again must not revive it.
  // (Not while the optimize or the undo itself is writing, when the state is only briefly in between.)
  if (undo && !canUndo && !optimizing && !undoing) {
    setUndo(null);
    setAnnouncement((a) => (a === OPTIMIZED_ANNOUNCEMENT ? "" : a)); // "Undo is available" must not linger once it is not
  }

  /** Moving a stop makes the server clear its parking lot, so the answer to a move also carries the (now empty) lot, and the resolver looks it up again. */
  function withAccessOnMove(keys: (keyof Stop)[]): (keyof Stop)[] {
    return keys.includes("lat") || keys.includes("lng") ? [...keys, "access", "accessResolvedAt"] : keys;
  }


  /** Copy only `keys` from the server's stop onto the latest local one, so a response
   *  that raced a reorder can't overwrite `order` (or anything else it didn't change). */
  function mergeStop(stop: Stop, keys: (keyof Stop)[]) {
    keys = withAccessOnMove(keys);
    setStops((prev) =>
      prev.map((s) => {
        if (s.id !== stop.id) return s;
        const next = { ...s };
        for (const k of keys) (next as Record<string, unknown>)[k] = stop[k];
        if (!isOlder(stop, s)) next.visited = stop.visited; // a tick whose cascade answer was ignored must still show (R6C-4)
        return withFreshness(next, stop);
      }),
    );
  }

  /** Applies the server's answer to a stop update: the stop itself (only the keys that were sent) and the other stops whose visited flag the server changed with it. */
  function applyStopResult(res: { stop: Stop; stops?: Stop[] }, keys: (keyof Stop)[]) {
    keys = withAccessOnMove(keys);
    const cascade = new Map((res.stops ?? []).map((o) => [o.id, o]));
    setStops((prev) =>
      prev.map((s) => {
        if (s.id === res.stop.id) {
          const next = { ...s };
          for (const k of keys) (next as Record<string, unknown>)[k] = res.stop[k];
          if (!isOlder(res.stop, s)) next.visited = res.stop.visited;
          return withFreshness(next, res.stop);
        }
        const other = cascade.get(s.id);
        if (!other) return s;
        // A move or reorder of this stop is still saving: its optimistic position stays, only the visited flag comes from the cascade.
        if (movesRef.current.has(s.id)) return { ...s, visited: other.visited };
        // An answer older than what is held here must not roll the stop back (R5C-3).
        // Its visited flag still counts: the answer is current for it, and a tick must not be lost on screen (R6C-4).
        if (isOlder(other, s)) return s.visited === other.visited ? s : { ...s, visited: other.visited };
        return other; // the server's whole stop: keeping old content under a new version stamp would let the next save skip the 409 check (R3-J2)
      }),
    );
  }

  /** Saves a stop change, naming the version of the stop this tab last saw so a change made meanwhile by someone else is refused (409) instead of overwritten. */
  function saveStop(id: string, patch: StopPatch, openedWith?: string) {
    const seen = openedWith ?? latestRef.current.stops.find((s) => s.id === id)?.updatedAt;
    return api.updateStop(id, seen ? { ...patch, expectedUpdatedAt: seen } : patch);
  }

  async function patchStop(id: string, patch: StopPatch): Promise<boolean> {
    return tracked(async () => {
      try {
        applyStopResult(await saveStop(id, patch), patchKeys(patch));
        setStopsError(null);
        return true;
      } catch (e) {
        markStaleOn(e);
        setStopsError(errorMessage(e, "Couldn't update the stop"));
        return false;
      }
    });
  }

  /** Checking a stop checks every earlier one and unchecking it unchecks every later one. The server applies that in one step (so a stale tab cannot leave a gap) and answers with the stops it changed. */
  async function toggleVisited(id: string, visited: boolean) {
    const startManualOrder = manualOrderRef.current;
    // A quiet re-plan in flight is saving a new order: the server cascades by the order it holds, so send the tick after it lands.
    if (quietReorderRef.current) await quietReorderRef.current;
    if (await patchStop(id, { visited })) {
      if (visited) setTickedAt(new Date().toISOString()); // an untick is not a new arrival
      setOptimizeNote(null); // a note about the old plan ("Start time moved to…") no longer describes it
      if (manualOrderRef.current === startManualOrder) scheduleAutoOptimize();
    }
  }

  /** Save from the drawer. Visited cascades on the server like the list; a stop deleted elsewhere is dropped. */
  async function saveFromDrawer(id: string, patch: StopPatch, openedWith?: string) {
    await tracked(async () => {
      try {
        applyStopResult(await saveStop(id, patch, openedWith), patchKeys(patch));
        setStopsError(null);
      } catch (e) {
        if ((e as { status?: unknown }).status !== 404) {
          markStaleOn(e);
          throw e;
        }
        // A 404 can also mean this person was removed from the trip (or it was deleted). Ask the trip itself before dropping the stop.
        let still: TripWithStops | null = null;
        try {
          still = (await api.getTrip(trip.id)).trip;
        } catch (e2) {
          if ((e2 as { status?: unknown }).status === 404) {
            setTripGone(true);
            removeTripCopy(trip.id);
            throw new Error(NO_LONGER_SHARED_MESSAGE); // the drawer stays open with the typed text
          }
          throw e; // offline or unclear: keep the drawer and the stop
        }
        if (still.stops.some((s) => s.id === id)) throw e;
        setStops((prev) => prev.filter((s) => s.id !== id).map((s, order) => ({ ...s, order })));
        setCardId((cur) => (cur === id ? null : cur));
        setDrawerId((cur) => (cur === id ? null : cur));
        setStopsError("This stop was deleted elsewhere, so it was removed from the list.");
        markStale();
      }
    });
  }

  /** Marker drag: move optimistically, revert on failure. A stop dragged again before the first save answers has numbered moves: only the answer to the latest one may set the position, release the lookup hold, or roll back. */
  async function moveStop(id: string, p: LatLng) {
    const before = stops.find((s) => s.id === id);
    if (!before) return;
    const put = (patch: Partial<Stop>) => setStops((cur) => cur.map((s) => (s.id === id ? { ...s, ...patch } : s)));
    let move = movesRef.current.get(id);
    if (!move) {
      move = { seq: 0, pending: 0, saved: { lat: before.lat, lng: before.lng, access: before.access, accessResolvedAt: before.accessResolvedAt } };
      movesRef.current.set(id, move);
    }
    const mine = ++move.seq;
    move.pending++;
    // The server clears the lot on a move, so the route and the "P" marker must not keep pointing at the old one meanwhile.
    put({ lat: p.lat, lng: p.lng, access: null, accessResolvedAt: null });
    movingRef.current.add(id);
    const finish = () => {
      move.pending--;
      if (move.pending > 0) return false;
      movesRef.current.delete(id);
      movingRef.current.delete(id); // before any state change, so the render that applies it also scans for the new position
      return true;
    };
    await tracked(async () => {
      try {
        const { stop } = await saveStop(id, { lat: p.lat, lng: p.lng });
        move.saved = { lat: stop.lat, lng: stop.lng, access: stop.access, accessResolvedAt: stop.accessResolvedAt };
        if (mine === move.seq) {
          finish();
          mergeStop(stop, ["lat", "lng"]);
          setStopsError(null);
        } else if (finish()) setStops((cur) => cur.slice()); // an older answer ends the hold: scan again
      } catch (e) {
        markStaleOn(e);
        if (mine !== move.seq) {
          if (finish()) setStops((cur) => cur.slice());
          return; // a newer move decides the position
        }
        finish();
        // Deleted while the move was saving: the 404 is the expected outcome, not an error.
        if ((e as { status?: unknown }).status === 404 && !liveStopsRef.current.some((s) => s.id === id)) return;
        put(move.saved); // restores the last saved place and its lot
        setStopsError(errorMessage(e, "Couldn't move the stop"));
      }
    });
  }

  async function removeStop(id: string) {
    const name = stops.find((s) => s.id === id)?.name;
    // A repeated click (double-click on the confirm, or on the row's Delete while the request is in flight) must not send a second DELETE.
    if (name === undefined || deletingStopsRef.current.has(id)) return;
    if (!(await confirm({ title: "Delete stop?", message: `Delete "${name}" from this trip?`, confirmLabel: "Delete" }))) return;
    if (deletingStopsRef.current.has(id)) return;
    deletingStopsRef.current.add(id);
    await tracked(async () => {
      try {
        // The count announced afterwards: this tab's list minus the stop, unless the stop was already gone. Read when this delete
        // lands and written back at once (the effect that syncs the ref runs only after a render), so overlapping deletes count down.
        let left = 0;
        try {
          await api.deleteStop(id);
          left = Math.max(stopCountRef.current - 1, 0);
          stopCountRef.current = left;
        } catch (e) {
          // Already deleted elsewhere (another tab, or a repeated request): the stop is gone, which is what was asked for.
          if ((e as { status?: unknown }).status !== 404) throw e;
          // This tab's list is behind, so count what the server really has (and refresh this tab once the write is done).
          markStale();
          left = Math.max(stopCountRef.current - 1, 0);
          try {
            left = (await api.getTrip(trip.id)).trip.stops.filter((s) => s.id !== id).length;
          } catch (e2) {
            // The whole trip was deleted in another tab: say so rather than announcing an empty trip. Offline: the local count stands.
            if ((e2 as { status?: unknown }).status === 404) {
              setStopsError(TRIP_GONE_MESSAGE);
              return;
            }
          }
        }
        setStops((prev) => prev.filter((s) => s.id !== id).map((s, order) => ({ ...s, order })));
        setStopsError(null);
        setAnnouncement(`Deleted ${name}. ${left} ${left === 1 ? "stop" : "stops"} left in your trip.`);
        // The user may have opened something else while the delete was in flight.
        setCardId((cur) => (cur === id ? null : cur));
        setDrawerId((cur) => (cur === id ? null : cur));
      } catch (e) {
        markStaleOn(e);
        setStopsError(errorMessage(e, "Couldn't delete the stop"));
      } finally {
        deletingStopsRef.current.delete(id);
      }
    });
  }

  /** Opens another stop's drawer; unsaved edits in the open drawer are asked about first (a remount would drop them). */
  async function openDrawer(id: string) {
    if (drawerIdRef.current !== null && drawerIdRef.current !== id && drawerDirtyRef.current) {
      const ok = await confirm({ title: "Discard edits?", message: "You have unsaved edits in the open stop. Discard them and open another stop?", confirmLabel: "Discard edits" });
      if (!ok) return;
    }
    setDrawerId(id);
  }

  function openFromList(id: string) {
    const s = stops.find((x) => x.id === id);
    if (s) setFlyTo({ lat: s.lat, lng: s.lng, nonce: Date.now() });
    void openDrawer(id);
  }

  // Stable handler identities for the memoized list rows (typing the trip name or hovering must not re-render every row). Each wrapper
  // calls the newest logic through a ref refreshed after every render, so it never runs a stale closure.
  const listLatest = useRef({ toggleVisited, removeStop, openFromList, patchStop, userReorder, findSuggestions, acceptSuggestion, dismissSuggestion, dismissSuggestionsError });
  useLayoutEffect(() => { // before paint, so a click can never reach the previous render's logic
    listLatest.current = { toggleVisited, removeStop, openFromList, patchStop, userReorder, findSuggestions, acceptSuggestion, dismissSuggestion, dismissSuggestionsError };
  });
  const listToggleVisited = useCallback((id: string, visited: boolean) => void listLatest.current.toggleVisited(id, visited), []);
  const listPriorityChange = useCallback((id: string, priority: StopPriority) => listLatest.current.patchStop(id, { priority }), []);
  const listDelete = useCallback((id: string) => void listLatest.current.removeStop(id), []);
  const listSelect = useCallback((id: string) => listLatest.current.openFromList(id), []);
  const listReorder = useCallback((ids: string[], movedId?: string) => listLatest.current.userReorder(ids, movedId), []);
  // The same for the (memoised) suggestions panel.
  const panelFind = useCallback(() => void listLatest.current.findSuggestions(), []);
  const panelAccept = useCallback((s: Suggestion) => listLatest.current.acceptSuggestion(s), []);
  const panelDismiss = useCallback((osmId: string) => listLatest.current.dismissSuggestion(osmId), []);
  const panelDismissError = useCallback(() => listLatest.current.dismissSuggestionsError(), []);

  function clickMarker(id: string) {
    const active = document.activeElement;
    markerOpenerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    lookupSeq.current++;
    setPending(null);
    setCardId(id);
    // Focus stays on the marker and the card is further on, so say it opened. A repeat gets a changed string, or it is not read again.
    const name = latestRef.current.stops.find((s) => s.id === id)?.name;
    if (name !== undefined) {
      const message = `Showing ${name}. Its card is open.`;
      setAnnouncement((prev) => (prev === message ? `${message}\u00a0` : message));
    }
  }

  /** A full-height phone sheet is under the place and stop cards, so the open one closes (neither holds anything typed). */
  function closeCardForSheet() {
    // An add already on its way finishes and announces itself, so "not added" is only said when nothing was sent.
    const message = pending ? `Closed the place card.${adding ? "" : " The place was not added."}` : cardStop ? `Closed the card for ${cardStop.name}.` : null;
    if (message === null) return;
    // Focus inside the card would drop to the page with it: the open tab of the sheet takes it. Elsewhere it stays put.
    if (document.activeElement?.closest('section[aria-label="Selected place"], section[aria-label="Selected stop"]')) {
      focusFirst(document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'), searchRef.current);
    }
    lookupSeq.current++; // a name still being looked up must not reopen the place card
    markerOpenerRef.current = null;
    setPending(null);
    setCardId(null);
    setAnnouncement(message);
  }

  // --- Suggestions -----------------------------------------------------------

  /** Says what a search asked for by the owner turned up: the list itself is not a live region. */
  function announceFound(found: Suggestion[]) {
    const count = found.filter((x) => !latestRef.current.stops.some((st) => haversineMeters(st, x) < ALREADY_A_STOP_M)).length;
    setAnnouncement(count === 0 ? "No more suggestions along this route." : `${count} photo spot ${count === 1 ? "suggestion" : "suggestions"} found.`);
  }

  async function findSuggestions() {
    // Only a newer search supersedes this one. A change of stops doesn't discard the result (it is
    // tagged with its key, so it is just not shown) - otherwise reverting the stops left "Searching…" stuck.
    // No stops yet: look around where the map is (a searched place the map flew to, or wherever the owner moved it).
    const centre = stops.length === 0 ? centerRef.current : null;
    if (stops.length === 0 && !centre) return;
    if (stops.length > 1 && !activeRoute) return;
    const seq = ++suggestionsSeq.current;
    setAnnouncement(""); // so the same result as last time is read again
    if (stops.length <= 1) {
      const key = waypointKey;
      const { lng, lat } = centre ?? stops[0];
      const kept = keptForRetry(key);
      setSuggestionsState({ key, items: [], status: "loading", error: null });
      try {
        const { suggestions: found } = await api.suggestions({ around: [lng, lat] }, { enrich: false });
        if (seq !== suggestionsSeq.current) return;
        setSuggestionsState({ key, items: found, status: "done", error: null, shown: POPULARITY_BATCH }); // places near a stop are hidden by the list filter, which follows the current stops
        announceFound(found);
      } catch (e) {
        if (seq !== suggestionsSeq.current) return;
        setSuggestionsState({ key, items: kept, status: "error", error: errorMessage(e, "Couldn't load suggestions. Please retry.") });
      }
      return;
    }
    if (!activeRoute) return;
    const key = waypointKey;
    if (routeTooLongForSuggestions(activeRoute.geometry)) {
      setSuggestionsState({ key, items: [], status: "error", error: `This route is too long to search for photo spots (over ${MAX_SUGGESTIONS_ROUTE_KM.toLocaleString("en-US")} km).` });
      return;
    }
    const kept = keptForRetry(key);
    setSuggestionsState({ key, items: [], status: "loading", error: null });
    askedKeyRef.current = key;
    const warm = prewarmRef.current?.key === key ? prewarmRef.current.prewarm : null;
    prewarmRef.current = null; // adopted once; a retry searches afresh
    try {
      const adopted = warm ? await adoptPrewarm(warm) : null;
      const found: Suggestion[] = adopted ?? (await api.suggestions(downsampleRoute(activeRoute.geometry), { enrich: false })).suggestions;
      if (seq !== suggestionsSeq.current) return;
      setSuggestionsState({ key, items: found, status: "done", error: null, shown: POPULARITY_BATCH });
      announceFound(found);
    } catch (e) {
      if (seq !== suggestionsSeq.current) return;
      setSuggestionsState({ key, items: kept, status: "error", error: errorMessage(e, "Couldn't load suggestions. Please retry.") });
    }
  }

  /** A failed search keeps the list already on screen for the same route (and its saved copy) when that list is complete; a half-ranked list or a changed route starts empty. */
  function keptForRetry(key: string): Suggestion[] {
    const have = suggestionsStateRef.current;
    const complete = have && (have.restored || have.status === "error" || (have.status === "done" && have.shown === undefined));
    return have && have.key === key && complete ? have.items : [];
  }

  function dismissSuggestionsError() {
    setSuggestionsState((prev) => (prev && prev.items.length > 0 ? { ...prev, status: "done", error: null, shown: undefined, restored: true } : { key: waypointKey, items: [], status: "idle", error: null }));
  }

  function dismissSuggestion(osmId: string) {
    setSuggestionsState((prev) => (prev ? { ...prev, items: prev.items.filter((s) => s.osmId !== osmId) } : prev));
  }

  /** An accepted suggestion becomes a stop, so it leaves the list; the rest stay as they are. */
  function takeSuggestion(osmId: string) {
    setSuggestionsState((prev) => (prev ? { ...prev, items: prev.items.filter((s) => s.osmId !== osmId) } : prev));
  }

  async function acceptSuggestion(s: Suggestion) {
    // Already a stop (accepted from a stale list, or added from its place card): drop it from the list instead of adding it twice.
    if (latestRef.current.stops.some((st) => haversineMeters(st, s) < ALREADY_A_STOP_M)) {
      takeSuggestion(s.osmId);
      return;
    }
    if (latestRef.current.stops.length >= MAX_ROUTE_WAYPOINTS) return;
    const added = await addStop({ name: s.name, lat: s.lat, lng: s.lng, source: "suggested", lightPref: defaultLightPref(s.kind, settings.suggestionLightPref) });
    if (added) {
      takeSuggestion(s.osmId);
      // Its place card may still be open with an active Add stop: the place is a stop now.
      if (pendingRef.current?.osmId === s.osmId) setPending(null);
    }
  }

  // --- Alternatives ----------------------------------------------------------

  async function findAlternatives(stop: Stop) {
    const key = waypointKey;
    const placed = stops;
    const seq = ++alternativesSeq.current;
    setAlternativesState({ stopId: stop.id, key, items: [], status: "loading", error: null });
    try {
      const { suggestions: found } = await api.suggestions({ around: [stop.lng, stop.lat], radiusKm: ALTERNATIVES_RADIUS_KM });
      if (seq !== alternativesSeq.current) return;
      // Drops the stop itself too: it sits within ALREADY_A_STOP_M of itself.
      const items = found.filter((s) => !placed.some((st) => haversineMeters(st, s) < ALREADY_A_STOP_M)).slice(0, MAX_ALTERNATIVES);
      setAlternativesState({ stopId: stop.id, key, items, status: "done", error: null });
    } catch (e) {
      if (seq !== alternativesSeq.current) return;
      setAlternativesState({ stopId: stop.id, key, items: [], status: "error", error: errorMessage(e, "Couldn't load alternatives. Please retry.") });
    }
  }

  /** Replace a stop's place in place (same order, notes and shot list kept). The old upload no longer
   *  matches the place, so the server clears it; waypointKey changes, which refreshes route, arrivals and weather. */
  async function swapStop(stop: Stop, alt: Suggestion) {
    const previous = { name: stop.name, lat: stop.lat, lng: stop.lng, source: stop.source, visited: stop.visited };
    await tracked(async () => {
    try {
      // visited:false goes through the server's visited-run rule like any other visited change (later stops are unchecked too).
      const wasVisited = new Set(stops.filter((s) => s.visited).map((s) => s.id));
      const res = await saveStop(stop.id, { name: alt.name, lat: alt.lat, lng: alt.lng, source: "suggested", visited: false, photoUrl: null });
      const saved = res.stop;
      applyStopResult(res, ["name", "lat", "lng", "source", "visited", "photoUrl"]);
      alternativesSeq.current++;
      setAlternativesState(null);
      setSwapNote({ stopId: stop.id, fromName: previous.name, toName: saved.name, previous, applied: { lat: saved.lat, lng: saved.lng, name: saved.name, visited: saved.visited, source: saved.source }, lostPhoto: stop.photoUrl !== null, cascadedIds: (res.stops ?? []).filter((o) => !o.visited && o.id !== stop.id && wasVisited.has(o.id)).map((o) => o.id) });
      setDrawerId(null);
      setCardId((cur) => (cur === stop.id ? null : cur));
      setAnnouncement(`Swapped ${previous.name} for ${saved.name}.${stop.photoUrl !== null ? " Its reference photo was removed." : ""} Undo swap is available.`);
    } catch (e) {
      markStaleOn(e);
      setStopsError(errorMessage(e, "Couldn't swap the stop"));
    }
    });
  }

  /** Set by Undo swap: its button leaves with the note, so focus is handed to the open tab. */
  const swapUndoRef = useRef(false);
  useEffect(() => {
    if (swapNote !== null || !swapUndoRef.current) return;
    swapUndoRef.current = false;
    if (focusLost()) focusFirst(document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'), searchRef.current);
  }, [swapNote]);

  async function undoSwap() {
    if (!swapNote) return;
    swapUndoRef.current = true;
    await tracked(async () => {
    try {
      applyStopResult(await saveStop(swapNote.stopId, swapNote.previous), ["name", "lat", "lng", "source", "visited"]);
      setStopsError(null);
      setSwapNote(null);
      // The swap unticked the later visited stops with it; ticking the last of them ticks them all (and the swapped one) again.
      if (swapNote.previous.visited && swapNote.cascadedIds.length > 0) {
        const target = retickTarget(stops, swapNote.stopId, swapNote.cascadedIds);
        if (!target) {
          setStopsError("The swap was undone. The later stops were not marked visited again because the list changed.");
        } else {
          try {
            applyStopResult(await saveStop(target, { visited: true }), ["visited"]);
          } catch {
            setStopsError("The swap was undone, but the later stops could not be marked visited again.");
          }
        }
      }
      // An open drawer would keep showing the swapped place's fields; closing it (as a swap does) is the simple fix.
      setDrawerId((cur) => (cur === swapNote.stopId ? null : cur));
    } catch (e) {
      markStaleOn(e);
      if ((e as { status?: unknown }).status === 404) {
        setSwapNote(null);
        setStopsError("This stop was deleted elsewhere, so the swap can't be undone.");
      } else {
        setStopsError(errorMessage(e, "Couldn't undo the swap"));
      }
    }
    });
  }

  const moveText = optimizeNote?.moveAt && sameInstant(trip.departAt, optimizeNote.moveAt)
    ? `Start time moved to ${formatClock(new Date(optimizeNote.moveAt), undefined, settings.timeFormat)} so stops land in good light`
    : null;
  const noteParts = optimizeNote?.idsKey === idsKey && optimizeNote.planKey === planKey ? [moveText, ...optimizeNote.notes].filter((t): t is string => !!t) : [];
  const optimizeParts = waitingForLocation ? ["Waiting for your location"] : noteParts;
  const optimizeStatus = joinNotes(optimizeParts);

  const swapped = swapNote ? stops.find((s) => s.id === swapNote.stopId) : undefined;
  const canUndoSwap = swapNote !== null && swapped !== undefined && swapped.lat === swapNote.applied.lat && swapped.lng === swapNote.applied.lng &&
    swapped.name === swapNote.applied.name && swapped.visited === swapNote.applied.visited && swapped.source === swapNote.applied.source && swapped.photoUrl === null; // a photo added since belongs to the new place

  const cardIndex = stops.findIndex((s) => s.id === cardId);
  const cardStop = cardIndex >= 0 ? stops[cardIndex] : null;
  const drawerStop = stops.find((s) => s.id === drawerId) ?? null;

  // Escape closes the place card / stop card from anywhere on the page (map, marker, body), not only while focus is inside the card.
  // It stays out of the way of typing in other fields, dialogs, the drawer and open menus, which handle Escape themselves.
  const cardOpen = pending !== null || cardStop !== null;
  const drawerOpen = drawerStop !== null;
  useEffect(() => {
    if (!cardOpen || drawerOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [aria-modal="true"], [role="combobox"], section[aria-label="Selected place"], section[aria-label="Selected stop"]')) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"], button[aria-expanded="true"]')) return;
      lookupSeq.current++;
      if (pending) {
        setPending(null);
        focusSearch();
      } else {
        setCardId(null);
        focusMarkerOrSearch();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cardOpen, drawerOpen, pending, focusMarkerOrSearch]);
  // Memoised: the real map redraws its sky lines whenever this object's identity changes.
  // The open drawer's stop wins over the map card's, so a stop opened from the list gets its lines too.
  const skyStop = drawerStop ?? cardStop;
  const sky = useMemo(() => {
    if (!skyStop || !/^\d{4}-\d{2}-\d{2}$/.test(trip.plannedDate)) return null;
    try {
      const info = getSkyInfo(skyStop.lat, skyStop.lng, trip.plannedDate);
      return { lat: skyStop.lat, lng: skyStop.lng, sunrise: info.sunrise?.bearing ?? null, sunset: info.sunset?.bearing ?? null };
    } catch {
      return null;
    }
  }, [skyStop, trip.plannedDate]);
  const freshAlternatives = alternativesState?.stopId === drawerId && alternativesState.key === waypointKey ? alternativesState : null;

  // The same note on Stops and My trip: a swap is usually made from the drawer while Stops is open.
  const swapNoteEl = swapNote && canUndoSwap && (
    <div data-testid="swap-note" className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
      <p>Swapped {swapNote.fromName} for {swapNote.toName}{swapNote.lostPhoto ? " (reference photo removed)" : ""}</p>
      <button type="button" onClick={() => void undoSwap()} className={btnGhost}>
        Undo swap
      </button>
    </div>
  );

  // Hike lines on the map: every stop's when the Show hikes setting is on (the default), else only the selected stop's. A separate layer, never part of the route.
  const hikeStops = useMemo(() => stops.filter((s) => settings.showHikes || s.id === cardId), [stops, cardId, settings.showHikes]);
  const hikePoints = useMemo(() => hikeStops.map((s) => ({ id: s.id, lat: s.lat, lng: s.lng })), [hikeStops]);
  const hikeByStop = useHikes(hikePoints);
  // A stop with a mapped road-end trail shows that trail instead of its green hike line; a straight no-trail road end keeps the hike line.
  const mapHikes = useMemo(() => {
    const trailed = new Set(stops.filter((s) => s.access?.kind === "road-end" && (s.access.trail?.length ?? 0) >= 2).map((s) => s.id));
    return Array.from(hikeByStop).filter(([id]) => !trailed.has(id)).map(([id, h]) => ({ id, geometry: h.geometry }));
  }, [hikeByStop, stops]);

  // Other people on the trip: look for their changes (a solo trip makes no requests at all).
  const shared = ((trip as { members?: unknown[] }).members?.length ?? 0) > 1;
  const sync = useTripSync({
    tripId: trip.id,
    enabled: shared,
    hasLocalChanges: () => writesRef.current > 0 || drawerDirtyRef.current,
    writeInFlight: () => writesRef.current > 0,
    refresh: markStale,
  });
  async function reloadFromOthers() {
    if (drawerDirtyRef.current && !(await confirm({ title: "Reload this trip?", message: "The stop you are editing has changes that are not saved. Reloading discards them.", confirmLabel: "Reload" }))) return;
    if (drawerDirtyRef.current) setDrawerId(null);
    await sync.reload();
  }

  return (
    <main id="main-content" data-fill tabIndex={-1} className="relative min-h-0 flex-1 overflow-hidden outline-none">
      {dialog}
      <p role="status" data-testid="announcer" className="sr-only">{announcement}</p>
      <MapView
        mapAllowed={mapAllowed}
        noticeSlot={noticeSlot}
        stops={stops}
        routeGeometry={optimized ? activeRoute?.geometry ?? null : null}
        pending={pending}
        suggestions={suggestions}
        highlightedSuggestionId={highlightedId}
        selectedId={cardId}
        sky={sky}
        hikes={mapHikes}
        drawerOpen={drawerStop !== null}
        routeFlowId={routeFlowId}
        flyTo={flyTo}
        onMapClick={(p) => void pickPoint(p)}
        onStopClick={clickMarker}
        onStopMove={(id, p) => void moveStop(id, p)}
        onSuggestionClick={pickSuggestion}
        onCenterChange={handleCenter}
      />

      <div className="pointer-events-none absolute inset-x-3 bottom-3 top-3 z-[15] flex flex-col gap-2 lg:inset-x-auto lg:left-[24.25rem] lg:w-[28.75rem] lg:max-w-[calc(100vw-24.25rem-96px)] short-landscape:inset-x-auto short-landscape:left-[calc(clamp(17.5rem,40%,23.75rem)+0.75rem)] short-landscape:right-[max(0.75rem,env(safe-area-inset-right))] short-landscape:w-auto short-landscape:max-w-none">
        <div className="pointer-events-auto">
          <SearchBar getProximity={() => centerRef.current} onSelect={selectSearchResult} inputRef={searchRef} />
        </div>
        {/* max-lg:mt-8 keeps the banner below the Mapbox logo (top right, 4rem down on phones), which must stay visible. */}
        {/* Over a full sheet the banner and notices are only made transparent: a live region taken away and put back is read out again. */}
        {/* Short landscape has no room for these and a card together: while one is open they are hidden from sight only (still in place for screen readers, so not read out again). A long banner scrolls rather than push the rest off the screen. */}
        {mapUsageHigh && mapAllowed && <div className={`${sheetFull ? "pointer-events-none opacity-0" : "pointer-events-auto"} map-usage-slot mr-12 max-lg:mt-8 lg:mr-0 short-landscape:min-h-0 short-landscape:overflow-y-auto short-landscape:p-px${cardOpen ? " short-landscape:sr-only" : ""}`}><MapUsageBanner sharedMapOff={sharedMapOff} /></div>}
        <div ref={setNoticeSlot} className={`mr-[5.5rem] flex shrink-0 justify-center empty:hidden lg:mr-0 short-landscape:mr-[88px]${sheetFull ? " opacity-0" : ""}${cardOpen ? " short-landscape:sr-only" : ""}`} />
        {/* Cards and the notice slot keep 5.5rem free on the right on phones so the Mapbox logo (about 98px wide, top right) stays visible beside them; Mapbox's terms require it (F22-F, F23). */}
        {/* Below the large breakpoint the map controls (zoom, compass, info, Zoom to fit) run down the right edge from just under the search bar: the cards stop short of them. */}
        {pending && (
          <div className="pointer-events-auto mr-[5.5rem] lg:mr-0 short-landscape:mr-[88px]">
            <PlaceCard
              name={pending.name}
              resolving={pending.resolving}
              busy={adding}
              full={stops.length >= MAX_ROUTE_WAYPOINTS}
              suggestion={pending.osmId ? { osmId: pending.osmId, lat: pending.lat, lng: pending.lng } : undefined}
              visit={{ lat: pending.lat, lng: pending.lng, plannedDate: trip.plannedDate }}
              onAdd={() => void addPending()}
              onClose={() => {
                lookupSeq.current++;
                setPending(null);
                focusSearch();
              }}
            />
          </div>
        )}
        {cardStop && !pending && (
          // Gives way to the room left under the search bar (the card then scrolls), so its buttons stay reachable on a short screen.
          <div className="pointer-events-auto mr-[5.5rem] flex min-h-24 flex-col lg:mr-0 short-landscape:mr-[88px]">
            <StopCard
              stop={cardStop}
              bestTime={bestTimes[cardIndex] ?? null}
              arrival={arrivals[cardIndex] ?? null}
              onToggleVisited={(visited) => void toggleVisited(cardStop.id, visited)}
              onOpenDetails={() => void openDrawer(cardStop.id)}
              onClose={() => { setCardId(null); focusMarkerOrSearch(); }}
            />
          </div>
        )}
      </div>

      {stops.length === 0 && !pending && (
        <p data-testid="empty-hint" className="pointer-events-none absolute inset-x-0 top-1/3 px-6 text-center text-sm text-[#4a4538] lg:inset-x-auto lg:left-[24.25rem] lg:right-0 short-landscape:inset-x-auto short-landscape:left-[calc(clamp(17.5rem,40%,23.75rem)+0.75rem)] short-landscape:right-0">
          {mapCentre === "nothing" ? "Search for a place to add your first stop." : "Search for a place or click the map to add your first stop."}
        </p>
      )}

      <StopsPanel
        title={trip.name}
        cardOpen={cardOpen}
        onSheetFull={closeCardForSheet}
        onSheetFullChange={setSheetFull}
        header={<TripHeader trip={trip} stopCount={stops.length} onSave={saveTrip} onShareChange={(shareToken) => void tracked(async () => setTrip((t) => ({ ...t, shareToken })))} people={{ members: (trip as { members?: TripMember[] }).members ?? [], onLeft: leaveToTrips }} exportData={exportData} />}
        collapsedSummary={
          optimized && activeRoute
            ? `${stops.length} ${stops.length === 1 ? "stop" : "stops"} · ${formatDuration(activeRoute.duration)}`
            : trip.name
        }
        summary={
          <>
            <ErrorBanner
              // The route is not drawn before Optimize, so a failure to fetch it is not worth a banner until then.
              message={current?.dismissed || !(optimized || optimizing) || activeRouteError === stopsError || activeRouteError === drawerError ? null : activeRouteError}
              onDismiss={() => setRouteResult((r) => (r ? { ...r, dismissed: true } : r))}
            />
            <ErrorBanner message={drawerStop && stopsError === drawerError ? null : stopsError} onDismiss={() => setStopsError(null)} />
            <ErrorBanner message={limitNotice} onDismiss={dismissLimitNotice} />
            {sync.remoteChanged && (
              <div role="status" className="flex items-center justify-between gap-2 rounded-xl bg-surface px-3 py-2 text-sm shadow ring-1 ring-border">
                <span>Someone else changed this trip. Reload to see their changes.</span>
                <button type="button" onClick={() => void reloadFromOthers()} className={btnSecondary}>Reload</button>
              </div>
            )}
            {(sync.stopped ?? (tripGone ? SYNC_STOPPED_GONE : null)) && <p role="status" className="rounded-xl bg-surface px-3 py-2 text-xs text-muted shadow ring-1 ring-border">{sync.stopped ?? SYNC_STOPPED_GONE}</p>}
          </>
        }
        stops={
          <>
            {swapNoteEl}
            <StopList
              stops={stops}
              onReorder={listReorder}
              onDelete={listDelete}
              onSelect={listSelect}
            />
          </>
        }
        trip={
          <TripPlan
            startTime={<StartTimeControl plannedDate={trip.plannedDate} departAt={trip.departAt} defaultDepartAt={defaultDepartAt} lng={stops[0]?.lng} disabled={optimizing} hour24={settings.timeFormat === "24h"} draft={startDraft} onDraftChange={setStartDraft} commitRef={startChainRef} onChange={(iso) => saveStartTime(iso)} onReset={() => void resetDeparture()} />}
            optimize={{
              onOptimize: () => void optimizeAfterStartSave(),
              onUndo: canUndo && undo ? () => void undoOptimize() : null,
              busy: optimizing || optimizeWaiting,
              undoing,
              disabled: stops.length < 2 || optimizing || optimizeWaiting || undoing,
              status: optimizeStatus,
              statusParts: optimizeParts,
              reason: stops.length < 2 ? "Optimize route needs 2 stops" : undefined,
              usingLocation: optimizeWillRun() && locationWillBeUsed(leadingVisited(stops), stops.filter((s) => !s.visited).length),
            }}
            routeStatus={
              !enoughForRoute
                ? stops.length === 0 ? "Add your first stop to start planning" : "Add one more stop to plan the route"
                : optimizeStale
                  ? "Your stops changed. Optimize again to see the route."
                  : !optimized
                    ? "Optimize the route to see drive times and the route line"
                    : activeRoute
                      ? `${formatDistance(activeRoute.distance, settings.distanceUnit)} · ${formatDuration(activeRoute.duration)}`
                      : activeRouteError
                        ? "Route unavailable"
                        : "Loading route…"
            }
            onRetryRoute={!activeRoute && activeRouteError && optimized && !optimizeStale ? () => { setRouteResult(null); setRouteRetry((n) => n + 1); } : undefined}
            swapNote={swapNoteEl}
            list={
              <TripPlanList
                stops={stops}
                optimized={optimized}
                bestTimes={bestTimes}
                arrivals={arrivals}
                onToggleVisited={listToggleVisited}
                onPriorityChange={listPriorityChange}
                onSelect={listSelect}
              />
            }
          />
        }
        suggestions={
          <SuggestionsPanel
            status={suggestionsStatus}
            suggestions={suggestions}
            error={suggestionsError}
            noStops={stops.length === 0}
            full={stops.length >= MAX_ROUTE_WAYPOINTS}
            canSearch={activeRoute !== null || stops.length === 1 || (stops.length === 0 && mapCentre === "known")}
            onFind={panelFind}
            onAccept={panelAccept}
            onDismiss={panelDismiss}
            onHover={setHighlightedId}
            weather={suggestionWeather}
            onDismissError={panelDismissError}
          />
        }
        suggestionCount={suggestions.length}
      />

      {drawerStop && (
        <StopDrawer
          key={drawerStop.id}
          stop={drawerStop}
          plannedDate={trip.plannedDate}
          arrival={arrivals[stops.findIndex((s) => s.id === drawerStop.id)] ?? null}
          onClose={() => setDrawerId((cur) => (cur === drawerStop.id ? null : cur))}
          onSave={(patch, openedWith) => saveFromDrawer(drawerStop.id, patch, openedWith)}
          onSaveError={(message) => setStopsError(message)}
          onErrorChange={setDrawerError}
          onDirtyChange={(d) => { drawerDirtyRef.current = d; }}
          onPhotoChange={(stop) => void tracked(async () => mergeStop(stop, ["photoUrl"]))}
          canEditPhotos={trip.role !== "editor"}
          alternatives={{
            status: freshAlternatives?.status ?? "idle",
            items: freshAlternatives?.items ?? NO_SUGGESTIONS,
            error: freshAlternatives?.error ?? null,
            onFind: () => void findAlternatives(drawerStop),
            onSwap: (alt) => swapStop(drawerStop, alt),
            onDismissError: () => setAlternativesState(null),
          }}
        />
      )}
    </main>
  );
}
