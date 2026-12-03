// @vitest-environment jsdom
// The preview as real users get it (map paused, failed, slow, or a build with no token): framed on the trip itself.
// The fixed viewport of the fake-map test build is covered in FakeMapPanel.test.tsx.
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Stop, Suggestion } from "@/lib/types";
import { FakeMapPanel } from "./FakeMapPanel";

vi.mock("@/lib/place-photo-cache", () => ({ loadPlacePhoto: vi.fn(async () => null) }));

const stop = (id: string, name: string, lat: number, lng: number, extra: Partial<Stop> = {}): Stop => ({
  id, tripId: "t1", order: 0, name, lat, lng, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null, ...extra,
});
const walk = [stop("a", "Bridge", 40.706, -73.997), stop("b", "Tower", 40.748, -73.985), stop("c", "Park", 40.785, -73.968)];
const base = { stops: [] as Stop[], routeGeometry: null, onMapClick: vi.fn(), onStopClick: vi.fn() };

const map = () => screen.getByTestId("map");
const at = (name: string | RegExp, role = "button") => {
  const el = screen.getByRole(role, { name });
  return { left: parseFloat(el.style.left.replace("calc(", "")), top: parseFloat(el.style.top.replace("calc(", "")) };
};
const inView = (p: { left: number; top: number }) => p.left >= 0 && p.left <= 100 && p.top >= 0 && p.top <= 100;
const rect = (width: number, height: number, top = 0) => ({ left: 0, top, width, height, right: width, bottom: top + height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
function clickAt(x: number, y: number, width = 1000, height = 600) {
  vi.spyOn(map(), "getBoundingClientRect").mockReturnValue(rect(width, height));
  fireEvent.click(map(), { clientX: x, clientY: y });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("preview framed on the trip", () => {
  it("shows every stop of a trip far from California", () => {
    render(<FakeMapPanel {...base} stops={walk} />);
    for (const n of ["Stop 1: Bridge", "Stop 2: Tower", "Stop 3: Park"]) expect(inView(at(n))).toBe(true);
    // North is up and the trip is spread over the view, not squeezed into one point.
    expect(at("Stop 3: Park").top).toBeLessThan(at("Stop 1: Bridge").top - 30);
  });

  it("turns a click into a place inside the framed area", () => {
    const onMapClick = vi.fn();
    render(<FakeMapPanel {...base} stops={walk} onMapClick={onMapClick} />);
    clickAt(500, 300);
    const p = onMapClick.mock.calls[0][0];
    expect(p.lat).toBeCloseTo(40.7455, 3);
    expect(p.lng).toBeCloseTo(-73.9825, 3);
  });

  it("reports the trip's own middle as the centre", () => {
    const onCenterChange = vi.fn();
    render(<FakeMapPanel {...base} stops={walk} onCenterChange={onCenterChange} />);
    const c = onCenterChange.mock.lastCall![0];
    expect(c.lat).toBeCloseTo(40.7455, 4);
    expect(c.lng).toBeCloseTo(-73.9825, 4);
  });

  it.each([
    ["one stop", [stop("a", "Only", 55.95, -3.19)]],
    ["identical stops", [stop("a", "Only", 55.95, -3.19), stop("b", "Twin", 55.95, -3.19)]],
  ])("centres %s", (_name, stops) => {
    render(<FakeMapPanel {...base} stops={stops} />);
    const p = at("Stop 1: Only");
    expect(p.left).toBeCloseTo(50, 0);
    expect(p.top).toBeCloseTo(50, 0);
  });

  it("keeps a trip across longitude 180 together, and clicks stay in range", () => {
    const onMapClick = vi.fn();
    render(<FakeMapPanel {...base} onMapClick={onMapClick} stops={[stop("a", "West", -17, 179.9), stop("b", "East", -17.1, -179.9)]} routeGeometry={[[179.9, -17], [-179.9, -17.1]]} />);
    expect(inView(at("Stop 1: West"))).toBe(true);
    expect(inView(at("Stop 2: East"))).toBe(true);
    expect(at("Stop 2: East").left).toBeGreaterThan(at("Stop 1: West").left + 30);
    const xs = screen.getByTestId("route-line").getAttribute("points")!.split(" ").map((p) => Number(p.split(",")[0]));
    for (const x of xs) expect(x >= 0 && x <= 100).toBe(true);
    clickAt(999, 300);
    expect(onMapClick.mock.calls[0][0].lng).toBeGreaterThanOrEqual(-180);
    expect(onMapClick.mock.calls[0][0].lng).toBeLessThan(-179);
  });

  it("frames the route, the parking lot and the dropped pin along with the stops", () => {
    const lot = stop("a", "Arch", 40.706, -73.997, { access: { lat: 40.65, lng: -74.1, name: "Lot", walkMeters: 400 } });
    render(<FakeMapPanel {...base} stops={[lot, walk[2]!]} routeGeometry={[[-73.997, 40.706], [-73.8, 40.72], [-73.968, 40.785]]} pending={{ lat: 41.5, lng: -73.9 }} />);
    expect(inView(at("Parking for Arch: Lot", "img"))).toBe(true);
    expect(inView(at("Selected place on the map", "img"))).toBe(true);
    const pts = screen.getByTestId("route-line").getAttribute("points")!.split(" ").map((p) => p.split(",").map(Number));
    for (const [x, y] of pts) expect(inView({ left: x!, top: y! })).toBe(true);
  });

  it("does not move the view for a pin dropped by clicking it", () => {
    const onMapClick = vi.fn();
    const { rerender } = render(<FakeMapPanel {...base} stops={walk} onMapClick={onMapClick} />);
    const before = at("Stop 1: Bridge");
    expect(inView(before)).toBe(true);
    clickAt(20, 20);
    rerender(<FakeMapPanel {...base} stops={walk} onMapClick={onMapClick} pending={onMapClick.mock.calls[0][0]} />);
    expect(at("Stop 1: Bridge")).toEqual(before);
    expect(at("Selected place on the map", "img").left).toBeCloseTo(2, 1);
  });

  it("does not move a widened view either when it is clicked", () => {
    const onMapClick = vi.fn();
    const props = { ...base, stops: walk, onMapClick };
    const { rerender } = render(<FakeMapPanel {...props} pending={{ lat: 41.5, lng: -73.9 }} />);
    const wide = at("Stop 1: Bridge");
    clickAt(20, 20);
    rerender(<FakeMapPanel {...props} pending={onMapClick.mock.calls[0][0]} />);
    expect(at("Stop 1: Bridge")).toEqual(wide);
    rerender(<FakeMapPanel {...props} pending={null} />);
    expect(at("Stop 1: Bridge")).not.toEqual(wide);
  });

  it("keeps the sunrise and sunset lines short enough to see", () => {
    render(<FakeMapPanel {...base} stops={walk} sky={{ lat: 40.748, lng: -73.985, sunrise: 90, sunset: 270 }} />);
    for (const name of ["sunrise", "sunset"]) {
      const [a, b] = screen.getByTestId(`sky-line-${name}`).getAttribute("points")!.split(" ").map((p) => p.split(",").map(Number));
      expect(Math.abs(b![0]! - a![0]!) * 10).toBeCloseTo(90, -1); // about 90 px of a 1000 px wide view
    }
  });

  it("draws only the suggestion dots that are in view, so focus never lands off screen", () => {
    const near: Suggestion = { osmId: "n1", name: "Near view", lat: 40.75, lng: -73.98, kind: "viewpoint" };
    const far: Suggestion = { osmId: "n2", name: "Far view", lat: 42, lng: -76, kind: "viewpoint" };
    render(<FakeMapPanel {...base} stops={walk} suggestions={[near, far]} highlightedSuggestionId="n2" />);
    expect(inView(at("Suggestion: Near view"))).toBe(true);
    expect(screen.queryByRole("button", { name: "Suggestion: Far view" })).toBeNull();
    expect(screen.queryByTestId("suggestion-popup")).toBeNull();
  });

  it("frames an empty trip on its name's place", () => {
    const onCenterChange = vi.fn();
    const onMapClick = vi.fn();
    render(<FakeMapPanel {...base} onMapClick={onMapClick} onCenterChange={onCenterChange} flyTo={{ lat: 55.95, lng: -3.19, nonce: 1, area: { bbox: [-3.45, 55.82, -3.07, 56.0] } }} />);
    expect(onCenterChange.mock.lastCall![0].lng).toBeCloseTo(-3.26, 3);
    clickAt(500, 300);
    expect(onMapClick.mock.calls[0][0].lat).toBeCloseTo(55.91, 3);
  });
});

describe("preview with nothing to show", () => {
  it("reports that it has no centre, and a click does nothing", () => {
    const onCenterChange = vi.fn();
    const onMapClick = vi.fn();
    render(<FakeMapPanel {...base} onMapClick={onMapClick} onCenterChange={onCenterChange} />);
    clickAt(500, 300);
    expect(onMapClick).not.toHaveBeenCalled();
    expect(onCenterChange.mock.calls).toEqual([[null]]);
    expect(map().className).not.toContain("cursor-crosshair");
    expect(map().textContent).toBe(""); // the editor's own empty-trip hint sits here: no second message under it
  });

  it("takes the centre back when what it was showing goes", () => {
    const onCenterChange = vi.fn();
    const { rerender } = render(<FakeMapPanel {...base} stops={walk} onCenterChange={onCenterChange} />);
    rerender(<FakeMapPanel {...base} onCenterChange={onCenterChange} />);
    expect(onCenterChange.mock.lastCall).toEqual([null]);
  });

  it("speaks to a viewer of a shared page", () => {
    render(<FakeMapPanel {...base} readOnly />);
    expect(screen.getByText("No stops to show yet.")).toBeTruthy();
  });
});

describe("preview controls are honest", () => {
  it("has no Zoom to fit button, and says what cannot be done", () => {
    render(<FakeMapPanel {...base} stops={walk} />);
    expect(screen.queryByRole("button", { name: "Zoom to fit all stops" })).toBeNull();
    expect(screen.getByText("Simple preview: you can't zoom it or drag stops.")).toBeTruthy();
    expect(map().className).toContain("cursor-crosshair");
  });

  it("says so in its own words on a shared page", () => {
    render(<FakeMapPanel {...base} stops={walk} readOnly />);
    expect(screen.getByText("Simple preview: you can't move or zoom it.")).toBeTruthy();
  });
});

describe("preview clear of what floats over it", () => {
  const media = (match: (q: string) => boolean) => vi.stubGlobal("matchMedia", (q: string) => ({ matches: match(q), media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as never);
  const measured = (width: number, height: number, sheetTop?: number) =>
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.getAttribute("aria-label") === "Trip panel") return rect(width, window.innerHeight - sheetTop!, sheetTop);
      return rect(width, height);
    });
  const spread = [stop("a", "SW", 40, -75), stop("b", "NE", 41, -73), stop("c", "NW", 41, -75)];

  it("frames the stops to the right of the trip panel on a desktop", () => {
    media(() => false);
    measured(1280, 740);
    render(<FakeMapPanel {...base} stops={spread} />);
    for (const n of [/^Stop 1/, /^Stop 2/, /^Stop 3/]) {
      expect(inView(at(n))).toBe(true);
      expect((at(n).left / 100) * 1280).toBeGreaterThanOrEqual(399);
    }
  });

  it("uses the whole preview in short landscape, where it sits beside the side panel", () => {
    media(() => true);
    measured(550, 390);
    render(<FakeMapPanel {...base} stops={spread} />);
    for (const n of [/^Stop 1/, /^Stop 2/, /^Stop 3/]) expect(inView(at(n))).toBe(true);
    expect((at(/^Stop 1/).left / 100) * 550).toBeLessThan(150);
    expect(parseFloat(screen.getByText(/^Simple preview/).style.bottom)).toBe(4);
  });

  it("frames the stops above the bottom sheet on a phone", () => {
    media((q) => q === "(max-width: 1023px)"); // the short landscape query also names a max-width
    vi.stubGlobal("innerHeight", 800);
    measured(390, 740, 440); // the sheet covers the lower 360 px
    render(<><FakeMapPanel {...base} stops={spread} /><aside aria-label="Trip panel" /></>);
    for (const n of [/^Stop 1/, /^Stop 2/, /^Stop 3/]) {
      expect((at(n).top / 100) * 740).toBeLessThanOrEqual(740 - 360);
      expect((at(n).top / 100) * 740).toBeGreaterThanOrEqual(95);
    }
    // The note stays above the sheet too.
    expect(parseFloat(screen.getByText(/^Simple preview/).style.bottom)).toBeGreaterThanOrEqual(360);
  });
});
