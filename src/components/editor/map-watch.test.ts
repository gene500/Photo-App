import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_NOTICE, TILES_NOTICE, watchMapFailures } from "./map-watch";

const OWN = new Set(["route", "sky"]);

/** A map that only records listeners; `fire` plays the events mapbox-gl sends. */
function start() {
  const handlers: Record<string, ((e: unknown) => void)[]> = {};
  const map = { on: (type: string, fn: (e: unknown) => void) => { (handlers[type] ??= []).push(fn); } };
  const seen: (string | null)[] = [];
  watchMapFailures(map as never, OWN, (n) => seen.push(n));
  const fire = (type: string, e: unknown = {}) => { for (const fn of handlers[type] ?? []) fn(e); };
  return {
    fire,
    notice: () => seen.at(-1) ?? null,
    /** How often the notice appeared or changed: each time is read out again. */
    changes: () => seen.filter((n, i) => n !== (seen[i - 1] ?? null)).length,
    error: (e: unknown) => fire("error", e),
    tileLoaded: (sourceId: string, state = "loaded") => fire("data", { dataType: "source", sourceId, tile: { state } }),
  };
}
const tileError = (status: number, sourceId = "composite") => ({ error: { status, message: "x" }, sourceId, tile: { state: "errored" } });

describe("watchMapFailures", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([401, 403])("keeps the notice for rejected tiles (%i) while only the app's own layers load (F21-63)", (status) => {
    const m = start();
    for (let i = 0; i < 5; i++) {
      m.error(tileError(status));
      m.tileLoaded("route");
      m.tileLoaded("sky");
    }
    expect(m.notice()).toBe(TILES_NOTICE);
    expect(m.changes()).toBe(1);
  });

  it("keeps the notice after a tile that failed, which also arrives as a tile event (F21-63)", () => {
    const m = start();
    m.error(tileError(401));
    m.tileLoaded("composite", "errored");
    expect(m.notice()).toBe(TILES_NOTICE);
  });

  it("clears the notice once a basemap tile loads", () => {
    const m = start();
    m.error({ error: { status: 500 } });
    expect(m.notice()).toBe(TILES_NOTICE);
    m.tileLoaded("composite");
    expect(m.notice()).toBeNull();
  });

  it.each([
    ["the tile list (TileJSON) fails", { error: { status: 500 }, sourceId: "composite" }],
    ["the tile list is refused", { error: { message: "Failed to fetch" }, sourceId: "composite" }],
    ["the tile list is not JSON", { error: Object.assign(new SyntaxError("Unexpected token <"), {}), sourceId: "composite" }],
    ["the style is not JSON", { error: new SyntaxError("Unexpected token <") }],
  ])("shows the notice when %s (F21-64)", (_name, event) => {
    const m = start();
    m.error(event);
    expect(m.notice()).toBe(TILES_NOTICE);
  });

  it("shows the notice when the map session is refused and mapbox wipes the map, and keeps it (F21-64)", () => {
    const m = start();
    m.fire("style.load");
    m.tileLoaded("composite");
    m.error({ error: new Error("A valid Mapbox access token is required to use Mapbox GL JS. To create an account or a new access token, visit https://account.mapbox.com/") });
    expect(m.notice()).toBe(TILES_NOTICE);
    m.tileLoaded("composite"); // a tile already on its way does not bring the wiped map back
    expect(m.notice()).toBe(TILES_NOTICE);
  });

  it("calls the map blank only after several basemap tiles fail with none loaded (F21-64)", () => {
    const m = start();
    for (let i = 0; i < 3; i++) m.error(tileError(500));
    expect(m.notice()).toBeNull();
    m.error(tileError(429));
    expect(m.notice()).toBe(TILES_NOTICE);
    m.tileLoaded("composite");
    expect(m.notice()).toBeNull();
  });

  it("says nothing about failed tiles once part of the map has loaded", () => {
    const m = start();
    m.tileLoaded("composite");
    for (let i = 0; i < 20; i++) m.error(tileError(500));
    m.error({ error: { status: 404 } }); // a late sprite or font error
    m.error({ error: { message: "Failed to fetch" } });
    expect(m.notice()).toBeNull();
  });

  it("still reports a rejected token after the map has loaded", () => {
    const m = start();
    m.tileLoaded("composite");
    m.error({ error: { status: 401 } });
    expect(m.notice()).toBe(TILES_NOTICE);
  });

  it("ignores errors from the app's own layers and ordinary errors", () => {
    const m = start();
    m.error({ error: { message: "bad data" }, sourceId: "route" });
    for (let i = 0; i < 6; i++) m.error(tileError(500, "sky"));
    m.error({ error: new Error('layer "x" does not exist') });
    m.fire("style.load");
    m.error({ error: new SyntaxError("later parse error") });
    expect(m.notice()).toBeNull();
  });

  it("says nothing however long the map takes", () => {
    const m = start();
    vi.advanceTimersByTime(10 * 60_000);
    expect(m.notice()).toBeNull();
  });

  it("reports a lost graphics context that does not come back (F21-64)", () => {
    const m = start();
    m.fire("webglcontextlost");
    vi.advanceTimersByTime(4_999);
    expect(m.notice()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(m.notice()).toBe(CONTEXT_NOTICE);
    m.fire("webglcontextrestored");
    expect(m.notice()).toBeNull();
  });

  it("says nothing when the graphics context comes straight back, or the map is removed", () => {
    const m = start();
    m.fire("webglcontextlost");
    m.fire("webglcontextrestored");
    m.fire("webglcontextlost");
    m.fire("remove");
    vi.advanceTimersByTime(60_000);
    expect(m.notice()).toBeNull();
  });
});
