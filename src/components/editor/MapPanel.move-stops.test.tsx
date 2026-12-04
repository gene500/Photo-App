// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "@/lib/types";

type Control = { onAdd: () => HTMLElement; onRemove: () => void };
const h = vi.hoisted(() => ({ markers: [] as unknown[], canvas: null as HTMLElement | null }));
vi.mock("mapbox-gl/dist/mapbox-gl.css", () => ({}));
vi.mock("mapbox-gl", () => {
  class Point {
    constructor(public x: number, public y: number) {}
    add(o: { x: number; y: number }) { return new Point(this.x + o.x, this.y + o.y); }
  }
  /** Just enough of a Mapbox marker: where it is, whether it can be dragged, and its drag events. */
  class Marker {
    element: HTMLElement;
    draggable: boolean;
    lngLat = { lng: 0, lat: 0 };
    offset = new Point(0, 0);
    handlers: Record<string, () => void> = {};
    constructor(o: { element: HTMLElement; draggable?: boolean }) { this.element = o.element; this.draggable = !!o.draggable; h.markers.push(this); }
    setLngLat(p: [number, number]) { this.lngLat = { lng: p[0], lat: p[1] }; return this; }
    getLngLat() { return this.lngLat; }
    addTo() { h.canvas!.appendChild(this.element); return this; }
    remove() { this.element.remove(); return this; }
    getElement() { return this.element; }
    setDraggable(v: boolean) { this.draggable = v; return this; }
    getOffset() { return this.offset; }
    setOffset(o: [number, number]) { this.offset = new Point(o[0], o[1]); return this; }
    on(type: string, fn: () => void) { this.handlers[type] = fn; return this; }
  }
  function Map() {
    const controls: Control[] = [];
    // The element Mapbox listens to for the pointer: the markers are inside it, the controls and the page's overlays are not.
    const canvas = document.body.appendChild(document.createElement("div"));
    h.canvas = canvas;
    return {
      getCanvasContainer: () => canvas,
      on: vi.fn(), off: vi.fn(),
      addControl: (c: Control) => { if (typeof c.onAdd === "function") { controls.push(c); document.body.appendChild(c.onAdd()); } },
      remove: () => { for (const c of controls) c.onRemove(); },
      getCenter: () => ({ lat: 0, lng: 0 }), getZoom: () => 10,
      // 1000 px a degree, so the stops below are far apart unless they share a spot.
      project: (p: [number, number] | { lng: number; lat: number }) => (Array.isArray(p) ? new Point(p[0] * 1000, -p[1] * 1000) : new Point(p.lng * 1000, -p.lat * 1000)),
      unproject: (p: { x: number; y: number }) => ({ lng: p.x / 1000, lat: -p.y / 1000 }),
    };
  }
  return { default: { Map, Marker, Point, NavigationControl: function () {}, AttributionControl: function () {} } };
});
vi.mock("@/lib/usage-ping", () => ({ sendUsagePing: vi.fn().mockResolvedValue(true) }));
vi.mock("@/components/settings/SettingsProvider", () => ({ useSettings: () => ({ settings: { mapStyle: "standard" } }) }));

import MapPanel from "./MapPanel";

type FakeMarker = {
  element: HTMLElement; draggable: boolean; lngLat: { lng: number; lat: number }; offset: { x: number; y: number }; handlers: Record<string, () => void>;
  setLngLat: (p: [number, number]) => void;
};
const stop = (id: string, lat: number, lng: number): Stop => ({ id, tripId: "t1", order: 0, name: id, lat, lng, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null });
const two = [stop("a", 37, -119), stop("b", 38, -118)];
const props = () => ({ stops: two, routeGeometry: null, onMapClick: vi.fn(), onStopClick: vi.fn(), onStopMove: vi.fn() });
/** The marker now on the page for a stop. */
const marker = (id: string) => (h.markers as FakeMarker[]).filter((m) => m.element.isConnected && m.element.getAttribute("aria-label")?.endsWith(`: ${id}`)).at(-1)!;
const toggle = () => screen.getByRole("button", { name: "Move stops" });
const press = () => act(() => { fireEvent.click(toggle()); });
/** One pointer move of a drag: Mapbox moves the marker, then fires "drag". */
const dragTo = (m: FakeMarker, lng: number, lat: number) => act(() => { m.setLngLat([lng, lat]); m.handlers.drag?.(); });
const start = (m: FakeMarker) => act(() => { m.handlers.dragstart(); });
const end = (m: FakeMarker) => act(() => { m.handlers.dragend(); });

