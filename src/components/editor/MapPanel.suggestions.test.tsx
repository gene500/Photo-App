// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Stop, Suggestion } from "@/lib/types";

const h = vi.hoisted(() => ({ markers: [] as unknown[], popups: [] as unknown[], canvas: null as HTMLElement | null }));
vi.mock("mapbox-gl/dist/mapbox-gl.css", () => ({}));
vi.mock("mapbox-gl", () => {
  class Point {
    constructor(public x: number, public y: number) {}
  }
  class Marker {
    element: HTMLElement;
    lngLat = { lng: 0, lat: 0 };
    constructor(o: { element: HTMLElement }) { this.element = o.element; h.markers.push(this); }
    setLngLat(p: [number, number]) { this.lngLat = { lng: p[0], lat: p[1] }; return this; }
    getLngLat() { return this.lngLat; }
    addTo() { h.canvas!.appendChild(this.element); return this; }
    remove() { this.element.remove(); return this; }
    getElement() { return this.element; }
  }
  class Popup {
    open = false;
    lngLat: [number, number] | null = null;
    content: HTMLElement | null = null;
    constructor() { h.popups.push(this); }
    setLngLat(p: [number, number]) { this.lngLat = p; return this; }
    setDOMContent(c: HTMLElement) { this.content = c; return this; }
    addTo() { this.open = true; return this; }
    remove() { this.open = false; return this; }
  }
  function Map() {
    const canvas = document.body.appendChild(document.createElement("div"));
    h.canvas = canvas;
    return {
      getCanvasContainer: () => canvas,
      on: vi.fn(), off: vi.fn(), addControl: vi.fn(),
      remove: () => canvas.remove(),
      getCenter: () => ({ lat: 0, lng: 0 }), getZoom: () => 10,
      project: () => new Point(0, 0),
    };
  }
  return { default: { Map, Marker, Popup, Point, NavigationControl: function () {}, AttributionControl: function () {} } };
});
vi.mock("@/lib/usage-ping", () => ({ sendUsagePing: vi.fn().mockResolvedValue(true) }));
vi.mock("@/components/settings/SettingsProvider", () => ({ useSettings: () => ({ settings: { mapStyle: "standard" } }) }));
vi.mock("@/lib/place-photo-cache", () => ({ loadPlacePhoto: vi.fn(async () => null) }));

import MapPanel from "./MapPanel";

type FakeMarker = { element: HTMLElement; lngLat: { lng: number; lat: number } };
type FakePopup = { open: boolean; content: HTMLElement | null };
const spot = (id: string, lat = 37, lng = -119, extra: Partial<Suggestion> = {}): Suggestion => ({ osmId: id, name: `Spot ${id}`, kind: "viewpoint", lat, lng, ...extra }) as Suggestion;
const a = spot("a");
const b = spot("b", 38, -118);
const c = spot("c", 39, -117);
const stops: Stop[] = [];
const onSuggestionClick = vi.fn();
const base = { stops, routeGeometry: null, onMapClick: vi.fn(), onStopClick: vi.fn(), onSuggestionClick };
/** The dot now on the page for a suggestion. */
const dot = (name: string) => document.querySelector<HTMLElement>(`[aria-label="Suggestion: ${name}"]`)!;
const openPopups = () => (h.popups as FakePopup[]).filter((p) => p.open);
const hover = (el: HTMLElement) => act(() => { el.dispatchEvent(Object.assign(new Event("pointerenter"), { pointerType: "mouse" })); });

