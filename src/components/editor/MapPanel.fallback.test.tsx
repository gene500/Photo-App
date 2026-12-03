// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ ctor: vi.fn(), supported: vi.fn(() => true), handlers: {} as Record<string, (e: unknown) => void> }));
vi.mock("mapbox-gl/dist/mapbox-gl.css", () => ({}));
vi.mock("mapbox-gl", () => ({
  default: {
    supported: () => h.supported(),
    Map: function (options: unknown) { return h.ctor(options); },
    NavigationControl: function () {},
    AttributionControl: function () {},
  },
}));
vi.mock("@/lib/usage-ping", () => ({ sendUsagePing: vi.fn().mockResolvedValue(true) }));
vi.mock("@/components/settings/SettingsProvider", () => ({ useSettings: () => ({ settings: { mapStyle: "standard" } }) }));

import { sendUsagePing } from "@/lib/usage-ping";
import MapPanel from "./MapPanel";

const props = { stops: [], routeGeometry: null, onMapClick: vi.fn(), onStopClick: vi.fn() };

describe("MapPanel fallbacks", () => {
  beforeEach(() => { h.supported.mockReturnValue(true); });
  afterEach(() => { h.ctor.mockReset(); vi.mocked(sendUsagePing).mockClear(); });

  it("calls onUnavailable instead of throwing when the Map constructor fails", () => {
    h.ctor.mockImplementation(() => { throw new Error("Failed to initialize WebGL."); });
    const onUnavailable = vi.fn();
    expect(() => render(<MapPanel {...props} onUnavailable={onUnavailable} />)).not.toThrow();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });

  it("turns off the optional Mapbox performance reports (browser, screen and graphics details)", () => {
    h.ctor.mockImplementation(() => { throw new Error("stop after reading the options"); });
    render(<MapPanel {...props} onUnavailable={vi.fn()} />);
    expect(h.ctor).toHaveBeenCalledWith(expect.objectContaining({ performanceMetricsCollection: false }));
  });

  it("calls onUnavailable when mapboxgl.supported() is false", () => {
    h.supported.mockReturnValue(false);
    const onUnavailable = vi.fn();
    render(<MapPanel {...props} onUnavailable={onUnavailable} />);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(h.ctor).not.toHaveBeenCalled();
  });

  it("shows one notice for a rejected token, none for an ordinary error", () => {
    h.ctor.mockImplementation(() => ({
      on: (type: string, fn: (e: unknown) => void) => { h.handlers[type] = fn; },
      off: vi.fn(),
      addControl: vi.fn(),
      remove: vi.fn(),
      getCenter: () => ({ lat: 0, lng: 0 }),
      getZoom: () => 3,
    }));
    render(<MapPanel {...props} />);
    act(() => h.handlers.error({ error: { status: 404 }, tile: {} }));
    expect(screen.queryByText(/Map tiles could not be loaded/)).toBeNull();
    act(() => h.handlers.error({ error: { status: 401 } }));
    act(() => h.handlers.error({ error: { status: 401 } }));
    expect(screen.getAllByText(/Map tiles could not be loaded/)).toHaveLength(1);
  });

  it("also warns when the style itself fails (404, 500, network), and clears once a tile loads", () => {
    h.ctor.mockImplementation(() => ({
      on: (type: string, fn: (e: unknown) => void) => { h.handlers[type] = fn; },
      off: vi.fn(),
      addControl: vi.fn(),
      remove: vi.fn(),
      getCenter: () => ({ lat: 0, lng: 0 }),
      getZoom: () => 3,
    }));
    render(<MapPanel {...props} />);
    act(() => h.handlers.error({ error: { status: 404 } }));
    expect(screen.getAllByText(/Map tiles could not be loaded/)).toHaveLength(1);
    // The app's own layers load whatever the map service does (F21-63).
    act(() => h.handlers.data({ dataType: "source", sourceId: "route", tile: { state: "loaded" } }));
    expect(screen.getAllByText(/Map tiles could not be loaded/)).toHaveLength(1);
    act(() => h.handlers.data({ dataType: "source", sourceId: "composite", tile: { state: "loaded" } }));
    expect(screen.queryByText(/Map tiles could not be loaded/)).toBeNull();
    act(() => h.handlers.error({ error: { status: 401 } }));
    expect(screen.getAllByText(/Map tiles could not be loaded/)).toHaveLength(1);
  });

  it.each(["route", "sky", "sky-labels", "access-trail", "hike-route"])("does not clear the notice for a tile of its own %s layer (F21-63)", (sourceId) => {
    h.ctor.mockImplementation(() => ({ ...fakeMap(), on: (type: string, fn: (e: unknown) => void) => { h.handlers[type] = fn; } }));
    render(<MapPanel {...props} />);
    act(() => h.handlers.error({ error: { status: 401 } }));
    act(() => h.handlers.data({ dataType: "source", sourceId, tile: { state: "loaded" } }));
    expect(screen.getByRole("status").textContent).toBe("Map tiles could not be loaded.");
  });

  it("reports a graphics context that stays lost (F21-64)", () => {
    vi.useFakeTimers();
    h.ctor.mockImplementation(() => ({ ...fakeMap(), on: (type: string, fn: (e: unknown) => void) => { h.handlers[type] = fn; } }));
    render(<MapPanel {...props} />);
    act(() => h.handlers.webglcontextlost({}));
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.getByRole("status").textContent).toMatch(/map stopped working.*reload the page/i);
    vi.useRealTimers();
  });

  it("puts its notice in the place the editor gives for it (F21-65)", () => {
    h.ctor.mockImplementation(() => ({ ...fakeMap(), on: (type: string, fn: (e: unknown) => void) => { h.handlers[type] = fn; } }));
    const slot = document.body.appendChild(document.createElement("div"));
    const { unmount } = render(<MapPanel {...props} noticeSlot={slot} />);
    act(() => h.handlers.error({ error: { status: 401 } }));
    expect(slot.textContent).toBe("Map tiles could not be loaded.");
    unmount();
    slot.remove();
  });

  const fakeMap = () => ({
    on: vi.fn(), off: vi.fn(), addControl: vi.fn(), remove: vi.fn(),
    getCenter: () => ({ lat: 0, lng: 0 }), getZoom: () => 3,
  });

  it("sends one map-load ping per map start, even when strict mode runs the effect twice", () => {
    h.ctor.mockImplementation(fakeMap);
    render(<StrictMode><MapPanel {...props} /></StrictMode>);
    expect(h.ctor.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(sendUsagePing).toHaveBeenCalledTimes(1);
    expect(sendUsagePing).toHaveBeenCalledWith("map-load");
  });

  it("sends no ping when the map cannot start", () => {
    h.supported.mockReturnValue(false);
    render(<MapPanel {...props} onUnavailable={vi.fn()} />);
    expect(sendUsagePing).not.toHaveBeenCalled();
  });

  it("is not broken by a ping that rejects", () => {
    vi.mocked(sendUsagePing).mockRejectedValueOnce(new Error("offline"));
    h.ctor.mockImplementation(fakeMap);
    expect(() => render(<MapPanel {...props} />)).not.toThrow();
  });
});