describe("MapPanel Move stops", () => {
  afterEach(() => { h.markers.length = 0; });

  it("locks the stop markers by default, with the toggle shown not pressed", () => {
    render(<MapPanel {...props()} />);
    expect(marker("a").draggable).toBe(false);
    expect(marker("b").draggable).toBe(false);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText(/Move stops is on/)).toBeNull();
  });

  it("unlocks them only while the toggle is on, and says so", () => {
    render(<MapPanel {...props()} />);
    press();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(marker("a").draggable).toBe(true);
    expect(marker("b").draggable).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Move stops is on: drag a stop's marker.");
    press();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(marker("a").draggable).toBe(false);
    expect(screen.queryByText(/Move stops is on/)).toBeNull();
  });

  it("gives a stop added while the toggle is on a draggable marker", () => {
    const p = props();
    const { rerender } = render(<MapPanel {...p} />);
    press();
    rerender(<MapPanel {...p} stops={[...two, stop("c", 36, -120)]} />);
    expect(marker("c").draggable).toBe(true);
  });

  it("keeps marker selection while locked", () => {
    const p = props();
    render(<MapPanel {...p} />);
    fireEvent.click(marker("b").element);
    expect(p.onStopClick).toHaveBeenCalledWith("b");
  });

  it("saves a drag made while the toggle is on, at the spot a fanned marker was drawn", () => {
    const p = props();
    render(<MapPanel {...p} stops={[stop("a", 37, -119), stop("b", 37, -119)]} />);
    press();
    const m = marker("a");
    const { x, y } = m.offset;
    expect(Math.hypot(x, y)).toBeGreaterThan(0); // fanned
    start(m);
    dragTo(m, -118.5, 37.5);
    end(m);
    expect(p.onStopMove).toHaveBeenCalledTimes(1);
    const [id, at] = p.onStopMove.mock.calls[0];
    expect(id).toBe("a");
    expect(at.lng).toBeCloseTo(-118.5 + x / 1000);
    expect(at.lat).toBeCloseTo(37.5 - y / 1000);
  });

  it("drops a drag that is under way when the toggle is turned off: the marker goes back and nothing is saved", () => {
    const p = props();
    render(<MapPanel {...p} />);
    press();
    const m = marker("a");
    start(m);
    dragTo(m, -117, 39);
    press();
    expect(m.draggable).toBe(false);
    expect(m.lngLat).toEqual({ lng: -119, lat: 37 });
    dragTo(m, -116, 40); // Mapbox keeps following the pointer until it is released
    expect(m.lngLat).toEqual({ lng: -119, lat: 37 });
    end(m);
    expect(p.onStopMove).not.toHaveBeenCalled();
    expect(m.lngLat).toEqual({ lng: -119, lat: 37 });
    // The next drag, with the toggle on again, is an ordinary one.
    press();
    start(m);
    dragTo(m, -117, 39);
    end(m);
    expect(p.onStopMove).toHaveBeenCalledTimes(1);
  });

  it("also drops a drag that Mapbox only starts after the toggle was turned off (pressed, not yet moved)", () => {
    const p = props();
    render(<MapPanel {...p} />);
    press();
    press();
    const m = marker("a");
    start(m);
    dragTo(m, -117, 39);
    end(m);
    expect(p.onStopMove).not.toHaveBeenCalled();
    expect(m.lngLat).toEqual({ lng: -119, lat: 37 });
  });

  // Mapbox only hears a release over its own canvas: one over a button or panel on top of the map has to be passed on.
  describe("a mouse drag released outside the map canvas", () => {
    /** The releases Mapbox gets to see; like Mapbox, one of them ends the drag that is under way. */
    const hearReleases = (m: () => FakeMarker | null) => {
      const heard = vi.fn(() => m()?.handlers.dragend());
      h.canvas!.addEventListener("mouseup", heard);
      return heard;
    };
    const outside = () => document.body.appendChild(document.createElement("button"));

    it("ends the drag, puts the marker back and saves nothing", () => {
      const p = props();
      render(<MapPanel {...p} />);
      press();
      const m = marker("a");
      let live: FakeMarker | null = m;
      const heard = hearReleases(() => live);
      fireEvent.mouseDown(m.element);
      start(m);
      dragTo(m, -117, 39);
      act(() => { fireEvent.mouseUp(outside()); });
      live = null;
      expect(heard).toHaveBeenCalledTimes(1);
      expect(p.onStopMove).not.toHaveBeenCalled();
      expect(m.lngLat).toEqual({ lng: -119, lat: 37 });
      // The next drag is an ordinary one.
      start(m);
      dragTo(m, -117, 39);
      end(m);
      expect(p.onStopMove).toHaveBeenCalledTimes(1);
    });

    it("also ends a press that left the map before Mapbox called it a drag, without spoiling the next drag", () => {
      const p = props();
      render(<MapPanel {...p} />);
      press();
      const m = marker("a");
      const heard = hearReleases(() => null);
      fireEvent.mouseDown(m.element);
      act(() => { fireEvent.mouseUp(outside()); });
      expect(heard).toHaveBeenCalledTimes(1);
      start(m);
      dragTo(m, -117, 39);
      end(m);
      expect(p.onStopMove).toHaveBeenCalledTimes(1);
    });

    it("leaves a release over the map to Mapbox, which saves it", () => {
      const p = props();
      render(<MapPanel {...p} />);
      press();
      const m = marker("a");
      const heard = hearReleases(() => m);
      fireEvent.mouseDown(m.element);
      start(m);
      dragTo(m, -117, 39);
      act(() => { fireEvent.mouseUp(h.canvas!); });
      expect(heard).toHaveBeenCalledTimes(1);
      expect(p.onStopMove).toHaveBeenCalledTimes(1);
      // A later click elsewhere on the page is none of the map's business.
      act(() => { fireEvent.mouseUp(outside()); });
      expect(heard).toHaveBeenCalledTimes(1);
    });

    it("does nothing for a press on a locked marker", () => {
      render(<MapPanel {...props()} />);
      const heard = hearReleases(() => null);
      fireEvent.mouseDown(marker("a").element);
      act(() => { fireEvent.mouseUp(outside()); });
      expect(heard).not.toHaveBeenCalled();
    });
  });

  it("has no toggle and no draggable markers on a read-only map", () => {
    render(<MapPanel {...props()} readOnly />);
    expect(screen.queryByRole("button", { name: "Move stops" })).toBeNull();
    expect(marker("a").draggable).toBe(false);
  });

  it("hides the toggle while there are no stops", () => {
    const p = props();
    const { rerender } = render(<MapPanel {...p} stops={[]} />);
    expect(document.querySelector<HTMLElement>(".move-stops-ctrl")!.hidden).toBe(true);
    rerender(<MapPanel {...p} />);
    expect(document.querySelector<HTMLElement>(".move-stops-ctrl")!.hidden).toBe(false);
  });

  it("is off again on a fresh load", () => {
    const first = render(<MapPanel {...props()} />);
    press();
    first.unmount();
    document.body.innerHTML = "";
    h.markers.length = 0;
    render(<MapPanel {...props()} />);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(marker("a").draggable).toBe(false);
  });
});