describe("MapPanel suggestion markers", () => {
  afterEach(() => { h.markers.length = 0; h.popups.length = 0; onSuggestionClick.mockClear(); });

  it("highlighting toggles the dot's size in place without rebuilding any marker", () => {
    const list = [a, b];
    const { rerender } = render(<MapPanel {...base} suggestions={list} />);
    const first = dot("Spot a");
    expect(first.classList.contains("h-3.5")).toBe(true);
    rerender(<MapPanel {...base} suggestions={list} highlightedSuggestionId="a" />);
    expect(dot("Spot a")).toBe(first);
    expect(h.markers).toHaveLength(2);
    expect(first.classList.contains("h-5")).toBe(true);
    expect(first.classList.contains("w-5")).toBe(true);
    expect(first.classList.contains("h-3.5")).toBe(false);
    expect(first.classList.contains("opacity-70")).toBe(false);
    expect(dot("Spot b").classList.contains("opacity-70")).toBe(true);
    rerender(<MapPanel {...base} suggestions={list} highlightedSuggestionId={null} />);
    expect(first.classList.contains("h-3.5")).toBe(true);
    expect(first.classList.contains("w-3.5")).toBe(true);
    expect(first.classList.contains("opacity-70")).toBe(true);
    expect(first.classList.contains("h-5")).toBe(false);
  });

  it("keeps the markers of places still listed, adds and removes only the difference, and animates only new ones", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b]} />);
    const keptA = dot("Spot a");
    const goneB = dot("Spot b");
    expect(keptA.classList.contains("anim-dot-in")).toBe(true);
    expect(goneB.style.animationDelay).toBe("45ms");
    // A re-rank with new objects (popularity arrived), one place gone and one new.
    rerender(<MapPanel {...base} suggestions={[c, { ...a, popularity: 12 }]} />);
    expect(dot("Spot a")).toBe(keptA);
    expect(goneB.isConnected).toBe(false);
    expect(h.markers).toHaveLength(3);
    expect(dot("Spot c").classList.contains("anim-dot-in")).toBe(true);
    expect(dot("Spot c").style.animationDelay).toBe("0ms");
    // A place that comes back is a new marker but does not fade in again.
    rerender(<MapPanel {...base} suggestions={[a, b, c]} />);
    expect(dot("Spot b").classList.contains("anim-dot-in")).toBe(false);
  });

  it("moves and renames a kept marker when its place changed", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a]} />);
    const el = dot("Spot a");
    rerender(<MapPanel {...base} suggestions={[spot("a", 40, -110, { name: "Renamed" })]} />);
    expect(dot("Renamed")).toBe(el);
    expect(el.title).toBe("Suggestion: Renamed");
    expect((h.markers as FakeMarker[])[0].lngLat).toEqual({ lng: -110, lat: 40 });
  });

  it("closes the popup only when its own marker is removed", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b]} />);
    hover(dot("Spot a"));
    expect(openPopups()).toHaveLength(1);
    rerender(<MapPanel {...base} suggestions={[a, b]} highlightedSuggestionId="b" />);
    rerender(<MapPanel {...base} suggestions={[a]} />);
    expect(openPopups()).toHaveLength(1);
    rerender(<MapPanel {...base} suggestions={[b]} />);
    expect(openPopups()).toHaveLength(0);
  });

  it("a kept marker's popup and click use the newest data", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a]} />);
    rerender(<MapPanel {...base} suggestions={[{ ...a, kind: "peak" }]} />);
    hover(dot("Spot a"));
    expect(openPopups()[0].content!.textContent).toContain("Peak");
    fireEvent.click(dot("Spot a"));
    expect(openPopups()).toHaveLength(0);
    expect(onSuggestionClick).toHaveBeenCalledWith("a");
  });

  /** The dots' names in document order, which is their Tab and stacking order. */
  const order = () => [...document.querySelectorAll('[aria-label^="Suggestion: "]')].map((el) => el.getAttribute("aria-label")!.replace("Suggestion: Spot ", "")).join("");
  /** Every element taken out of the map's marker container while `change` runs (a move counts). */
  function takenOut(change: () => void) {
    const seen = new MutationObserver(() => {});
    seen.observe(h.canvas!, { childList: true });
    change();
    const removed = seen.takeRecords().flatMap((r) => [...r.removedNodes]);
    seen.disconnect();
    return removed;
  }

  it("keeps the dots in the list's order after a re-rank, without replaying entry animations (F27)", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b, c]} />);
    const els = [dot("Spot a"), dot("Spot b"), dot("Spot c")];
    const moved = takenOut(() => rerender(<MapPanel {...base} suggestions={[c, a, b]} />));
    expect(order()).toBe("cab");
    expect(moved.length).toBeGreaterThan(0);
    // Putting an element back in the page restarts its CSS animation, so a moved dot has given the class up.
    for (const el of moved) expect((el as HTMLElement).classList.contains("anim-dot-in")).toBe(false);
    expect([dot("Spot a"), dot("Spot b"), dot("Spot c")]).toEqual(els);
    expect(h.markers).toHaveLength(3);
    // An unchanged order moves nothing.
    expect(takenOut(() => rerender(<MapPanel {...base} suggestions={[c, a, b]} highlightedSuggestionId="a" />))).toHaveLength(0);
  });

  it("puts a new dot at its place in the list and lets it fade in (F27)", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b]} />);
    rerender(<MapPanel {...base} suggestions={[a, c, b]} />);
    expect(order()).toBe("acb");
    expect(dot("Spot c").classList.contains("anim-dot-in")).toBe(true);
  });

  it.each(["a", "b", "c"])("never moves the focused dot (%s) while restoring the order, and keeps its popup (F27)", (id) => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b, c]} />);
    const el = dot(`Spot ${id}`);
    act(() => el.focus());
    const moved = takenOut(() => rerender(<MapPanel {...base} suggestions={[c, a, b]} />));
    expect(order()).toBe("cab");
    expect(moved).not.toContain(el);
    expect(document.activeElement).toBe(el);
    expect(openPopups()).toHaveLength(1);
  });

  it("does not move the hovered dot whose popup is open (F27)", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b, c]} />);
    const el = dot("Spot a");
    hover(el);
    const moved = takenOut(() => rerender(<MapPanel {...base} suggestions={[c, b, a]} />));
    expect(order()).toBe("cba");
    expect(moved).not.toContain(el);
    expect(openPopups()).toHaveLength(1);
  });

  it("updates an open popup when its place's popularity arrives (F27)", () => {
    const { rerender } = render(<MapPanel {...base} suggestions={[a, b]} />);
    hover(dot("Spot a"));
    const popup = openPopups()[0];
    const before = popup.content;
    // Nothing shown in the popup changed: it is left alone.
    rerender(<MapPanel {...base} suggestions={[{ ...a }, { ...b, popularity: 5 }]} />);
    expect(popup.content).toBe(before);
    rerender(<MapPanel {...base} suggestions={[{ ...a, popularity: 12 }, b]} />);
    expect(openPopups()).toEqual([popup]);
    expect(popup.content!.querySelector('[data-testid="suggestion-popup-popularity"]')?.textContent).toContain("photos nearby");
  });

  it("builds fresh markers on a new map (React strict mode creates the map twice)", async () => {
    const { StrictMode } = await import("react");
    render(<StrictMode><MapPanel {...base} suggestions={[a]} /></StrictMode>);
    expect(dot("Spot a")?.isConnected).toBe(true);
    expect(document.querySelectorAll('[aria-label="Suggestion: Spot a"]')).toHaveLength(1);
  });
});
