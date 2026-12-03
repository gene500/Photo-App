import type mapboxgl from "mapbox-gl";
import { isMapFatalError, type MapErrorEvent } from "@/lib/map-errors";

export const TILES_NOTICE = "Map tiles could not be loaded.";
export const CONTEXT_NOTICE = "The map stopped working on this device. Reload the page to bring it back.";
/** How long a lost graphics context gets to come back before it is reported. */
const CONTEXT_WAIT_MS = 5_000;
/** Basemap tiles that must fail, with none loaded, before the map is called blank: one or two can fail on a working map. */
const TILE_FAILURES = 4;

type WatchedEvent = MapErrorEvent & { error?: { name?: string }; dataType?: string; tile?: { state?: string } };

/**
 * Tells the viewer when they are looking at a blank map. Only things mapbox-gl reports as failed count, never the time
 * taken, so a slow connection raises nothing. `ownSources` are the app's own line and label layers: they load whatever
 * the map service does, and their errors say nothing about the map.
 */
export function watchMapFailures(map: mapboxgl.Map, ownSources: ReadonlySet<string>, setNotice: (notice: string | null) => void) {
  let failed = false;
  /** The service refused this map and mapbox-gl wiped it: nothing brings it back. */
  let revoked = false;
  let contextLost = false;
  let styleLoaded = false;
  /** True once any part of the map itself has been drawn. */
  let drawn = false;
  let tileFailures = 0;
  let contextTimer: ReturnType<typeof setTimeout> | undefined;
  const update = () => setNotice(contextLost ? CONTEXT_NOTICE : failed || revoked ? TILES_NOTICE : null);
  const on = (type: string, fn: (e: WatchedEvent) => void) => {
    map.on(type as "error", (e) => fn(e as unknown as WatchedEvent));
  };

  const isBlank = (e: WatchedEvent): boolean => {
    const status = e.error?.status;
    if (status === 401 || status === 403) return true;
    // With part of the map on screen, a late tile, font or icon error leaves it usable.
    if (drawn || (e.sourceId && ownSources.has(e.sourceId))) return false;
    if (e.tile) return ++tileFailures >= TILE_FAILURES;
    // A basemap source without a tile is its tile list (TileJSON) failing.
    if (e.sourceId) return true;
    // A style that is not JSON (a captive portal's page, a cut-off answer) carries no status.
    return isMapFatalError(e) || (!styleLoaded && e.error?.name === "SyntaxError");
  };

  on("error", (e) => {
    if (/access token is required/i.test(e.error?.message ?? "")) revoked = true;
    else if (isBlank(e)) failed = true;
    else return;
    update();
  });
  on("style.load", () => { styleLoaded = true; });
  on("data", (e) => {
    // A tile that failed also arrives as a data event, so only a loaded basemap tile counts.
    if (e.dataType !== "source" || e.tile?.state !== "loaded" || !e.sourceId || ownSources.has(e.sourceId)) return;
    drawn = true;
    tileFailures = 0;
    if (!failed) return;
    failed = false;
    update();
  });
  on("webglcontextlost", () => {
    clearTimeout(contextTimer);
    contextTimer = setTimeout(() => { contextLost = true; update(); }, CONTEXT_WAIT_MS);
  });
  on("webglcontextrestored", () => {
    clearTimeout(contextTimer);
    if (!contextLost) return;
    contextLost = false;
    update();
  });
  on("remove", () => clearTimeout(contextTimer));
}
