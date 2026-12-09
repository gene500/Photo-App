// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { localDateOnly } from "@/lib/dates";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { SETTINGS_KEY } from "@/lib/settings";
import { resetPlacePhotoCache } from "@/lib/place-photo-cache";

vi.mock("@/lib/api-client", () => ({
  api: {
    directions: vi.fn(), addStop: vi.fn(), suggestions: vi.fn(), reorderStops: vi.fn(), resolveAccess: vi.fn(),
    updateStop: vi.fn(), uploadPhoto: vi.fn(), deleteStop: vi.fn(), updateTrip: vi.fn(), reverseGeocode: vi.fn(), suggestionPopularity: vi.fn(), placePhoto: vi.fn(async () => ({ photo: null })), geocode: vi.fn(), optimizeOrder: vi.fn(), getTrip: vi.fn(), locate: vi.fn(async () => ({ area: null })),
  },
}));
vi.mock("./MapView", () => ({
  MapView: (p: import("./map-types").MapViewProps) => (
    <div>
      <button type="button" onClick={() => p.onMapClick({ lat: 37.5, lng: -119.5 })}>drop pin</button>
      <button type="button" onClick={() => p.onCenterChange?.({ lat: 38.7, lng: -109.6 })}>move map</button>
      <button type="button" onClick={() => p.onCenterChange?.(null)}>blank map</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopClick(p.stops[0].id)}>click first marker</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopMove?.(p.stops[0].id, { lat: 38, lng: -118 })}>drag first marker</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopMove?.(p.stops[0].id, { lat: 39, lng: -117 })}>drag first marker elsewhere</button>
      {p.stops[0] && <span data-testid="first-stop">{p.stops[0].lat},{p.stops[0].lng}</span>}
      {p.routeGeometry && <span data-testid="route-line">{p.routeGeometry.length}</span>}
      <button type="button" onClick={() => p.suggestions?.[0] && p.onSuggestionClick?.(p.suggestions[0].osmId)}>click first suggestion</button>
      {p.flyTo && <span data-testid="fly-to">{p.flyTo.lat},{p.flyTo.lng},{p.flyTo.area ? "area" : "point"}</span>}
      {p.mapAllowed === false && <span data-testid="map-paused" />}
      {p.pending && <span data-testid="pending-pin">{p.pending.lat},{p.pending.lng}</span>}
    </div>
  ),
}));
vi.mock("./SearchBar", () => ({
  SearchBar: ({ onSelect }: { onSelect: (p: { name: string; lat: number; lng: number }) => void }) => (
    <button type="button" onClick={() => onSelect({ name: "Fresno, California", lat: 36.74, lng: -119.79 })}>pick place</button>
  ),
}));
// dnd-kit's drag gestures can't be simulated in jsdom, so the real StopList is kept for
// rendering but wrapped with a button that invokes the same onReorder a drag-end would.
vi.mock("./StopList", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./StopList")>();
  type Props = Parameters<typeof actual.StopList>[0];
  function StopList(props: Props) {
    return (
      <>
        <button type="button" onClick={() => props.onReorder([...props.stops].reverse().map((s) => s.id))}>reorder</button>
        <button type="button" onClick={() => { const ids = props.stops.map((s) => s.id); [ids[1], ids[2]] = [ids[2], ids[1]]; props.onReorder(ids, props.stops[2].id); }}>move third up</button>
        <actual.StopList {...props} />
      </>
    );
  }
  return { ...actual, StopList };
});
vi.mock("@/lib/save-blob", () => ({ saveBlob: vi.fn() }));
vi.mock("@/lib/itinerary-download", () => ({
  createItineraryPdf: vi.fn(), loadWeatherLines: vi.fn(), mapTokenFromEnv: vi.fn(() => null),
}));
import { api } from "@/lib/api-client";
import { createItineraryPdf, loadWeatherLines } from "@/lib/itinerary-download";
import { saveBlob } from "@/lib/save-blob";
import type { Stop, TripWithStops } from "@/lib/types";
import { solarDateAt } from "@/lib/best-time";
import { routeSignature } from "@/lib/route-signature";
import { TripEditor } from "./TripEditor";

const trip: TripWithStops = { id: "t1", name: "Sierra loop", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] };
const route = { geometry: [[-119.79, 36.74], [-119.12, 37.96]] as [number, number][], legs: [{ distance: 100_000, duration: 3_600 }], distance: 100_000, duration: 3_600 };
const newStop = (over: Partial<Stop>): Stop => ({
  id: "s1", tripId: "t1", order: 0, name: "Pin 1", lat: 37.5, lng: -119.5, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null, ...over,
});
/** What the server does for a stop update: applies the patch, and for a visited change also the cascade (earlier stops checked, later ones unchecked). */
function serverUpdate(list: Stop[]) {
  const rows = list.map((x) => ({ ...x }));
  return async (id: string, patch: Partial<Stop>) => {
    const at = rows.findIndex((x) => x.id === id);
    Object.assign(rows[at], patch);
    const changed: Stop[] = [];
    if (patch.visited !== undefined) {
      rows.forEach((x, i) => {
        if (i !== at && (patch.visited ? i < at : i > at) && x.visited !== patch.visited) {
          x.visited = patch.visited!;
          changed.push({ ...x });
        }
      });
    }
    return { stop: { ...rows[at] }, ...(changed.length ? { stops: changed } : {}) };
  };
}
const seed = [
  newStop({ id: "a", order: 0, name: "A", lat: 36.74, lng: -119.79 }),
  newStop({ id: "b", order: 1, name: "B", lat: 37.96, lng: -119.12 }),
];
const withStops = (stops: Stop[]) => ({ ...trip, stops });

// The optimize result is shown inline to everyone (not sr-only) and stays the single live region.
function expectOptimizeNoteVisible() {
  const el = screen.getByTestId("optimize-status");
  expect(el.className).not.toContain("sr-only");
  expect(el.getAttribute("role")).toBe("status");
  expect(screen.getAllByRole("status").filter((x) => x.textContent === el.textContent && x.textContent !== "")).toHaveLength(1);
}

// A trip whose stored signature matches its stops, i.e. one that was already optimized.
const optimizedTrip = (stops: Stop[], over: Partial<TripWithStops> = {}): TripWithStops => ({ ...withStops(stops), routeOptimizedFor: routeSignature("2026-07-01", stops), ...over });
const openMyTrip = () => userEvent.click(screen.getByRole("tab", { name: "My trip" }));
const openStops = () => userEvent.click(screen.getByRole("tab", { name: "Stops" }));

const confirmDeleteStop = () =>
  userEvent.click(within(screen.getByRole("alertdialog", { name: "Delete stop?" })).getByRole("button", { name: "Delete" }));

/** Moves the fake clock on without really waiting (the clock also ticks with real time, so waitFor and userEvent keep working). */
const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("TripEditor map usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installMemoryStorage();
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(api.locate).mockResolvedValue({ area: null });
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
  });
  it("shows no banner and keeps the map when usage is normal", () => {
    render(<TripEditor initialTrip={trip} />);
    expect(screen.queryByText(/map usage is high/i)).toBeNull();
    expect(screen.queryByTestId("map-paused")).toBeNull();
  });
  it("shows the banner but keeps the map when usage is high", () => {
    render(<TripEditor initialTrip={trip} mapUsageHigh />);
    expect(screen.getByText(/^Map usage is high this month/)).toBeTruthy();
    expect(screen.queryByTestId("map-paused")).toBeNull();
  });
  it.each([
    ["have already lost the live map", true, "Map usage is high this month. Shared trip links now show a simple preview instead of the map, and your map may pause until usage resets."],
    ["may have lost it, when the page does not say", undefined, "Map usage is high this month. Shared trip links may show a simple preview instead of the map, and your map may pause until usage resets."],
    ["still have it (nothing is said about them)", false, "Map usage is high this month; the map may pause until it resets"],
  ])("tells the owner when shared links %s (T20.03)", (_name, sharedMapOff, text) => {
    render(<TripEditor initialTrip={trip} mapUsageHigh sharedMapOff={sharedMapOff} />);
    expect(screen.getByText(text).getAttribute("role")).toBe("status");
  });
  it("puts the banner under the search field, clear of the map controls on the right", () => {
    render(<TripEditor initialTrip={trip} mapUsageHigh />);
    const banner = screen.getByText(/map usage is high/i);
    // Above the search field it pushed the field down over the "Zoom in" control on narrow screens.
    expect(screen.getByRole("button", { name: "pick place" }).compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner.parentElement!.className).toContain("mr-12");
    expect(banner.parentElement!.className).toContain("lg:mr-0");
    // Below lg the Mapbox logo sits at the top right, just under the search field; Mapbox's terms require it to stay visible (A100).
    expect(banner.parentElement!.className.split(" ")).toContain("max-lg:mt-8");
  });
  it("hides the banner and map notices from sight, not from screen readers, while a card is open in short landscape (F26)", async () => {
    render(<TripEditor initialTrip={trip} mapUsageHigh />);
    const banner = screen.getByText(/map usage is high/i);
    const wrapper = banner.parentElement!;
    const notices = wrapper.nextElementSibling!;
    const classes = (el: Element) => el.className.split(" ");
    // With room to spare they show; a banner too long for the room scrolls.
    expect(classes(wrapper)).toEqual(expect.arrayContaining(["short-landscape:min-h-0", "short-landscape:overflow-y-auto"]));
    for (const el of [wrapper, notices]) expect(classes(el)).not.toContain("short-landscape:sr-only");
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await screen.findByRole("region", { name: "Selected place" });
    for (const el of [wrapper, notices]) expect(classes(el)).toContain("short-landscape:sr-only");
    // The same elements: a live region put back would be read out again.
    expect(screen.getByText(/map usage is high/i)).toBe(banner);
  });
  it("keeps an open place card clear of the Mapbox logo on phones (F22-F)", async () => {
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    const wrapper = (await screen.findByRole("region", { name: "Selected place" })).parentElement!;
    // The logo is about 98px wide at the top right; the old 3rem margin left half of it under the card. Mapbox's terms require it to stay visible.
    expect(wrapper.className.split(" ")).toContain("mr-[5.5rem]");
    expect(wrapper.className.split(" ")).toContain("lg:mr-0");
    // F23: that margin leaves a 208 px card at 320 px wide, so the card wraps: the name gets a line of its own (at least 8rem) instead of 0-21 px
    // beside the buttons. (Real widths: e2e/phone-layout.spec.ts; jsdom has no layout.)
    const section = screen.getByRole("region", { name: "Selected place" });
    expect(section.className.split(" ")).toContain("flex-wrap");
    const name = await within(section).findByText("Tunnel View");
    expect(name.parentElement!.parentElement!.className.split(" ")).toEqual(expect.arrayContaining(["min-w-[8rem]", "flex-1"]));
    expect(within(section).getByRole("button", { name: "Add stop" }).parentElement!.className.split(" ")).toContain("shrink-0");
  });
  it("tells the map it is not allowed when the page says so, without the contradicting banner", () => {
    render(<TripEditor initialTrip={trip} mapUsageHigh mapAllowed={false} />);
    expect(screen.getByTestId("map-paused")).toBeTruthy();
    // The map's own notice already says it is paused; the "may pause" banner would contradict it and double the live region.
    expect(screen.queryByText(/map usage is high/i)).toBeNull();
  });
});

describe("TripEditor", () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.sessionStorage.clear();
    installMemoryStorage();
    vi.clearAllMocks();
    resetPlacePhotoCache();
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(api.locate).mockResolvedValue({ area: null });
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
  });

  describe("trip name locates the map", () => {
    afterEach(() => vi.useRealTimers());

    it("flies to the place a stop-less trip's name points to", async () => {
      vi.mocked(api.locate).mockResolvedValue({ area: { lat: 34.05, lng: -118.25, bbox: [-118.7, 33.7, -118.1, 34.3] } });
      render(<TripEditor initialTrip={{ ...trip, name: "LA", stops: [] }} />);
      await waitFor(() => expect(screen.getByTestId("fly-to").textContent).toBe("34.05,-118.25,area"));
      expect(api.locate).toHaveBeenCalledTimes(1);
      expect(api.locate).toHaveBeenCalledWith("LA");
    });

    it("does nothing when the name is not found or the trip already has stops", async () => {
      const { unmount } = render(<TripEditor initialTrip={{ ...trip, name: "zzqx", stops: [] }} />);
      await waitFor(() => expect(api.locate).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("fly-to")).toBeNull();
      unmount();
      vi.mocked(api.locate).mockClear();
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.useFakeTimers();
      render(<TripEditor initialTrip={withStops(seed)} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(api.locate).not.toHaveBeenCalled();
    });

    describe("a trip named after a place only frames the map, it never adds a stop", () => {
      const arches = { lat: 38.73, lng: -109.59, bbox: [-109.8, 38.5, -109.4, 38.9] as [number, number, number, number] };
      const landmark = { name: "Arches National Park", lat: 38.73, lng: -109.59 };
      const named = { ...trip, name: "Arches National Park", stops: [] };
      beforeEach(() => {
        vi.mocked(api.locate).mockResolvedValue({ area: arches, landmark });
      });

      it("flies to the area for a landmark but adds no stop and shows no alert", async () => {
        render(<TripEditor initialTrip={named} />);
        await settle(1000);
        await waitFor(() => expect(screen.getByTestId("fly-to").textContent).toBe("38.73,-109.59,area"), { timeout: 3000 });
        await settle(1000);
        expect(api.locate).toHaveBeenCalledTimes(1);
        expect(api.addStop).not.toHaveBeenCalled();
        expect(screen.queryByTestId("first-stop")).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
      });

      it("does nothing when the lookup fails, and shows no error", async () => {
        vi.mocked(api.locate).mockRejectedValue(new Error("boom"));
        render(<TripEditor initialTrip={named} />);
        await settle(1000);
        await waitFor(() => expect(api.locate).toHaveBeenCalled(), { timeout: 3000 });
        await settle(50);
        expect(api.addStop).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
      });

      it("only frames the map for a generic name such as a city or state", async () => {
        vi.mocked(api.locate).mockResolvedValue({ area: arches, landmark: null });
        render(<TripEditor initialTrip={{ ...named, name: "Utah" }} />);
        await settle(1000);
        await waitFor(() => expect(api.locate).toHaveBeenCalled(), { timeout: 3000 });
        await waitFor(() => expect(screen.getByTestId("fly-to").textContent).toBe("38.73,-109.59,area"), { timeout: 3000 });
        expect(api.addStop).not.toHaveBeenCalled();
      });

      it("tries the lookup again when the connection comes back after a failure", async () => {
        vi.mocked(api.locate).mockRejectedValueOnce(new Error("offline"));
        render(<TripEditor initialTrip={named} />);
        await settle(1000);
        await waitFor(() => expect(api.locate).toHaveBeenCalledTimes(1), { timeout: 3000 });
        await settle(20);
        act(() => { window.dispatchEvent(new Event("online")); });
        await settle(1000);
        await waitFor(() => expect(api.locate).toHaveBeenCalledTimes(2), { timeout: 3000 });
        await waitFor(() => expect(screen.getByTestId("fly-to").textContent).toBe("38.73,-109.59,area"), { timeout: 3000 });
        expect(api.addStop).not.toHaveBeenCalled();
      });

      it("leaves a trip that already has stops alone", async () => {
        render(<TripEditor initialTrip={{ ...named, stops: seed }} />);
        await settle(900);
        expect(api.addStop).not.toHaveBeenCalled();
      });
    });
  });

  it("asks for stops and skips routing until there are two", async () => {
    render(<TripEditor initialTrip={trip} />);
    await openMyTrip();
    expect(screen.getByTestId("empty-hint").textContent).toBe("Search for a place or click the map to add your first stop.");
    expect(screen.getByTestId("route-status").textContent).toBe("Add your first stop to start planning");
    expect(api.directions).not.toHaveBeenCalled();
  });

  it("hands the Export menu the editor's stops, route and start time for the PDF", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(loadWeatherLines).mockResolvedValue([null, null]);
    const blob = new Blob(["pdf"]);
    vi.mocked(createItineraryPdf).mockResolvedValue(blob);
    const departAt = "2026-07-01T15:00:00.000Z";
    render(<TripEditor initialTrip={optimizedTrip([{ ...seed[0], notes: "Bring water" }, { ...seed[1], lightPref: "sunset" }], { departAt })} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("62 mi · 1 h 0 min"));
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await userEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    await userEvent.click(await screen.findByRole("button", { name: "Download" }));
    expect(saveBlob).toHaveBeenCalledWith(blob, "Sierra-loop-itinerary.pdf");
    const arg = vi.mocked(createItineraryPdf).mock.calls[0]![0];
    expect(arg.input.tripName).toBe("Sierra loop");
    expect(arg.input.dateLine).toBe("Planned for 2026-07-01");
    expect(arg.input.startLine).toMatch(/^Starts /);
    expect(arg.input.routeLine).toBe("62 mi · 1 h 0 min");
    expect(arg.input.note).toBeNull();
    expect(arg.input.stops.map((st) => [st.index, st.name, st.notes, st.bestLight])).toEqual([[1, "A", "Bring water", null], [2, "B", null, "Best at sunset"]]);
    expect(arg.input.stops.every((st) => st.arrival !== "Time not set")).toBe(true);
    expect(arg.geometry).toEqual(route.geometry);
    expect(arg.stops).toEqual([{ lat: 36.74, lng: -119.79 }, { lat: 37.96, lng: -119.12 }]);
  });

  it("loads the route through the stops in order and shows its summary on My trip", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("62 mi · 1 h 0 min"));
    expect(api.directions).toHaveBeenCalledWith([[-119.79, 36.74], [-119.12, 37.96]]);
  });

  it("after ticking stops visited, the route is asked for from the last ticked stop to the end", async () => {
    const list = [
      newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119 }),
      newStop({ id: "b", order: 1, name: "B", lat: 37, lng: -118 }),
      newStop({ id: "c", order: 2, name: "C", lat: 38, lng: -117 }),
      newStop({ id: "d", order: 3, name: "D", lat: 39, lng: -116 }),
    ];
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateStop).mockImplementation(serverUpdate(list));
    const user = userEvent.setup();
    render(<TripEditor initialTrip={optimizedTrip(list)} />);
    await openMyTrip();
    await waitFor(() => expect(api.directions).toHaveBeenCalledWith([[-119, 36], [-118, 37], [-117, 38], [-116, 39]]));
    await user.click(screen.getAllByLabelText(/^Visited/)[1]); // ticking B also ticks A
    await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-118, 37], [-117, 38], [-116, 39]]));
    await user.click(screen.getAllByLabelText(/^Visited/)[1]); // unticking B brings the whole route back
    await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-119, 36], [-118, 37], [-117, 38], [-116, 39]]));
  });

  it("moves route totals and start time to My trip", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    expect(screen.queryByTestId("route-status")).toBeNull();
    expect(screen.queryByLabelText("Start time")).toBeNull();
    expect(screen.queryByRole("button", { name: "Optimize route" })).toBeNull();
    await openMyTrip();
    expect(screen.getByTestId("route-status")).toBeTruthy();
    expect(screen.getByLabelText("Start time")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Optimize route" })).toBeTruthy();
  });

  it("shows totals only after Optimize", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await openMyTrip();
    expect(screen.getByTestId("route-status").textContent).toBe("Optimize the route to see drive times and the route line");
    await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("62 mi · 1 h 0 min"));
  });

  it("draws no route line until Optimize, then draws it", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(api.directions).toHaveBeenCalled());
    expect(screen.queryByTestId("route-line")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
    await waitFor(() => expect(screen.getByTestId("route-line")).toBeTruthy());
  });

  it("puts the saved walk length in the PDF parking line", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(loadWeatherLines).mockResolvedValue([null, null]);
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["pdf"]));
    const a = { lat: seed[0].lat, lng: seed[0].lng, name: "North lot", walkMeters: 1930 };
    render(<TripEditor initialTrip={withStops([{ ...seed[0], access: a, accessResolvedAt: "2026-11-17T10:00:00.000Z" }, seed[1]])} />);
    await waitFor(() => expect(api.directions).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await userEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    await waitFor(() => expect(createItineraryPdf).toHaveBeenCalled());
    const stops = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].input.stops;
    expect(stops[0]!.parkLine).toMatch(new RegExp(`^Park at North lot( ~\\d{1,2}:\\d{2} [AP]M)?, walk 1\\.2 mi \\(~30 min\\) to ${seed[0].name}$`));
  });

  it("still hands the real route to Export before Optimize", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(loadWeatherLines).mockResolvedValue([null, null]);
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["pdf"]));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await waitFor(() => expect(api.directions).toHaveBeenCalled());
    expect(screen.queryByTestId("route-line")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await userEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    await waitFor(() => expect(createItineraryPdf).toHaveBeenCalled());
    expect(vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].geometry).toEqual(route.geometry);
  });

  it("keeps an unsaved Start time edit when switching tabs", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await openMyTrip();
    const input = (await screen.findByLabelText("Start time")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "05:45" } });
    await openStops();
    await openMyTrip();
    expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("05:45");
    expect(api.updateTrip).not.toHaveBeenCalled();
  });

  it("says when the stops changed since Optimize", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={{ ...withStops(seed), routeOptimizedFor: "v1:0000000000000000" }} />);
    await openMyTrip();
    expect(screen.getByTestId("route-status").textContent).toBe("Your stops changed. Optimize again to see the route.");
  });

  it("hides arrival-based lines on My trip until the route is optimized", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const sunset = [{ ...seed[0], lightPref: "sunset" as const }, seed[1]];
    const { unmount } = render(<TripEditor initialTrip={withStops(sunset)} />);
    await openMyTrip();
    expect(screen.queryAllByTestId("best-time")).toHaveLength(0);
    unmount();
    render(<TripEditor initialTrip={optimizedTrip(sunset)} />);
    await openMyTrip();
    expect((await screen.findAllByTestId("best-time")).length).toBeGreaterThan(0);
  });

  it("shows a dismissible route error while the rest of the editor keeps working", async () => {
    vi.mocked(api.directions).mockRejectedValue(new Error("No driving route found between these points"));
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    expect((await screen.findByRole("alert")).textContent).toContain("No driving route found");
    await openMyTrip();
    expect(screen.getByTestId("route-status").textContent).toBe("Route unavailable");
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    expect(await screen.findByRole("region", { name: "Selected place" })).toBeTruthy();
  });

  it("fetches a failed route again when the browser comes back online", async () => {
    vi.mocked(api.directions).mockRejectedValueOnce(new Error("Couldn't load the route"));
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await screen.findByRole("alert");
    expect(api.directions).toHaveBeenCalledTimes(1);
    await settle(100);
    act(() => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(api.directions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByTestId("route-line")).toBeTruthy();
  });

  it("does not refetch a route that loaded fine when the browser comes back online", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await screen.findByTestId("route-line");
    act(() => { window.dispatchEvent(new Event("online")); });
    await act(async () => {});
    expect(api.directions).toHaveBeenCalledTimes(1);
  });

  it("shows no route error banner before Optimize", async () => {
    vi.mocked(api.directions).mockRejectedValue(new Error("No driving route found between these points"));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await waitFor(() => expect(api.directions).toHaveBeenCalled());
    await settle(20);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names a clicked spot, then adds it as a stop and refetches the route", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "c", order: 2, name: "Tunnel View" }) });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    expect(api.reverseGeocode).toHaveBeenCalledWith(37.5, -119.5);
    expect(await screen.findByText("Tunnel View")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Selected Tunnel View. Use Add stop to include it."));
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(api.addStop).toHaveBeenCalledWith("t1", { name: "Tunnel View", lat: 37.5, lng: -119.5, source: "manual" });
    await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Added Tunnel View. 3 stops in your trip."));
    expect(screen.getByTestId("announcer").getAttribute("role")).toBe("status");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Selected place" })).toBeNull());
    await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-119.79, 36.74], [-119.12, 37.96], [-119.5, 37.5]]));
  });

  it("shows the server's error when adding a stop is rejected", async () => {
    vi.mocked(api.addStop).mockRejectedValue(new Error("A trip can have at most 25 stops"));
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await screen.findByText("Tunnel View");
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at most 25 stops");
  });

  it("never sticks on Loading after the route error is dismissed", async () => {
    vi.mocked(api.directions).mockRejectedValue(new Error("No driving route found"));
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    const alert = await screen.findByRole("alert");
    await userEvent.click(within(alert).getByRole("button"));
    expect(screen.queryByRole("alert")).toBeNull();
    await openMyTrip();
    expect(screen.getByTestId("route-status").textContent).toBe("Route unavailable");
  });

  it("drops the old route and totals at once after the stops change", async () => {
    vi.mocked(api.directions).mockResolvedValueOnce({ route });
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...seed[0], lat: 38, lng: -118 } });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-line")).toBeTruthy());
    vi.mocked(api.directions).mockImplementation(() => new Promise(() => {}));
    await userEvent.click(screen.getByRole("button", { name: "drag first marker" }));
    // Moving a marker changes the stops, so the trip is no longer optimized and the totals go at once.
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("Your stops changed. Optimize again to see the route."));
    expect(screen.queryByTestId("route-line")).toBeNull();
  });

  it("keeps a newer place card when an earlier add finishes", async () => {
    let resolveAdd!: (v: { stop: Stop }) => void;
    vi.mocked(api.addStop).mockImplementation(() => new Promise((r) => { resolveAdd = r; }));
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await screen.findByText("Tunnel View");
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    await userEvent.click(screen.getByRole("button", { name: "pick place" }));
    await act(async () => { resolveAdd({ stop: newStop({ name: "Tunnel View" }) }); });
    expect(screen.getByText("Fresno, California")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Selected place" })).toBeTruthy();
  });

  it("falls back to the coordinates when the place lookup fails", async () => {
    vi.mocked(api.reverseGeocode).mockRejectedValue(new Error("Place lookup failed"));
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    expect(await screen.findByText("37.5000, -119.5000")).toBeTruthy();
  });

  it("opens a search result as a pending place without a reverse lookup", async () => {
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ name: "Fresno, California", lat: 36.74, lng: -119.79 }) });
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "pick place" }));
    expect(screen.getByText("Fresno, California")).toBeTruthy();
    expect(screen.getByTestId("pending-pin").textContent).toBe("36.74,-119.79");
    expect(api.reverseGeocode).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(api.addStop).toHaveBeenCalledWith("t1", { name: "Fresno, California", lat: 36.74, lng: -119.79, source: "manual" });
    expect((await screen.findAllByTestId("stop-row"))).toHaveLength(1);
  });

  it("searches around the first stop automatically, without a button or a route", async () => {
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    render(<TripEditor initialTrip={withStops([seed[0]])} />);
    await waitFor(() => expect(api.suggestions).toHaveBeenCalledWith({ around: [-119.79, 36.74] }, { enrich: false }));
    expect(api.suggestions).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    expect(await screen.findByRole("button", { name: /^Accept/ })).toBeTruthy();
    expect(api.directions).not.toHaveBeenCalled();
  });

  it("shows the first 5 suggestions at once and reveals the rest 5 at a time as popularity arrives", async () => {
    const found = Array.from({ length: 12 }, (_, i) => ({ osmId: `node/${i + 1}`, name: `Spot ${i + 1}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: found });
    const releases: Array<() => void> = [];
    vi.mocked(api.suggestionPopularity).mockImplementation(
      (places) => new Promise((resolve) => releases.push(() => resolve({ counts: places.map(() => 1) }))),
    );
    render(<TripEditor initialTrip={withStops([seed[0]])} />);
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Accept/ })).toHaveLength(5));
    await waitFor(() => expect(releases).toHaveLength(3)); // all three batches are asked for at once (window of 4)
    await act(async () => releases[1]()); // the later one answering first reveals nothing yet
    expect(screen.getAllByRole("button", { name: /^Accept/ })).toHaveLength(5);
    await act(async () => releases[0]());
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Accept/ })).toHaveLength(12));
  });

  it("retries the around search by hand after an error", async () => {
    vi.mocked(api.suggestions).mockRejectedValueOnce(new Error("boom"));
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    render(<TripEditor initialTrip={withStops([seed[0]])} />);
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Accept/ })).toBeTruthy();
    expect(api.suggestions).toHaveBeenLastCalledWith({ around: [-119.79, 36.74] }, { enrich: false });
  });

  describe("suggestions survive a reload", () => {
    const stored = (key: string, ids: number[], savedAt = Date.now()) =>
      window.sessionStorage.setItem("rtpp.suggestions.v1.t1", JSON.stringify({ v: 1, savedAt, key, items: ids.map((i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint", popularity: 5 })) }));
    const twoKey = JSON.stringify(seed.map((x) => [x.lng, x.lat]));

    it("saves a finished list for the trip, and a Dismiss updates what is saved", async () => {
      const six = Array.from({ length: 6 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: six });
      vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: six.map(() => 7) });
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await openMyTrip();
      await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      await screen.findAllByTestId("suggestion-card");
      const read = () => JSON.parse(window.sessionStorage.getItem("rtpp.suggestions.v1.t1") ?? "null") as { key: string; items: { osmId: string }[] } | null;
      await waitFor(() => expect(read()?.items).toHaveLength(6));
      expect(read()?.key).toBe(twoKey);
      await userEvent.click(screen.getAllByRole("button", { name: /^Dismiss/ })[0]);
      await waitFor(() => expect(read()?.items).toHaveLength(5));
    });

    it("a failed Find keeps the list and its saved copy, shows the error with Retry, and Retry brings fresh results", async () => {
      const three = Array.from({ length: 3 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: three });
      vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: three.map(() => 7) });
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await openMyTrip();
      await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      expect(await screen.findAllByTestId("suggestion-card")).toHaveLength(3);
      const read = () => JSON.parse(window.sessionStorage.getItem("rtpp.suggestions.v1.t1") ?? "null") as { items: unknown[] } | null;
      await waitFor(() => expect(read()?.items).toHaveLength(3));
      vi.mocked(api.suggestions).mockRejectedValueOnce(new Error("offline"));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.getAllByTestId("suggestion-card")).toHaveLength(3);
      expect(read()?.items).toHaveLength(3);
      vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: three.slice(0, 2) });
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.getAllByTestId("suggestion-card")).toHaveLength(2));
    });

    it("a failed Find does not keep a half-ranked list, so dismissing the error cannot save it", async () => {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: twelve });
      vi.mocked(api.suggestionPopularity).mockImplementation(() => new Promise(() => {})); // ranking never finishes
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await openMyTrip();
      await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      expect(await screen.findAllByTestId("suggestion-card")).toHaveLength(5);
      vi.mocked(api.suggestions).mockRejectedValueOnce(new Error("offline"));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      const alert = await screen.findByRole("alert");
      expect(screen.queryAllByTestId("suggestion-card")).toHaveLength(0);
      await userEvent.click(within(alert).getByRole("button"));
      expect(screen.queryAllByTestId("suggestion-card")).toHaveLength(0);
      expect(window.sessionStorage.getItem("rtpp.suggestions.v1.t1")).toBeNull();
    });

    it("a Dismiss while a failed Find still shows the kept list is saved", async () => {
      const three = Array.from({ length: 3 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: three });
      vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: three.map(() => 7) });
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await openMyTrip();
      await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      expect(await screen.findAllByTestId("suggestion-card")).toHaveLength(3);
      const read = () => JSON.parse(window.sessionStorage.getItem("rtpp.suggestions.v1.t1") ?? "null") as { items: unknown[] } | null;
      await waitFor(() => expect(read()?.items).toHaveLength(3));
      vi.mocked(api.suggestions).mockRejectedValueOnce(new Error("offline"));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      await screen.findByRole("button", { name: "Retry" });
      await userEvent.click(screen.getByRole("button", { name: "Dismiss Spot 0" }));
      expect(screen.getAllByTestId("suggestion-card")).toHaveLength(2);
      await waitFor(() => expect(read()?.items).toHaveLength(2));
    });

    it("saves a list only once popularity ranking has finished", async () => {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: twelve });
      const releases: Array<() => void> = [];
      vi.mocked(api.suggestionPopularity).mockImplementation(
        (places) => new Promise((resolve) => releases.push(() => resolve({ counts: places.map(() => 1) }))),
      );
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await openMyTrip();
      await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      await waitFor(() => expect(releases).toHaveLength(3));
      await act(async () => releases[0]()); // 5 of 12 ranked: partial
      await waitFor(() => expect(screen.getAllByTestId("suggestion-card")).toHaveLength(10));
      expect(window.sessionStorage.getItem("rtpp.suggestions.v1.t1")).toBeNull();
      await act(async () => { releases[1](); releases[2](); });
      await waitFor(() => expect(JSON.parse(window.sessionStorage.getItem("rtpp.suggestions.v1.t1") ?? "null")?.items).toHaveLength(12));
    });

    it("shows a saved list after a reload without any network call, and Dismiss still filters it", async () => {
      stored(twoKey, [1, 2, 3]);
      vi.mocked(api.directions).mockResolvedValue({ route });
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      expect(await screen.findAllByTestId("suggestion-card")).toHaveLength(3);
      await settle(900); // past the quiet-search delay
      expect(api.suggestions).not.toHaveBeenCalled();
      expect(api.suggestionPopularity).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Dismiss Spot 1" }));
      expect(screen.getAllByTestId("suggestion-card")).toHaveLength(2);
      expect(JSON.parse(window.sessionStorage.getItem("rtpp.suggestions.v1.t1")!).items).toHaveLength(2);
    });

    it("a saved list covering the lone stop is kept, with no new search", async () => {
      stored(JSON.stringify([[seed[0].lng, seed[0].lat]]), [1, 2]);
      render(<TripEditor initialTrip={withStops([seed[0]])} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      expect(await screen.findAllByTestId("suggestion-card")).toHaveLength(2);
      await settle(300);
      expect(api.suggestions).not.toHaveBeenCalled();
    });

    it("ignores an expired, malformed or other trip's saved list", async () => {
      stored(twoKey, [1, 2, 3], Date.now() - 13 * 3600_000);
      window.sessionStorage.setItem("rtpp.suggestions.v1.other", "{}");
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      expect(screen.queryAllByTestId("suggestion-card")).toHaveLength(0);
    });
  });

  it("quietly fetches the place list once the route is steady and answers 'Find' from it without asking again", async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: six });
    vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: six.map(() => 7) });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await settle(1000);
    await waitFor(() => expect(api.suggestions).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(api.suggestionPopularity).not.toHaveBeenCalled(); // popularity waits for the click
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    expect(screen.queryAllByTestId("suggestion-card")).toHaveLength(0); // nothing is shown until asked
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    expect((await screen.findAllByTestId("suggestion-card")).length).toBeGreaterThan(0);
    expect(api.suggestions).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.suggestionPopularity).toHaveBeenCalled());
  });

  it("a quick 'Find' searches once and the pending quiet search does not repeat it", async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: six });
    vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: six.map(() => 7) });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    expect((await screen.findAllByTestId("suggestion-card")).length).toBeGreaterThan(0);
    await settle(900); // past the quiet-search delay
    expect(api.suggestions).toHaveBeenCalledTimes(1);
  });

  it("searches again when the quiet search was only a stand-in (degraded), even with enough places", async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ osmId: `node/${i}`, name: `Spot ${i}`, lat: 37.7 + i / 100, lng: -119.7, kind: "viewpoint" as const }));
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: six, degraded: true }).mockResolvedValue({ suggestions: six, degraded: false });
    vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: six.map(() => 7) });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await settle(1000);
    await waitFor(() => expect(api.suggestions).toHaveBeenCalledTimes(1), { timeout: 4000 });
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    expect((await screen.findAllByTestId("suggestion-card")).length).toBeGreaterThan(0);
    expect(api.suggestions).toHaveBeenCalledTimes(2);
  });

  it("searches again when the quiet search found only a thin list", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    vi.mocked(api.suggestionPopularity).mockResolvedValue({ counts: [7] });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await settle(1000);
    await waitFor(() => expect(api.suggestions).toHaveBeenCalledTimes(1), { timeout: 4000 });
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    expect(await screen.findByTestId("suggestion-card")).toBeTruthy();
    expect(api.suggestions).toHaveBeenCalledTimes(2);
  });

  it("finds suggestions and accepts one from the Suggestions tab", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "c", order: 2, name: "Tunnel View", source: "suggested", lat: 37.7, lng: -119.7 }) });
    vi.mocked(api.placePhoto).mockResolvedValue({ photo: { url: "https://upload.wikimedia.org/tv.jpg", title: "Tunnel View", pageUrl: "https://en.wikipedia.org/wiki/Tunnel_View", credit: "Wikipedia" } });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await userEvent.click(await screen.findByRole("button", { name: /^Accept/ }));
    expect(api.addStop).toHaveBeenCalledWith("t1", { name: "Tunnel View", lat: 37.7, lng: -119.7, source: "suggested", lightPref: "golden" });
    await userEvent.click(screen.getByRole("tab", { name: "Stops" }));
    expect(screen.getAllByTestId("stop-row")[2].textContent).toContain("Tunnel View");
  });

  it("keeps the generated suggestions on the page when the stops change, and does not search again", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.reorderStops).mockResolvedValue({ stops: [...seed].reverse().map((st, order) => ({ ...st, order })) });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await screen.findByTestId("suggestion-card");
    const searches = vi.mocked(api.suggestions).mock.calls.length;
    await userEvent.click(screen.getByRole("tab", { name: "Stops" }));
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    await waitFor(() => expect(api.reorderStops).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    expect(await screen.findByTestId("suggestion-card")).toBeTruthy();
    expect(api.suggestions).toHaveBeenCalledTimes(searches);
  });

  it("keeps the generated suggestions through everything the owner does on My trip (priority, visited, start time, Optimize, Undo)", async () => {
    const list = [
      newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119, lightPref: "golden" }),
      newStop({ id: "b", order: 1, name: "B", lat: 38, lng: -119, lightPref: "golden" }),
      newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119, lightPref: "golden" }),
    ];
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateStop).mockImplementation(serverUpdate(list));
    vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...list.find((x) => x.id === id)!, order })) }));
    vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [] });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [
      { osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" },
      { osmId: "node/2", name: "Glacier Point", lat: 37.8, lng: -119.6, kind: "viewpoint" },
    ] });
    const user = userEvent.setup();
    render(<TripEditor initialTrip={withStops(list)} />);
    await openMyTrip();
    await waitFor(() => expect(api.directions).toHaveBeenCalled());
    await user.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await user.click(screen.getByRole("button", { name: "Find photo spots" }));
    await waitFor(() => expect(screen.getAllByTestId("suggestion-card")).toHaveLength(2));
    const stillThere = async (what: string) => {
      await user.click(screen.getByRole("tab", { name: /^Suggestions/ }));
      expect(screen.getAllByTestId("suggestion-card"), what).toHaveLength(2);
    };

    await openMyTrip();
    await user.click(within(screen.getAllByTestId("trip-row")[2]).getByRole("radio", { name: "Must-have" }));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledWith("c", { priority: "must" }));
    await stillThere("after a priority change");

    await openMyTrip();
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "07:00" } });
    fireEvent.blur(screen.getByLabelText("Start time"));
    await waitFor(() => expect(api.updateTrip).toHaveBeenCalled());
    await stillThere("after a start time edit");

    await openMyTrip();
    await user.click(screen.getAllByLabelText(/^Visited/)[0]);
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledWith("a", { visited: true }));
    await stillThere("after ticking a stop visited");

    await openMyTrip();
    await user.click(screen.getByRole("button", { name: "Optimize route" }));
    await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalled());
    await waitFor(() => expect(vi.mocked(api.updateTrip).mock.calls.length).toBeGreaterThan(1));
    await stillThere("after Optimize");

    await openMyTrip();
    const undo = screen.queryByRole("button", { name: "Undo" });
    if (undo) await user.click(undo);
    await stillThere("after Undo");
    expect(api.suggestions).toHaveBeenCalledTimes(1);
  });

  it("opens a suggestion marker as a pending place and adds it as a suggested stop", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "c", order: 2, name: "Tunnel View", source: "suggested", lat: 37.7, lng: -119.7 }) });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await screen.findByTestId("suggestion-card");
    await userEvent.click(screen.getByRole("button", { name: "click first suggestion" }));
    expect((await screen.findByAltText("Photo of Tunnel View")).getAttribute("src")).toBe("https://upload.wikimedia.org/tv.jpg");
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(api.addStop).toHaveBeenCalledWith("t1", { name: "Tunnel View", lat: 37.7, lng: -119.7, source: "suggested", lightPref: "golden" });
    await waitFor(() => expect(screen.queryAllByTestId("suggestion-card")).toHaveLength(0));
  });

  it("opens a stop card from its marker, toggles visited, and opens the details drawer", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...seed[0], visited: true } });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    const card = await screen.findByRole("region", { name: "Selected stop" });
    await userEvent.click(within(card).getByLabelText("Visited"));
    expect(api.updateStop).toHaveBeenCalledWith("a", { visited: true });
    await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
    expect(await screen.findByRole("dialog", { name: "Edit A" })).toBeTruthy();
  });

  describe("alternatives", () => {
    const sug = (n: number, over: Partial<import("@/lib/types").Suggestion> = {}) => ({ osmId: `node/${n}`, name: `Spot ${n}`, lat: 36.8 + n * 0.01, lng: -119.7, kind: "viewpoint" as const, ...over });
    async function openFirstDrawer() {
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      const card = await screen.findByRole("region", { name: "Selected stop" });
      await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
      return screen.findByRole("dialog", { name: "Edit A" });
    }

    it("lists up to 8 nearby alternatives (10 km), leaving out spots on top of a stop", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      const many = Array.from({ length: 12 }, (_, i) => sug(i + 1));
      // The first result sits on stop B and the second on stop A itself.
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(90, { lat: 37.96, lng: -119.12 }), sug(91, { lat: 36.74, lng: -119.79 }), ...many] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      await waitFor(() => expect(within(dialog).getAllByTestId("alternative-card")).toHaveLength(8));
      expect(api.suggestions).toHaveBeenLastCalledWith({ around: [-119.79, 36.74], radiusKm: 10 });
      expect(within(dialog).getAllByTestId("alternative-name")[0].textContent).toBe("Spot 1");
      expect(within(dialog).queryByText("Spot 90")).toBeNull();
      expect(within(dialog).queryByText("Spot 91")).toBeNull();
    });

    it("swaps a stop in place (no photo, not visited), then undoes it", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point", lat: 37.73, lng: -119.57 })] });
      const withPhoto = [newStop({ ...seed[0], photoUrl: "/api/uploads/x.png", visited: true, notes: "ND filter" }), seed[1]];
      render(<TripEditor initialTrip={withStops(withPhoto)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...withPhoto[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", visited: false, photoUrl: null } });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      expect(api.updateStop).toHaveBeenLastCalledWith("a", { name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", visited: false, photoUrl: null });
      await openMyTrip(); // the swap note lives on My trip
      const note = await screen.findByTestId("swap-note");
      expect(note.textContent).toContain("Swapped A for Glacier Point");
      expect(note.textContent).toContain("reference photo removed");
      expect(screen.queryByRole("dialog")).toBeNull();
      // Same slot, new place, and the route is asked for again with the new waypoint.
      expect(screen.getAllByTestId("trip-row")[0].textContent).toContain("Glacier Point");
      await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-119.57, 37.73], [-119.12, 37.96]]));

      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...withPhoto[0], photoUrl: null } });
      await userEvent.click(within(note).getByRole("button", { name: "Undo swap" }));
      expect(api.updateStop).toHaveBeenLastCalledWith("a", { name: "A", lat: 36.74, lng: -119.79, source: "manual", visited: true });
      await waitFor(() => expect(screen.getAllByTestId("trip-row")[0].textContent).toContain("A"));
      expect(screen.queryByTestId("swap-note")).toBeNull();
    });

    it("shows the swap note and Undo swap on the Stops tab too", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point", lat: 37.73, lng: -119.57 })] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...seed[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", visited: false, photoUrl: null } });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      // No tab switch: Stops is still the open tab.
      const note = await screen.findByTestId("swap-note");
      expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("Glacier Point");
      expect(note.textContent).toContain("Swapped A for Glacier Point");
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: seed[0] });
      await userEvent.click(within(note).getByRole("button", { name: "Undo swap" }));
      await waitFor(() => expect(screen.queryByTestId("swap-note")).toBeNull());
      expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("A");
    });

    it("offers Undo only while the swapped stop is untouched: a later rename or tick removes it", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point", lat: 37.73, lng: -119.57 })] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      const swappedStop = { ...seed[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested" as const, visited: false };
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: swappedStop });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      await openMyTrip();
      expect(await screen.findByTestId("swap-note")).toBeTruthy();
      // Tick Visited and rename (as the drawer would): the stop is no longer what the swap wrote.
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...swappedStop, visited: true } });
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      const card = await screen.findByRole("region", { name: "Selected stop" });
      await userEvent.click(within(card).getByLabelText("Visited"));
      await waitFor(() => expect(screen.queryByTestId("swap-note")).toBeNull());
    });

    it("retires Undo once a photo was added to the swapped stop", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point", lat: 37.73, lng: -119.57 })] });
      vi.mocked(api.uploadPhoto).mockResolvedValue({ stop: { ...seed[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", photoUrl: "/api/uploads/new.png" } });
      render(<TripEditor initialTrip={withStops(seed)} />);
      let dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...seed[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", visited: false } });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      await openMyTrip();
      expect(await screen.findByTestId("swap-note")).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      await userEvent.click(within(await screen.findByRole("region", { name: "Selected stop" })).getByRole("button", { name: "Open details" }));
      dialog = await screen.findByRole("dialog", { name: "Edit Glacier Point" });
      await userEvent.upload(within(dialog).getByLabelText("Upload photo"), new File(["x"], "p.png", { type: "image/png" }));
      await waitFor(() => expect(screen.queryByTestId("swap-note")).toBeNull());
    });

    it("closes the stop's open drawer when the swap is undone", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point", lat: 37.73, lng: -119.57 })] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      let dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      const swappedStop = { ...seed[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested" as const, visited: false };
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: swappedStop });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      await openMyTrip(); // the swap note lives on My trip
      const note = await screen.findByTestId("swap-note");
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      await userEvent.click(within(await screen.findByRole("region", { name: "Selected stop" })).getByRole("button", { name: "Open details" }));
      dialog = await screen.findByRole("dialog", { name: "Edit Glacier Point" });
      await userEvent.type(within(dialog).getByLabelText("Notes"), "unsaved");
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: seed[0] });
      await userEvent.click(within(note).getByRole("button", { name: "Undo swap" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("blocks Swap in while the drawer has unsaved edits", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point" })] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      const swapBtn = await within(dialog).findByRole("button", { name: "Swap in Glacier Point" });
      expect(swapBtn.getAttribute("aria-disabled")).toBeNull();
      await userEvent.type(within(dialog).getByLabelText("Notes"), "ND filter");
      expect(swapBtn.getAttribute("aria-disabled")).toBe("true");
      expect(within(dialog).getByText(/Save or close your edits/)).toBeTruthy();
    });

    it("ignores a slow alternatives answer for a stop that is no longer open", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.reorderStops).mockResolvedValue({ stops: [{ ...seed[1], order: 0 }, { ...seed[0], order: 1 }] });
      let resolveA!: (v: { suggestions: ReturnType<typeof sug>[] }) => void;
      vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise((r) => { resolveA = r; }));
      render(<TripEditor initialTrip={withStops(seed)} />);
      let dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await userEvent.click(screen.getByRole("button", { name: "reorder" })); // B is now first
      await waitFor(() => expect(screen.getByTestId("first-stop").textContent).toBe("37.96,-119.12"));
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      const card = await screen.findByRole("region", { name: "Selected stop" });
      await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
      dialog = await screen.findByRole("dialog", { name: "Edit B" });
      vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: [sug(2, { name: "Near B" })] });
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      await within(dialog).findByText("Near B");
      await act(async () => resolveA({ suggestions: [sug(1, { name: "Near A" })] }));
      expect(within(dialog).queryByText("Near A")).toBeNull();
      expect(within(dialog).getByText("Near B")).toBeTruthy();
    });

    it("keeps the stop and shows the error when the swap fails", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1, { name: "Glacier Point" })] });
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      vi.mocked(api.updateStop).mockRejectedValueOnce(new Error("nope"));
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      expect(await screen.findByText("nope")).toBeTruthy();
      expect(screen.queryByTestId("swap-note")).toBeNull();
      expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("A");
    });
  });

  it("saves a dragged marker's coordinates and reverts with an error if it fails", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...seed[0], lat: 38, lng: -118 } });
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "drag first marker" }));
    expect(api.updateStop).toHaveBeenCalledWith("a", { lat: 38, lng: -118 });
    await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-118, 38], [-119.12, 37.96]]));

    expect(screen.getByTestId("first-stop").textContent).toBe("38,-118");
    vi.mocked(api.updateStop).mockRejectedValueOnce(new Error("Couldn't update the stop"));
    await userEvent.click(screen.getByRole("button", { name: "drag first marker elsewhere" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't update the stop");
    expect(screen.getByTestId("first-stop").textContent).toBe("38,-118");
    await waitFor(() => expect(api.directions).toHaveBeenLastCalledWith([[-118, 38], [-119.12, 37.96]]));
  });

  it("toggles visited through the API from the list", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const existing = newStop({});
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...existing, visited: true } });
    render(<TripEditor initialTrip={withStops([existing])} />);
    await openMyTrip(); // Visited is no longer on the Stops rows
    await userEvent.click(screen.getByLabelText(/^Visited/));
    expect(api.updateStop).toHaveBeenCalledWith("s1", { visited: true });
    await waitFor(() => expect((screen.getByLabelText(/^Visited/) as HTMLInputElement).checked).toBe(true));
  });

  it("checking a stop checks every earlier one, and unchecking it unchecks every later one", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const four = ["a", "b", "c", "d"].map((id, order) => newStop({ id, order, name: id.toUpperCase(), lat: 36 + order, lng: -119 }));
    vi.mocked(api.updateStop).mockImplementation(serverUpdate(four));
    render(<TripEditor initialTrip={withStops(four)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: C"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1)); // one request: the server applies the cascade
    await waitFor(() => expect((screen.getByLabelText("Visited: A") as HTMLInputElement).checked).toBe(true));
    expect((screen.getByLabelText("Visited: B") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Visited: C") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Visited: D") as HTMLInputElement).checked).toBe(false);
    await userEvent.click(screen.getByLabelText("Visited: B"));
    await waitFor(() => expect((screen.getByLabelText("Visited: C") as HTMLInputElement).checked).toBe(false));
    expect((screen.getByLabelText("Visited: B") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("Visited: A") as HTMLInputElement).checked).toBe(true);
  });

  describe("stop drawer saves", () => {
    const four = ["a", "b", "c", "d"].map((id, order) => newStop({ id, order, name: id.toUpperCase(), lat: 36 + order, lng: -119, visited: true }));
    async function openFirstDrawer() {
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      const card = await screen.findByRole("region", { name: "Selected stop" });
      await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
      return screen.findByRole("dialog", { name: "Edit A" });
    }

    it("Visited unticked in the drawer unchecks the later stops, like the list", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.updateStop).mockImplementation(serverUpdate(four));
      render(<TripEditor initialTrip={withStops(four)} />);
      const dialog = await openFirstDrawer();
      await userEvent.click(within(dialog).getByLabelText("Visited"));
      await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(api.updateStop).toHaveBeenCalledWith("a", { visited: false }));
      expect(api.updateStop).toHaveBeenCalledTimes(1);
      await openMyTrip();
      await waitFor(() => expect((screen.getByLabelText("Visited: D") as HTMLInputElement).checked).toBe(false));
      expect((screen.getByLabelText("Visited: B") as HTMLInputElement).checked).toBe(false);
    });

    it("saving a stop deleted in another tab drops it and says so, instead of a stale drawer", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.updateStop).mockRejectedValue(Object.assign(new Error("Stop not found"), { status: 404 }));
      vi.mocked(api.getTrip).mockResolvedValueOnce({ trip: withStops(four.filter((s) => s.id !== "a")) }); // the trip is still ours, and no longer lists the stop
      render(<TripEditor initialTrip={withStops(four)} />);
      const dialog = await openFirstDrawer();
      await userEvent.type(within(dialog).getByLabelText("Notes"), "x");
      await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit A" })).toBeNull());
      expect((await screen.findByRole("alert")).textContent).toContain("deleted elsewhere");
      expect(screen.queryByTestId("first-stop")!.textContent).toBe("37,-119");
    });
  });

  it("reverts an optimistic reorder when the API rejects", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const stop1 = newStop({ id: "s1", order: 0, name: "Pin 1" });
    const stop2 = newStop({ id: "s2", order: 1, name: "Pin 2", lat: 37.6, lng: -119.6 });
    let rejectReorder!: (e: Error) => void;
    vi.mocked(api.reorderStops).mockImplementation(() => new Promise((_resolve, reject) => { rejectReorder = reject; }));
    render(<TripEditor initialTrip={withStops([stop1, stop2])} />);
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    await waitFor(() => expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("1. Pin 2"));
    expect(api.reorderStops).toHaveBeenCalledWith("t1", ["s2", "s1"]);
    await act(async () => { rejectReorder(new Error("Couldn't save the new order")); });
    await waitFor(() => expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("1. Pin 1"));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't save the new order");
  });

  it("preserves a concurrent stop update when an in-flight reorder is later reverted", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const stop1 = newStop({ id: "s1", order: 0, name: "Pin 1" });
    const stop2 = newStop({ id: "s2", order: 1, name: "Pin 2", lat: 37.6, lng: -119.6 });
    let rejectReorder!: (e: Error) => void;
    vi.mocked(api.reorderStops).mockImplementation(() => new Promise((_resolve, reject) => { rejectReorder = reject; }));
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...stop1, visited: true } });
    render(<TripEditor initialTrip={withStops([stop1, stop2])} />);
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    await waitFor(() => expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("1. Pin 2"));
    await openMyTrip();
    const pin1Row = screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("Pin 1"))!;
    await userEvent.click(within(pin1Row).getByLabelText(/^Visited/));
    await waitFor(() => {
      const row = screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("Pin 1"))!;
      expect((within(row).getByLabelText(/^Visited/) as HTMLInputElement).checked).toBe(true);
    });
    await act(async () => { rejectReorder(new Error("Couldn't save the new order")); });
    await waitFor(() => expect(screen.getAllByTestId("trip-row")[0].textContent).toContain("Pin 1"));
    const after = screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("Pin 1"))!;
    expect((within(after).getByLabelText(/^Visited/) as HTMLInputElement).checked).toBe(true);
  });

  it("keeps the latest order when a slower stop patch returns a stale copy", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    const stop1 = newStop({ id: "s1", order: 0, name: "Pin 1" });
    const stop2 = newStop({ id: "s2", order: 1, name: "Pin 2", lat: 37.6, lng: -119.6 });
    let resolvePatch!: (v: { stop: Stop }) => void;
    vi.mocked(api.updateStop).mockImplementation(() => new Promise((r) => { resolvePatch = r; }));
    render(<TripEditor initialTrip={withStops([stop1, stop2])} />);
    const pin1Row = () => screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("Pin 1"))!;
    await openMyTrip();
    await userEvent.click(within(pin1Row()).getByLabelText(/^Visited/));
    await openStops();
    vi.mocked(api.reorderStops).mockResolvedValueOnce({ stops: [{ ...stop2, order: 0 }, { ...stop1, order: 1 }] });
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    await waitFor(() => expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("1. Pin 2"));
    await act(async () => { resolvePatch({ stop: { ...stop1, order: 0, visited: true } }); });
    // A second reorder that fails must revert to the order the server confirmed, not the stale one.
    vi.mocked(api.reorderStops).mockRejectedValueOnce(new Error("Couldn't save the new order"));
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    await screen.findByRole("alert");
    expect(screen.getAllByTestId("stop-row")[0].textContent).toContain("1. Pin 2");
    await openMyTrip();
    expect((within(pin1Row()).getByLabelText(/^Visited/) as HTMLInputElement).checked).toBe(true);
  });

  it("downsamples a long route before asking for suggestions", async () => {
    const geometry = Array.from({ length: 3000 }, (_, i) => [-119.79 + i * 0.0002, 36.74 + i * 0.0004] as [number, number]);
    vi.mocked(api.directions).mockResolvedValue({ route: { ...route, geometry } });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await waitFor(() => expect(api.suggestions).toHaveBeenCalled());
    const sent = vi.mocked(api.suggestions).mock.calls[0]![0] as [number, number][];
    expect(sent.length).toBeLessThanOrEqual(1500);
    expect(sent[0]).toEqual(geometry[0]);
    expect(sent[sent.length - 1]).toEqual(geometry[2999]);
  });

  it("keeps suggestions when a stop moves, and lets a search the owner asked for land even if the stops change meanwhile", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    let resolveLate!: (v: { suggestions: import("@/lib/types").Suggestion[] }) => void;
    vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: [{ osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...seed[0], lat: 38, lng: -118 } });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await screen.findByTestId("suggestion-card");
    await userEvent.click(screen.getByRole("button", { name: "drag first marker" }));
    await waitFor(() => expect(screen.getByTestId("first-stop").textContent).toBe("38,-118"));
    expect(screen.getAllByTestId("suggestion-card")).toHaveLength(1);

    vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise((r) => { resolveLate = r; }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Find photo spots" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...seed[0], lat: 39, lng: -117 } });
    await userEvent.click(screen.getByRole("button", { name: "drag first marker elsewhere" }));
    await act(async () => { resolveLate({ suggestions: [{ osmId: "node/2", name: "Late", lat: 37.8, lng: -119.6, kind: "viewpoint" }] }); });
    expect(await screen.findByText("Late")).toBeTruthy();
  });

  it("keeps the around-the-stop list when a route search the owner started answers late, after the stops dropped to one", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.deleteStop).mockResolvedValue(undefined as never);
    let resolveRoute!: (v: { suggestions: import("@/lib/types").Suggestion[] }) => void;
    vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise((r) => { resolveRoute = r; }));
    vi.mocked(api.suggestions).mockResolvedValueOnce({ suggestions: [{ osmId: "node/5", name: "Around A", lat: 37.7, lng: -119.7, kind: "viewpoint" }] });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await openStops();
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await userEvent.click(await screen.findByRole("tab", { name: /^Suggestions/ }));
    expect(await screen.findByText("Around A")).toBeTruthy();
    await act(async () => { resolveRoute({ suggestions: [{ osmId: "node/6", name: "Corridor spot", lat: 37.8, lng: -119.6, kind: "viewpoint" }] }); });
    expect(screen.getByText("Around A")).toBeTruthy();
    expect(screen.queryByText("Corridor spot")).toBeNull();
  });

  it("does not stay on Searching when the stops drop to one and then to none while a route search is in flight", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.deleteStop).mockResolvedValue(undefined as never);
    let resolveRoute!: (v: { suggestions: import("@/lib/types").Suggestion[] }) => void;
    vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise((r) => { resolveRoute = r; }));
    vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise(() => {})); // the lone-stop search never answers
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await openStops();
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await waitFor(() => expect(screen.getAllByTestId("stop-row")).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Delete A" }));
    await confirmDeleteStop();
    await waitFor(() => expect(screen.queryAllByTestId("stop-row")).toHaveLength(0));
    await act(async () => { resolveRoute({ suggestions: [] }); });
    await userEvent.click(screen.getByRole("tab", { name: /^Suggestions/ }));
    await waitFor(() => expect(screen.queryByText("Searching…")).toBeNull());
  });

  it("does not stay on Searching when the stops change and revert while a search is in flight", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    let resolveSearch!: (v: { suggestions: import("@/lib/types").Suggestion[] }) => void;
    let rejectMove!: (e: Error) => void;
    vi.mocked(api.suggestions).mockImplementationOnce(() => new Promise((r) => { resolveSearch = r; }));
    vi.mocked(api.updateStop).mockImplementation(() => new Promise((_r, reject) => { rejectMove = reject; }));
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await userEvent.click(screen.getByRole("button", { name: "drag first marker" }));
    await act(async () => { resolveSearch({ suggestions: [] }); });
    await act(async () => { rejectMove(new Error("nope")); });
    await waitFor(() => expect(screen.getByTestId("first-stop").textContent).toBe("36.74,-119.79"));
    await waitFor(() => expect(screen.queryByText("Searching…")).toBeNull());
  });

  it("keeps a newer drawer open when an earlier delete finishes", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    let resolveDelete!: () => void;
    vi.mocked(api.deleteStop).mockImplementation(() => new Promise<void>((r) => { resolveDelete = r; }) as never);
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "2. B" }));
    expect(await screen.findByRole("dialog", { name: "Edit B" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await userEvent.click(screen.getByRole("button", { name: "1. A" }));
    expect(await screen.findByRole("dialog", { name: "Edit A" })).toBeTruthy();
    await act(async () => { resolveDelete(); });
    await waitFor(() => expect(screen.getAllByTestId("stop-row")).toHaveLength(1));
    expect(screen.getByRole("dialog", { name: "Edit A" })).toBeTruthy();
  });

  it("sends one DELETE when the confirm is double-clicked", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.deleteStop).mockResolvedValue(undefined as never);
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await userEvent.dblClick(within(screen.getByRole("alertdialog", { name: "Delete stop?" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getAllByTestId("stop-row")).toHaveLength(1));
    expect(api.deleteStop).toHaveBeenCalledTimes(1);
  });

  it("sends one DELETE while the first is still in flight, and lets a delete try again after it failed", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    let fail!: (e: Error) => void;
    vi.mocked(api.deleteStop).mockReturnValueOnce(new Promise<never>((_, rej) => (fail = rej)));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await waitFor(() => expect(api.deleteStop).toHaveBeenCalledTimes(1));
    // The request has not answered: a second Delete on the same row, confirmed again, must not send another.
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    expect(screen.queryByRole("alertdialog")).toBeNull(); // no second confirmation is even offered
    expect(api.deleteStop).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("Couldn't delete the stop")));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't delete the stop");
    vi.mocked(api.deleteStop).mockResolvedValueOnce(undefined as never);
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await waitFor(() => expect(api.deleteStop).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getAllByTestId("stop-row")).toHaveLength(1));
  });

  it("treats deleting a stop that is already gone (404) as success", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.deleteStop).mockRejectedValue(Object.assign(new Error("Stop not found"), { status: 404 }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "Delete B" }));
    await confirmDeleteStop();
    await waitFor(() => expect(screen.getAllByTestId("stop-row")).toHaveLength(1));
    expect(screen.queryByText("Stop not found")).toBeNull();
  });

  it("shows the reload message when a reorder is rejected as stale (409)", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.reorderStops).mockRejectedValue(Object.assign(new Error("The trip's stops changed; reload and try again"), { status: 409 }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    expect(await screen.findByText(/Someone else added or removed a stop/)).toBeTruthy();
    expect(screen.getAllByTestId("stop-row").map((r) => r.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("A")]));
  });

  it("keeps the other suggestions after accepting one", async () => {
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [
      { osmId: "node/1", name: "Tunnel View", lat: 37.7, lng: -119.7, kind: "viewpoint" },
      { osmId: "node/2", name: "Glacier Point", lat: 37.73, lng: -119.57, kind: "viewpoint" },
    ] });
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "c", order: 2, name: "Tunnel View", source: "suggested", lat: 37.7, lng: -119.7 }) });
    render(<TripEditor initialTrip={optimizedTrip(seed)} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/));
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await userEvent.click((await screen.findAllByRole("button", { name: /^Accept/ }))[0]!);
    await waitFor(() => expect(api.directions).toHaveBeenCalledTimes(2));
    expect(screen.getAllByTestId("suggestion-name").map((e) => e.textContent)).toEqual(["Glacier Point"]);
  });

  describe("optimize route", () => {
    const three = [
      newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119 }),
      newStop({ id: "b", order: 1, name: "B", lat: 38, lng: -119 }),
      newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119 }),
    ];
    const rowNames = () => screen.getAllByTestId("trip-row").map((r) => r.textContent ?? "");
    // The drag stand-in lives on the Stops tab; Optimize, Undo and the itinerary on My trip.
    const reorderViaStops = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole("tab", { name: "Stops" }));
      await user.click(screen.getByRole("button", { name: "reorder" }));
      await openMyTrip();
    };
    const reorderEcho = () =>
      vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({
        stops: ids.map((id, order) => ({ ...three.find((s) => s.id === id)!, order })),
      }));
    beforeEach(() => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    });

    it("plans from a start time typed a moment ago: Optimize waits for the save that the click's blur started", async () => {
      let saved: () => void = () => {};
      vi.mocked(api.updateTrip).mockImplementation((_id, patch) => new Promise((resolve) => { saved = () => resolve({ trip: { ...withStops(three), ...patch } as never }); }));
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: null, misses: [] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={{ ...withStops(three), departAt: null }} />);
      await openMyTrip();
      await user.click(screen.getByLabelText("Start time")); // focused, so the next click blurs it
      fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "07:00" } });
      await user.click(screen.getByRole("button", { name: "Optimize route" })); // the blur saves the time; the click follows at once
      expect(api.optimizeOrder).not.toHaveBeenCalled();
      await act(async () => saved());
      await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalledTimes(1));
      const sent = vi.mocked(api.optimizeOrder).mock.calls[0]![1] as { departAt?: string };
      expect(sent.departAt).toBe(vi.mocked(api.updateTrip).mock.calls[0]![1].departAt);
      expect(sent.departAt).toBeTruthy();
    });

    it("runs one optimize when Optimize is clicked twice while the start-time save is pending, planning from the typed time", async () => {
      let saved: () => void = () => {};
      vi.mocked(api.updateTrip).mockImplementation((_id, patch) => new Promise((resolve) => { saved = () => resolve({ trip: { ...withStops(three), ...patch } as never }); }));
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: null, misses: [] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={{ ...withStops(three), departAt: null }} />);
      await openMyTrip();
      await user.click(screen.getByLabelText("Start time"));
      fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "07:00" } });
      const button = screen.getByRole("button", { name: "Optimize route" });
      await user.click(button); // blur starts the save
      await user.click(button);
      fireEvent.click(button);
      await act(async () => saved());
      await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(api.optimizeOrder).toHaveBeenCalledTimes(1);
      const sent = vi.mocked(api.optimizeOrder).mock.calls[0]![1] as { departAt?: string };
      expect(sent.departAt).toBe(vi.mocked(api.updateTrip).mock.calls[0]![1].departAt);
    });

    it("is disabled until there are two stops", async () => {
      const { unmount } = render(<TripEditor initialTrip={withStops(seed.slice(0, 1))} />);
      await openMyTrip();
      expect((screen.getByRole("button", { name: "Optimize route" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBe("true");
      // One "add one more stop" line only (the route status), not a second hint beside the button.
      expect(screen.getAllByText(/add one more stop/i)).toHaveLength(1);
      unmount();
      render(<TripEditor initialTrip={withStops(seed)} />);
      await openMyTrip();
      expect((screen.getByRole("button", { name: "Optimize route" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBeNull();
    });

    it("optimizes two stops without calling the optimizer", async () => {
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(seed)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", { routeOptimizedFor: routeSignature("2026-07-01", seed) }));
      expect(api.optimizeOrder).not.toHaveBeenCalled();
      expect(api.reorderStops).not.toHaveBeenCalled();
    });

    it("optimizes two unvisited stops without the optimizer even when the visited anchor has a light preference", async () => {
      const stops = [
        newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119, visited: true }),
        newStop({ id: "b", order: 1, name: "B", lat: 38, lng: -119, visited: true, lightPref: "sunrise" }),
        newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119 }),
      ];
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(stops)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", { routeOptimizedFor: routeSignature("2026-07-01", stops) }));
      expect(api.optimizeOrder).not.toHaveBeenCalled();
    });

    it("still calls the optimizer for two unvisited stops when one has a light preference", async () => {
      const stops = [
        newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119, visited: true }),
        newStop({ id: "b", order: 1, name: "B", lat: 38, lng: -119 }),
        newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119, lightPref: "sunset" }),
      ];
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], misses: [] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(stops)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalledTimes(1));
    });

    it("saves the route signature with the departure in one PATCH when optimizing", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      const reordered = [three[0], three[2], three[1]];
      await waitFor(() => expect(api.updateTrip).toHaveBeenCalledTimes(1));
      expect(api.updateTrip).toHaveBeenCalledWith("t1", expect.objectContaining({ routeOptimizedFor: routeSignature("2026-07-01", reordered) }));
    });

    it("re-plans only the stops after the last visited one, keeping the visited ones in place and the start time as saved", async () => {
      reorderEcho();
      const four = [...three, newStop({ id: "d", order: 3, name: "D", lat: 39, lng: -119 })].map((x, i) => (i < 2 ? { ...x, visited: true } : x));
      // The optimizer sees [B, C, D] with B fixed first; it swaps C and D.
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: "2026-07-01T20:00:00.000Z", misses: [] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={{ ...withStops(four), departAt: "2026-07-01T15:00:00.000Z" }} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      const sent = vi.mocked(api.optimizeOrder).mock.calls[0]!;
      expect(sent[0]).toEqual(four.slice(1).map((x) => [x.lng, x.lat]));
      // The trip is under way, so the optimizer is told to keep the start rather than search for a better one.
      expect(sent[1]).toMatchObject({ fixDeparture: true });
      await waitFor(() => expect(api.reorderStops).toHaveBeenCalledWith("t1", ["a", "b", "d", "c"]));
      // The trip has started: its start time is not moved by the re-plan.
      await waitFor(() => expect(api.updateTrip).toHaveBeenCalled());
      expect(vi.mocked(api.updateTrip).mock.calls.every(([, patch]) => !("departAt" in patch))).toBe(true);
    });

    it("plans from the arrival at the last visited stop, counting its dwell once (the optimizer adds it)", async () => {
      reorderEcho();
      const mk = (dwell: number) => [...three, newStop({ id: "d", order: 3, name: "D", lat: 39, lng: -119 })].map((x, i) => (i === 1 ? { ...x, dwellMinutes: dwell, visited: true } : i === 0 ? { ...x, visited: true } : x));
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: null, misses: [] });
      vi.mocked(api.directions).mockResolvedValue({ route: { ...route, legs: [1, 2, 3].map(() => ({ distance: 50_000, duration: 3_600 })), duration: 10_800 } });
      const user = userEvent.setup();
      const sentFor = async (dwell: number) => {
        vi.mocked(api.optimizeOrder).mockClear();
        const { unmount } = render(<TripEditor initialTrip={{ ...withStops(mk(dwell)), departAt: "2026-07-01T15:00:00.000Z", routeOptimizedFor: routeSignature("2026-07-01", mk(dwell)) }} />);
        await openMyTrip();
        await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/mi/));
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalled());
        const sent = (vi.mocked(api.optimizeOrder).mock.calls[0]![1] as { departAt?: string }).departAt!;
        unmount();
        return new Date(sent).getTime();
      };
      const short = await sentFor(0);
      const long = await sentFor(60);
      // The anchor's own dwell is not part of the arrival time handed to the optimizer.
      expect(long).toBe(short);
    });

    it("marks an already-optimal order as optimized", async () => {
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", { routeOptimizedFor: routeSignature("2026-07-01", three) }));
      expect(api.reorderStops).not.toHaveBeenCalled();
    });

    it("restores the previous signature on Undo", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={{ ...withStops(three), routeOptimizedFor: "v1:0123456789abcdef" }} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      await waitFor(() => expect(api.updateTrip).toHaveBeenLastCalledWith("t1", { routeOptimizedFor: "v1:0123456789abcdef" }));
    });

    it("sends the coordinates, applies the order through reorder, and offers Undo", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      expect(api.optimizeOrder).toHaveBeenCalledWith([[-119, 36], [-119, 38], [-119, 37]], {
        stops: [30, 30, 30].map((dwellMinutes) => ({ lightPref: "any", priority: "normal", dwellMinutes })),
        plannedDate: "2026-07-01",
        departAt: expect.any(String), // no saved start: the "now" shown in the Start time field is what is planned from
        focus: "priority",
      });
      await waitFor(() => expect(api.reorderStops).toHaveBeenCalledWith("t1", ["a", "c", "b"]));
      await waitFor(() => expect(rowNames()[1]).toContain("C"));
      await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Route optimized. Undo is available."));

      await user.click(await screen.findByRole("button", { name: "Undo" }));
      await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Optimize undone. Your previous order is back."));
      await waitFor(() => expect(api.reorderStops).toHaveBeenLastCalledWith("t1", ["a", "b", "c"]));
      await waitFor(() => expect(rowNames()[1]).toContain("B"));
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("hides Undo once visited stops stay first and the previous order cannot come back", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const [a, , c] = three;
      vi.mocked(api.updateStop).mockResolvedValue({ stop: { ...c, visited: true }, stops: [{ ...a, visited: true }] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(rowNames()[1]).toContain("C"));
      await user.click(screen.getByLabelText("Visited: C"));
      await waitFor(() => expect((screen.getByLabelText("Visited: C") as HTMLInputElement).checked).toBe(true));
      // Undo would change nothing now, so it is not offered (it used to stay on screen and do nothing).
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
    });

    describe("with light preferences", () => {
      const sunsetC = [three[0], three[1], { ...three[2], lightPref: "sunset" as const }];
      const trip2 = (departAt: string | null) => ({ ...withStops(sunsetC), departAt });
      const echoTrip = () =>
        vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip2(null), ...patch } as never }));

      it("sends the preferences, saves the new departure, shows Starts, and Undo restores both", async () => {
        reorderEcho();
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: "2026-07-01T23:15:00.000Z", misses: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        expect(vi.mocked(api.optimizeOrder).mock.calls[0]![1]!.stops[2]).toEqual({ lightPref: "sunset", priority: "normal", dwellMinutes: 30 });
        await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", expect.objectContaining({ departAt: "2026-07-01T23:15:00.000Z" })));
        expect(((await screen.findByLabelText("Start time")) as HTMLInputElement).value).toMatch(/^\d{2}:\d{2}$/);
        expect(screen.getByRole("button", { name: "Reset to now" })).toBeTruthy();

        await user.click(await screen.findByRole("button", { name: "Undo" }));
        await waitFor(() => expect(api.updateTrip).toHaveBeenLastCalledWith("t1", { departAt: null, routeOptimizedFor: null }));
        await waitFor(() => expect(api.reorderStops).toHaveBeenLastCalledWith("t1", ["a", "b", "c"]));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Reset to now" })).toBeNull());
        expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toMatch(/^\d{2}:\d{2}$/); // back to now
      });

      describe("with exactly two stops", () => {
        const sunsetB = [three[0], { ...three[1], lightPref: "sunset" as const }];
        const two = (departAt: string | null) => ({ ...withStops(sunsetB), departAt });
        const echoTwo = () =>
          vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...two(null), ...patch } as never }));

        it("still searches the start time for light, saves it, and Undo restores it", async () => {
          echoTwo();
          vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1], departAt: "2026-07-01T23:15:00.000Z", misses: [{ stopIndex: 1, minutes: 40 }] });
          const user = userEvent.setup();
          render(<TripEditor initialTrip={two(null)} />);
          await openMyTrip();
          await user.click(screen.getByRole("button", { name: "Optimize route" }));
          await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", expect.objectContaining({ departAt: "2026-07-01T23:15:00.000Z" })));
          expect(api.reorderStops).not.toHaveBeenCalled();
          await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toMatch(/^Start time moved to .*Can't fit 1 stop in its light: B\./));
          await user.click(await screen.findByRole("button", { name: "Undo" }));
          await waitFor(() => expect(api.updateTrip).toHaveBeenLastCalledWith("t1", { departAt: null, routeOptimizedFor: null }));
          expect(api.reorderStops).not.toHaveBeenCalled();
        });

        it("says nothing about a fastest order when nothing changed", async () => {
          echoTwo();
          vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1], departAt: null, misses: [] });
          const user = userEvent.setup();
          render(<TripEditor initialTrip={two(null)} />);
          await openMyTrip();
          await user.click(screen.getByRole("button", { name: "Optimize route" }));
          await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", { routeOptimizedFor: routeSignature("2026-07-01", sunsetB) }));
          expect(api.optimizeOrder).toHaveBeenCalledTimes(1);
          expect(screen.queryByText(/fastest/)).toBeNull();
        });
      });

      it("never saves a start time outside the planned day: the optimizer's pick is clamped, and the move is announced", async () => {
        echoTrip();
        // 2026-07-02 09:00Z is 01:07 on July 2 at -119 degrees: a neighbouring solar day, which the server would refuse.
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: "2026-07-02T09:00:00.000Z", misses: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(api.updateTrip).toHaveBeenCalledTimes(1));
        const sent = vi.mocked(api.updateTrip).mock.calls[0]![1].departAt as string;
        expect(solarDateAt(new Date(sent), -119)).toBe("2026-07-01");
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toMatch(/^Start time moved to /));
      });

      it("clamps the start time with the longitude of the first stop of the NEW order (the one the server checks)", async () => {
        const far = [three[0], { ...three[1], lng: 100 }, sunsetC[2]];
        vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...far.find((s) => s.id === id)!, order })) }));
        vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...withStops(far), departAt: null, ...patch } as never }));
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [1, 0, 2], departAt: "2026-07-02T09:00:00.000Z", misses: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={{ ...withStops(far), departAt: null }} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(api.updateTrip).toHaveBeenCalledTimes(1));
        const sent = vi.mocked(api.updateTrip).mock.calls[0]![1].departAt as string;
        expect(solarDateAt(new Date(sent), 100)).toBe("2026-07-01");
      });

      it("keeps an unchanged order but still applies a new departure", async () => {
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: "2026-07-01T23:15:00.000Z", misses: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(api.updateTrip).toHaveBeenCalledTimes(1));
        expect(api.reorderStops).not.toHaveBeenCalled();
        expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toMatch(/^Start time moved to /));
        expectOptimizeNoteVisible();
      });

      it("sends the saved start time and, when the answer is the same moment, keeps it without a 'moved' note", async () => {
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: "2026-07-02T00:22:00.000Z", misses: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2("2026-07-02T00:22:00Z")} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Already the fastest order"));
        expectOptimizeNoteVisible();
        expect(vi.mocked(api.optimizeOrder).mock.calls[0]![1]!.departAt).toBe("2026-07-02T00:22:00Z");
        expect(vi.mocked(api.updateTrip).mock.calls.every(([, patch]) => !("departAt" in patch))).toBe(true); // only the optimized mark is saved
        expect(screen.queryByText(/Start time moved/)).toBeNull();
      });

      it("lists the stops that miss their light", async () => {
        reorderEcho();
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [{ stopIndex: 2, minutes: 90 }, { stopIndex: 1, minutes: 20 }] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Can't fit 2 stops in their light: C, B."));
        expectOptimizeNoteVisible();
        expect(vi.mocked(api.updateTrip).mock.calls.every(([, patch]) => !("departAt" in patch))).toBe(true); // null departAt leaves the departure alone
      });

      it("lists the stops visited in the dark, without repeating one already listed for its light", async () => {
        reorderEcho();
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({
          order: [0, 2, 1],
          departAt: null,
          misses: [{ stopIndex: 2, minutes: 90 }],
          dark: [{ stopIndex: 2, minutes: 120 }, { stopIndex: 1, minutes: 45 }],
        });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Can't fit 1 stop in daylight: B"));
        const text = screen.getByTestId("optimize-status").textContent!;
        expect(text).toContain("Can't fit 1 stop in its light: C");
        expect(text).not.toContain("daylight: C");
        expect(text).not.toContain("..");
      });

      it("says which stops have no sunrise or sunset that day and so no daylight rule", async () => {
        reorderEcho();
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [], dark: [], polar: [1] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("No sunrise or sunset that day at B, so no daylight rule applies there."));
      });

      it("shows heads-ups from NPS and opening hours as non-blocking notes under the stop's name", async () => {
        reorderEcho();
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({
          order: [0, 2, 1],
          departAt: null,
          misses: [],
          dark: [],
          notices: [{ stopIndex: 1, kind: "closed", text: "Tioga Road: closed for the season (NPS alert)", source: "NPS" }],
        });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("B: Tioga Road: closed for the season (NPS alert)."));
      });

      it("says so when a limit left out opening hours or park alerts", async () => {
        reorderEcho();
        echoTrip();
        const said = "The free park service has reached the app's hourly limit, so park alerts are paused for everyone. Try again within an hour.";
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [], dark: [], noticeLimits: [said] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2(null)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain(said));
        expect(screen.getByTestId("optimize-status").textContent).not.toContain("..");
      });

      it("treats a searched start as light-aware when the answer carries a departure", async () => {
        echoTrip();
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: "2026-07-02T00:22:00Z", misses: [], dark: [] });
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2("2026-07-02T00:22:00Z")} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Already the fastest order"));
      });

      it("resets a chosen departure back to sunrise", async () => {
        echoTrip();
        const user = userEvent.setup();
        render(<TripEditor initialTrip={trip2("2026-07-01T23:15:00.000Z")} />);
        await openMyTrip();
        expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toMatch(/^\d{2}:\d{2}$/);
        expect(screen.queryByTestId("depart-note")).toBeNull();
        await user.click(screen.getByRole("button", { name: "Reset to now" }));
        // Saved as a real start (now on the trip day), so the share page and PDF show the same time as the editor.
        await waitFor(() => expect(api.updateTrip).toHaveBeenCalledWith("t1", { departAt: expect.stringMatching(/^2026-07-0\dT/) }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Reset to now" })).toBeNull());
      });
    });

    it("says so instead of saving when the order is already fastest", async () => {
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Already the fastest order"));
      expectOptimizeNoteVisible();
      expect(api.reorderStops).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("does not claim the fastest order when the server's time budget cut the search short", async () => {
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], complete: false });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("No faster order found"));
      expect(screen.getByTestId("optimize-status").textContent).not.toContain("Already the fastest");
    });

    it("says 'No faster order found' where the answer came from a heuristic, by stop count", async () => {
      const many = (n: number) => Array.from({ length: n }, (_, i) => newStop({ id: `s${i}`, order: i, name: `S${i}`, lat: 36 + i * 0.1, lng: -119 }));
      for (const [n, sunset, text] of [[13, false, "No faster order found"], [12, false, "Already the fastest order"], [9, true, "No faster order found"], [8, true, "Already the fastest order"]] as const) {
        vi.mocked(api.optimizeOrder).mockResolvedValue({ order: Array.from({ length: n }, (_, i) => i), ...(sunset ? { departAt: null, misses: [] } : {}) });
        const stops = many(n).map((s, i) => (sunset && i === n - 1 ? { ...s, lightPref: "sunset" as const } : s));
        const user = userEvent.setup();
        const { unmount } = render(<TripEditor initialTrip={withStops(stops)} />);
        await openMyTrip();
        await user.click(screen.getByRole("button", { name: "Optimize route" }));
        await waitFor(() => expect(screen.getByTestId("optimize-status").textContent, `${n} stops`).toContain(text));
        unmount();
      }
    });

    it("does not bring a stale Undo back when the stops are dragged into the applied order again", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await screen.findByRole("button", { name: "Undo" });
      await reorderViaStops(user); // a, c, b -> b, c, a
      await waitFor(() => expect(rowNames()[0]).toContain("B"));
      await reorderViaStops(user); // back to a, c, b
      await waitFor(() => expect(rowNames()[0]).toContain("A"));
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("sends one start-time save when Undo is clicked twice while it is saving", async () => {
      const sunsetC = [three[0], three[1], { ...three[2], lightPref: "sunset" as const }];
      const lit = { ...withStops(sunsetC), departAt: null };
      vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...lit, ...patch } as never }));
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: "2026-07-01T23:15:00.000Z", misses: [] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={lit} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      const undoButton = await screen.findByRole("button", { name: "Undo" });
      let release!: () => void;
      vi.mocked(api.updateTrip).mockImplementationOnce(
        (_id, patch) => new Promise((res) => (release = () => res({ trip: { ...lit, ...patch } as never }))),
      );
      await user.click(undoButton);
      expect((undoButton as HTMLButtonElement).getAttribute("aria-disabled")).toBe("true");
      await user.click(undoButton);
      await act(async () => release());
      expect(api.updateTrip).toHaveBeenCalledTimes(2); // the optimize and one undo
    });

    it("shows the server's error and ignores a second click while busy", async () => {
      let rejectIt!: (e: Error) => void;
      vi.mocked(api.optimizeOrder).mockReturnValue(new Promise((_, rej) => (rejectIt = rej)));
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      const busy = screen.getByRole("button", { name: "Optimizing…" });
      expect((busy as HTMLButtonElement).getAttribute("aria-disabled")).toBe("true");
      await user.click(busy);
      expect(api.optimizeOrder).toHaveBeenCalledTimes(1);
      await act(async () => rejectIt(new Error("Couldn't calculate drive times. Please try again.")));
      expect((await screen.findByRole("alert")).textContent).toContain("Couldn't calculate drive times");
      expect((screen.getByRole("button", { name: "Optimize route" }) as HTMLButtonElement).getAttribute("aria-disabled")).toBeNull();
    });

    it("keeps a Visited tick made while optimizing is in flight", async () => {
      let resolveIt!: (v: { order: number[] }) => void;
      vi.mocked(api.optimizeOrder).mockReturnValue(new Promise((res) => (resolveIt = res)));
      reorderEcho();
      vi.mocked(api.updateStop).mockImplementation(async (id, patch) => ({ stop: { ...three.find((s) => s.id === id)!, ...patch } }));
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      const rowB = screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("B"))!;
      await user.click(within(rowB).getByLabelText(/^Visited/));
      await waitFor(() => expect(api.updateStop).toHaveBeenCalled());
      await act(async () => resolveIt({ order: [0, 2, 1] }));
      // The tick changed what the optimizer planned from, so its answer is discarded rather than applied over the visited stop.
      expect((await screen.findByRole("alert")).textContent).toContain("Your stops changed while optimizing");
      expect(api.reorderStops).not.toHaveBeenCalled();
      const after = screen.getAllByTestId("trip-row").find((r) => r.textContent?.includes("B"))!;
      expect((within(after).getByLabelText(/^Visited/) as HTMLInputElement).checked).toBe(true);
    });

    it("discards the result when the stops changed while it was in flight", async () => {
      let resolveIt!: (v: { order: number[] }) => void;
      vi.mocked(api.optimizeOrder).mockReturnValue(new Promise((res) => (resolveIt = res)));
      reorderEcho();
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await reorderViaStops(user); // manual change mid-flight
      await act(async () => resolveIt({ order: [0, 2, 1] }));
      expect((await screen.findByRole("alert")).textContent).toContain("changed");
      expect(api.reorderStops).toHaveBeenCalledTimes(1); // only the manual one
    });

    it("applies the result when only a parking lot arrived while optimizing", async () => {
      const LOT = { lat: 36.01, lng: -119.02, name: "Lot", walkMeters: 400 };
      const resolved = "2026-11-17T10:00:00.000Z";
      const list: Stop[] = three.map((s, i) => ({ ...s, accessResolvedAt: i === 2 ? null : resolved }));
      let resolveIt!: (v: { order: number[] }) => void;
      vi.mocked(api.optimizeOrder).mockReturnValue(new Promise((res) => (resolveIt = res)));
      let resolveLot!: (v: { stop: Stop }) => void;
      vi.mocked(api.resolveAccess).mockReturnValueOnce(new Promise((res) => (resolveLot = res)));
      vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...list.find((s) => s.id === id)!, order })) }));
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(list)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await act(async () => resolveLot({ stop: { ...list[2], access: LOT, accessResolvedAt: resolved } }));
      await act(async () => resolveIt({ order: [0, 2, 1] }));
      await waitFor(() => expect(api.reorderStops).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/result was discarded/)).toBeNull();
    });

    it("still discards the result when a stop is deleted while optimizing", async () => {
      let resolveIt!: (v: { order: number[] }) => void;
      vi.mocked(api.optimizeOrder).mockReturnValue(new Promise((res) => (resolveIt = res)));
      vi.mocked(api.deleteStop).mockResolvedValue(undefined as never);
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await user.click(screen.getByRole("tab", { name: "Stops" }));
      await user.click(screen.getByRole("button", { name: "Delete B" }));
      await confirmDeleteStop();
      await waitFor(() => expect(api.deleteStop).toHaveBeenCalled());
      await openMyTrip();
      await act(async () => resolveIt({ order: [0, 2, 1] }));
      expect(await screen.findByText(/result was discarded/)).toBeTruthy();
      expect(api.reorderStops).not.toHaveBeenCalled();
    });

    it("drops Undo once the user reorders manually", async () => {
      reorderEcho();
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 2, 1] });
      const user = userEvent.setup();
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await user.click(screen.getByRole("button", { name: "Optimize route" }));
      await screen.findByRole("button", { name: "Undo" });
      await reorderViaStops(user);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
    });
  });

  describe("F18 fixes", () => {
    const sug = (n: number, over: Partial<import("@/lib/types").Suggestion> = {}) => ({ osmId: `node/${n}`, name: `Spot ${n}`, lat: 36.8 + n * 0.01, lng: -119.7, kind: "viewpoint" as const, ...over });
    async function openDrawerForA() {
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      const card = await screen.findByRole("region", { name: "Selected stop" });
      await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
      return screen.findByRole("dialog", { name: "Edit A" });
    }

    beforeEach(() => vi.mocked(api.directions).mockResolvedValue({ route }));
    it("asks before another stop replaces a drawer with unsaved edits (list click), and keeps them when declined", async () => {
      render(<TripEditor initialTrip={withStops(seed)} />);
      const dialog = await openDrawerForA();
      await userEvent.type(within(dialog).getByLabelText("Notes"), "ND filter");
      await userEvent.click(screen.getByRole("button", { name: "2. B" }));
      const ask = await screen.findByRole("alertdialog", { name: "Discard edits?" });
      await userEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
      expect((within(screen.getByRole("dialog", { name: "Edit A" })).getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("ND filter");
      await userEvent.click(screen.getByRole("button", { name: "2. B" }));
      await userEvent.click(within(await screen.findByRole("alertdialog", { name: "Discard edits?" })).getByRole("button", { name: "Discard edits" }));
      expect(await screen.findByRole("dialog", { name: "Edit B" })).toBeTruthy();
    });

    it("opens another stop straight away when the drawer has no unsaved edits", async () => {
      render(<TripEditor initialTrip={withStops(seed)} />);
      await openDrawerForA();
      await userEvent.click(screen.getByRole("button", { name: "2. B" }));
      expect(await screen.findByRole("dialog", { name: "Edit B" })).toBeTruthy();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("sends the Start time shown (now) when no start is saved, and refuses a malformed order answer", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 9, 1] });
      const three = [...seed, newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119 })];
      render(<TripEditor initialTrip={withStops(three)} />);
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      expect((await screen.findByRole("alert")).textContent).toContain("unexpected answer");
      expect(vi.mocked(api.optimizeOrder).mock.calls[0][1]).toEqual(expect.objectContaining({ departAt: expect.any(String) }));
      expect(api.reorderStops).not.toHaveBeenCalled();
    });

    it("does not offer Accept past 25 stops and says why", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1)] });
      const many = Array.from({ length: 25 }, (_, i) => newStop({ id: `s${i}`, order: i, name: `S${i}`, lat: 10 + i, lng: 10 }));
      render(<TripEditor initialTrip={withStops(many)} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      const accept = await screen.findByRole("button", { name: /^Accept/ });
      expect(accept.getAttribute("aria-disabled")).toBe("true");
      expect(accept.getAttribute("title")).toBe("A trip can have at most 25 stops");
      await userEvent.click(accept);
      expect(api.addStop).not.toHaveBeenCalled();
    });

    it("closes the place card of a suggestion once it has been accepted from the panel", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [sug(1)] });
      vi.mocked(api.addStop).mockImplementation(async (_t, input) => ({ stop: newStop({ id: "n1", order: 2, name: input.name, lat: input.lat, lng: input.lng }) }));
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      await screen.findByRole("button", { name: /^Accept/ });
      await userEvent.click(screen.getByRole("button", { name: "click first suggestion" }));
      expect(await screen.findByRole("region", { name: "Selected place" })).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: /^Accept/ }));
      await waitFor(() => expect(screen.queryByRole("region", { name: "Selected place" })).toBeNull());
      expect(api.addStop).toHaveBeenCalledTimes(1);
    });

    // The offline preview reports no centre when it has nothing to frame: the button must not look usable and do nothing.
    it("with no stops and no map centre yet, Find photo spots is unavailable and says why (T20.03)", async () => {
      render(<TripEditor initialTrip={withStops([])} />);
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      const find = screen.getByRole("button", { name: "Find photo spots" });
      expect(find.getAttribute("aria-disabled")).toBe("true");
      expect(screen.getByText("Add a stop first, then find photo spots near it.")).toBeTruthy();
      await userEvent.click(find);
      expect(api.suggestions).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "move map" }));
      expect(find.getAttribute("aria-disabled")).toBeNull();
    });

    it("does not tell the owner to click a map that has nothing on it, and forgets its old centre (T20.03)", async () => {
      render(<TripEditor initialTrip={withStops([])} />);
      await userEvent.click(screen.getByRole("button", { name: "move map" }));
      expect(screen.getByTestId("empty-hint").textContent).toBe("Search for a place or click the map to add your first stop.");
      await userEvent.click(screen.getByRole("button", { name: "blank map" }));
      expect(screen.getByTestId("empty-hint").textContent).toBe("Search for a place to add your first stop.");
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      expect(screen.getByRole("button", { name: "Find photo spots" }).getAttribute("aria-disabled")).toBe("true");
      await userEvent.click(screen.getByRole("button", { name: "move map" }));
      expect(screen.getByTestId("empty-hint").textContent).toBe("Search for a place or click the map to add your first stop.");
    });

    it("with no stops, Find photo spots searches around where the map is and shows what it finds", async () => {
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/9", name: "Delicate Arch", lat: 38.74, lng: -109.5, kind: "viewpoint" }] });
      render(<TripEditor initialTrip={withStops([])} />);
      await userEvent.click(screen.getByRole("button", { name: "move map" }));
      await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
      expect(screen.queryByText("Add a stop first, then find photo spots near it.")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
      expect(await screen.findByText("Delicate Arch")).toBeTruthy();
      expect(api.suggestions).toHaveBeenCalledWith({ around: [-109.6, 38.7] }, { enrich: false });
    });
  });
});

describe("TripEditor with saved settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
    installMemoryStorage();
  });
  afterEach(() => vi.resetModules());

  async function renderWith(saved: object, initialTrip: TripWithStops) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
    vi.resetModules();
    const { SettingsProvider } = await import("@/components/settings/SettingsProvider");
    const { TripEditor: Editor } = await import("./TripEditor");
    render(<SettingsProvider><Editor initialTrip={initialTrip} /></SettingsProvider>);
  }

  it("shows the route distance in miles", async () => {
    const { api: freshApi } = await import("@/lib/api-client");
    vi.mocked(freshApi.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(freshApi.directions).mockResolvedValue({ route });
    await renderWith({ distanceUnit: "mi" }, optimizedTrip(seed));
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("62 mi · 1 h 0 min"));
  });

  it("new stops use the default dwell setting", async () => {
    const { api: freshApi } = await import("@/lib/api-client");
    vi.mocked(freshApi.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(freshApi.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
    vi.mocked(freshApi.addStop).mockResolvedValue({ stop: newStop({ id: "c", name: "Tunnel View", dwellMinutes: 90 }) });
    await renderWith({ defaultDwellMinutes: 90 }, trip);
    await userEvent.click(screen.getByText("drop pin"));
    await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
    expect(freshApi.addStop).toHaveBeenCalledWith("t1", { dwellMinutes: 90, name: "Tunnel View", lat: 37.5, lng: -119.5, source: "manual" });
  });

  describe("start from my location", () => {
    const three = [
      newStop({ id: "a", order: 0, name: "A", lat: 36, lng: -119 }),
      newStop({ id: "b", order: 1, name: "B", lat: 38, lng: -119 }),
      newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119 }),
    ];
    const geo = (impl: (ok: PositionCallback, err: PositionErrorCallback) => void) => {
      const fn = vi.fn(impl);
      Object.defineProperty(navigator, "geolocation", { value: { getCurrentPosition: fn }, configurable: true });
      return fn;
    };
    const todayTrip = (stops: Stop[]) => ({ ...withStops(stops), plannedDate: localDateOnly(new Date()) });
    const granted = (ok: PositionCallback) => ok({ coords: { latitude: 35.5, longitude: -119.25 } } as GeolocationPosition);
    afterEach(() => { vi.useRealTimers(); Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true }); });
    async function setup() {
      const { api: freshApi } = await import("@/lib/api-client");
      vi.mocked(freshApi.directions).mockResolvedValue({ route });
      vi.mocked(freshApi.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, plannedDate: localDateOnly(new Date()), ...patch } as never }));
      vi.mocked(freshApi.optimizeOrder).mockResolvedValue({ order: [0, 1, 2], departAt: null, misses: [] });
      return freshApi;
    }

    it("never asks for the position on load, and sends none when the setting is off", async () => {
      const get = geo(granted);
      const freshApi = await setup();
      await renderWith({ startFromLocation: false }, todayTrip(three));
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(get).not.toHaveBeenCalled();
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
      expect(screen.queryByText("Using your location")).toBeNull();
    });

    it("with the setting on: no prompt on load, then the position goes in the optimize request only when Optimize runs", async () => {
      const get = geo(granted);
      const freshApi = await setup();
      await renderWith({ startFromLocation: true }, todayTrip(three));
      await openMyTrip();
      expect(screen.getByText("Using your location")).toBeTruthy();
      expect(get).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(get).toHaveBeenCalledTimes(1);
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).toMatchObject({ origin: { lat: 35.5, lng: -119.25 } });
      expect(localStorage.getItem(SETTINGS_KEY)).not.toContain("35.5");
    });

    it("when the position is denied it optimizes as normal and shows a short notice", async () => {
      geo((_ok, err) => err({ code: 1 } as GeolocationPositionError));
      const freshApi = await setup();
      vi.mocked(freshApi.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [] });
      vi.mocked(freshApi.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...three.find((s) => s.id === id)!, order })) }));
      await renderWith({ startFromLocation: true }, todayTrip(three));
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
      expect(await screen.findByText(/Couldn't get your location, optimized without it\./)).toBeTruthy();
    });

    it("says it is waiting for the location after 2 s of silence, then clears the message", async () => {
      let answer!: PositionCallback;
      geo((ok) => { answer = ok; });
      const freshApi = await setup();
      await renderWith({ startFromLocation: true }, todayTrip(three));
      await openMyTrip();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await act(async () => { screen.getByRole("button", { name: "Optimize route" }).click(); });
      expect(screen.getByTestId("optimize-status").textContent).toBe("");
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(screen.getByTestId("optimize-status").textContent).toBe("Waiting for your location.");
      expect(screen.getByTestId("optimize-status").getAttribute("role")).toBe("status");
      await act(async () => { granted(answer); await vi.advanceTimersByTimeAsync(10); });
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(screen.queryByText(/Waiting for your location/)).toBeNull();
    });

    it("ignores the position once a stop is visited (the last visited stop is the anchor)", async () => {
      const get = geo(granted);
      const freshApi = await setup();
      const visited = three.map((s, i) => (i === 0 ? { ...s, visited: true } : s));
      await renderWith({ startFromLocation: true }, todayTrip(visited));
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(get).not.toHaveBeenCalled();
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
    });
    it("only uses the position for a trip planned today: otherwise no prompt, no request origin, no 'Using your location'", async () => {
      const get = geo(granted);
      const freshApi = await setup();
      await renderWith({ startFromLocation: true }, withStops(three)); // planned 2026-07-01, not today
      await openMyTrip();
      expect(screen.queryByText("Using your location")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(get).not.toHaveBeenCalled();
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
    });

    it("does not say 'Using your location' when geolocation is unsupported or a stop is visited", async () => {
      await setup();
      await renderWith({ startFromLocation: true }, todayTrip(three)); // navigator.geolocation is undefined
      await openMyTrip();
      expect(screen.queryByText("Using your location")).toBeNull();
    });

    it("leaves a position far from every stop out, with a short notice", async () => {
      geo((ok) => ok({ coords: { latitude: 40.7, longitude: -74 } } as GeolocationPosition)); // New York
      const freshApi = await setup();
      vi.mocked(freshApi.optimizeOrder).mockResolvedValue({ order: [0, 2, 1], departAt: null, misses: [] });
      vi.mocked(freshApi.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...three.find((s) => s.id === id)!, order })) }));
      await renderWith({ startFromLocation: true }, todayTrip(three));
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
      expect(await screen.findByText(/Your location is far from this trip, so it was not used\./)).toBeTruthy();
    });

    it("does not stay busy forever when the browser never answers the permission prompt", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      geo(() => {}); // Firefox, prompt dismissed: neither callback is called
      const freshApi = await setup();
      await renderWith({ startFromLocation: true }, todayTrip(three));
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
      await waitFor(() => expect(freshApi.optimizeOrder).toHaveBeenCalled());
      expect(vi.mocked(freshApi.optimizeOrder).mock.calls[0]![1]).not.toHaveProperty("origin");
      await waitFor(() => expect(screen.getByRole("button", { name: "Optimize route" })).toBeTruthy());
    });
  });

  describe("F5 fixes", () => {
    const four = ["a", "b", "c", "d"].map((id, order) => newStop({ id, order, name: id.toUpperCase(), lat: 36 + order, lng: -119 }));

    it("Escape closes the place card even when focus is on the page, not in the card", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
      await screen.findByRole("region", { name: "Selected place" });
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("region", { name: "Selected place" })).toBeNull());
    });

    it("Escape in another text field leaves the place card alone", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
      await screen.findByRole("region", { name: "Selected place" });
      const field = document.createElement("input");
      document.body.appendChild(field);
      fireEvent.keyDown(field, { key: "Escape" });
      expect(screen.getByRole("region", { name: "Selected place" })).toBeTruthy();
      field.remove();
    });

    it("an error banner clears after the next successful action", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.addStop).mockRejectedValueOnce(new Error("You appear to be offline")).mockResolvedValueOnce({ stop: newStop({ id: "c", order: 2, name: "Fresno, California" }) });
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("button", { name: "pick place" }));
      await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
      expect((await screen.findByRole("alert")).textContent).toContain("offline");
      await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    });

    it("the offline banner clears when the connection returns, but another error stays", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.addStop).mockRejectedValue(new Error("You're offline or the server can't be reached. Try again."));
      render(<TripEditor initialTrip={withStops(seed)} />);
      await userEvent.click(screen.getByRole("button", { name: "pick place" }));
      await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
      expect((await screen.findByRole("alert")).textContent).toContain("offline or the server");
      act(() => { window.dispatchEvent(new Event("online")); });
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      vi.mocked(api.addStop).mockRejectedValue(new Error("Trip is full"));
      await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Trip is full");
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(screen.getByRole("alert").textContent).toContain("Trip is full");
    });

    it("does not show the same error twice", async () => {
      vi.mocked(api.directions).mockRejectedValue(new Error("You appear to be offline"));
      vi.mocked(api.reorderStops).mockRejectedValue(new Error("You appear to be offline"));
      render(<TripEditor initialTrip={optimizedTrip(seed)} />);
      await screen.findByRole("alert");
      await openStops();
      await userEvent.click(screen.getByRole("button", { name: "reorder" }));
      await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent).filter((t) => t?.includes("offline"))).toHaveLength(1));
    });

    it("a keyboard move of one place up names the stop that moved, not its neighbour", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ids.map((id, order) => ({ ...four.find((x) => x.id === id)!, order })) }));
      render(<TripEditor initialTrip={withStops(four)} />);
      await openStops();
      await userEvent.click(screen.getByRole("button", { name: "move third up" }));
      await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Moved C to position 2 of 4."));
    });

    it("Optimize with every stop visited says there is nothing to reorder", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      render(<TripEditor initialTrip={withStops(seed.map((x) => ({ ...x, visited: true })))} />);
      await openMyTrip();
      await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
      await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("already visited"));
    });

    it("turns Add stop off at 25 stops", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      const many = Array.from({ length: 25 }, (_, i) => newStop({ id: `s${i}`, order: i, name: `S${i}`, lat: 30 + i * 0.1, lng: -119 }));
      render(<TripEditor initialTrip={withStops(many)} />);
      await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
      const add = await screen.findByRole("button", { name: "Add stop" });
      expect(add.getAttribute("aria-disabled")).toBe("true");
      await userEvent.click(add);
      expect(api.addStop).not.toHaveBeenCalled();
    });

    it("Undo swap ticks the later visited stops again, and a stop deleted elsewhere gets a friendly message", async () => {
      vi.mocked(api.directions).mockResolvedValue({ route });
      vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "node/1", name: "Glacier Point", lat: 37.73, lng: -119.57, kind: "viewpoint", tags: {}, score: 1 } as never] });
      const visited = four.map((x) => ({ ...x, visited: true }));
      render(<TripEditor initialTrip={withStops(visited)} />);
      await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
      await userEvent.click(within(await screen.findByRole("region", { name: "Selected stop" })).getByRole("button", { name: "Open details" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit A" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Find alternatives" }));
      vi.mocked(api.updateStop).mockResolvedValueOnce({
        stop: { ...visited[0], name: "Glacier Point", lat: 37.73, lng: -119.57, source: "suggested", visited: false, photoUrl: null },
        stops: visited.slice(1).map((x) => ({ ...x, visited: false })),
      });
      await userEvent.click(await within(dialog).findByRole("button", { name: "Swap in Glacier Point" }));
      await openMyTrip();
      const note = await screen.findByTestId("swap-note");
      vi.mocked(api.updateStop).mockResolvedValueOnce({ stop: { ...visited[0], visited: true } }).mockResolvedValueOnce({ stop: { ...visited[3], visited: true }, stops: visited.slice(0, 3) });
      await userEvent.click(within(note).getByRole("button", { name: "Undo swap" }));
      await waitFor(() => expect(api.updateStop).toHaveBeenLastCalledWith("d", { visited: true }));
    });
  });

  it("explains Start from my location when the trip is not planned for today", async () => {
    const { api: freshApi } = await import("@/lib/api-client");
    vi.mocked(freshApi.directions).mockResolvedValue({ route });
    vi.mocked(freshApi.optimizeOrder).mockResolvedValue({ order: [0, 1, 2] });
    vi.mocked(freshApi.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    const three = [...seed, newStop({ id: "c", order: 2, name: "C", lat: 37, lng: -119 })];
    await renderWith({ startFromLocation: true }, withStops(three));
    await openMyTrip();
    await userEvent.click(screen.getByRole("button", { name: "Optimize route" }));
    await waitFor(() => expect(screen.getByTestId("optimize-status").textContent).toContain("Start from my location only applies to a trip planned for today"));
  });
});

describe("TripEditor with a full trip (A100 D6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    installMemoryStorage();
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(api.locate).mockResolvedValue({ area: null });
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
  });
  const many = (n: number) => Array.from({ length: n }, (_, i) => newStop({ id: `s${i}`, order: i, name: `Stop ${i}`, lat: 30 + i / 10, lng: -119 }));
  const announced = () => screen.getByTestId("announcer").textContent;
  const add = async () => {
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await screen.findByText("Tunnel View");
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
  };

  it("announces it once, with the add that fills the trip", async () => {
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "new", order: 24, name: "Tunnel View" }) });
    render(<TripEditor initialTrip={withStops(many(24))} />);
    expect(screen.queryByText(/trip is full/i)).toBeNull();
    await add();
    await waitFor(() => expect(announced()).toBe("Added Tunnel View. 25 stops in your trip. The trip is now full."));
    expect(screen.getByText("Trip is full: 25 of 25 stops. Remove one to add another.")).toBeTruthy();
  });

  it("says nothing about being full on an earlier add, or aloud when a full trip is opened", async () => {
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "new", order: 23, name: "Tunnel View" }) });
    const { unmount } = render(<TripEditor initialTrip={withStops(many(23))} />);
    await add();
    await waitFor(() => expect(announced()).toBe("Added Tunnel View. 24 stops in your trip."));
    unmount();
    render(<TripEditor initialTrip={withStops(many(25))} />);
    expect(screen.getByText(/trip is full/i)).toBeTruthy();
    expect(announced()).toBe("");
  });
});

describe("TripEditor sends composed names (A100 D7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installMemoryStorage();
    vi.mocked(api.locate).mockResolvedValue({ area: null });
  });
  it("composes a long looked-up name before cutting it to the stop name limit", async () => {
    // 150 decomposed letters: 300 units as received, 150 once composed, so nothing needs cutting.
    const name = "e\u0301".repeat(150);
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name, lat: 37.5, lng: -119.5 } });
    vi.mocked(api.addStop).mockResolvedValue({ stop: newStop({ id: "new", name: "x" }) });
    render(<TripEditor initialTrip={trip} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Add stop" }).getAttribute("aria-disabled")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    await waitFor(() => expect(api.addStop).toHaveBeenCalled());
    expect(vi.mocked(api.addStop).mock.calls[0]![1].name).toBe("\u00e9".repeat(150));
  });
});

describe("TripEditor stop and place cards when the phone sheet is full (A100 D8)", () => {
  const original = window.matchMedia;
  const view = { sheet: true, side: false };
  const listeners = new Set<() => void>();
  /** Rotates or resizes: every media query listener is told. */
  const change = (next: Partial<typeof view>) => act(async () => { Object.assign(view, next); listeners.forEach((l) => l()); });
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    installMemoryStorage();
    Object.assign(view, { sheet: true, side: false });
    listeners.clear();
    window.matchMedia = ((q: string) => ({
      get matches() { return q.includes("max-height: 500px") ? view.side : q === "(max-width: 1023px)" ? view.sheet : false; },
      media: q,
      addEventListener: (_: string, l: () => void) => void listeners.add(l),
      removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
    })) as unknown as typeof window.matchMedia;
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
    vi.mocked(api.locate).mockResolvedValue({ area: null });
    vi.mocked(api.directions).mockResolvedValue({ route });
    vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
  });
  afterEach(() => { window.matchMedia = original; });

  const snap = () => screen.getByRole("complementary", { name: "Trip panel" }).getAttribute("data-snap");
  const expand = () => userEvent.click(screen.getByRole("button", { name: "Expand panel" }));
  const stopCard = () => screen.queryByRole("region", { name: "Selected stop" });
  const placeCard = () => screen.queryByRole("region", { name: "Selected place" });
  const announced = () => screen.getByTestId("announcer").textContent;

  it("closes the stop card when the sheet goes to full, says so, and leaves focus on the sheet's arrow", async () => {
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    expect(stopCard()).toBeTruthy();
    await expand();
    expect(snap()).toBe("full");
    expect(stopCard()).toBeNull();
    expect(announced()).toBe("Closed the card for A.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Shrink panel" }));
  });

  it("closes the place card, says it was not added, and a late name lookup does not bring it back", async () => {
    let answer!: (v: { place: { name: string; lat: number; lng: number } }) => void;
    vi.mocked(api.reverseGeocode).mockReturnValue(new Promise((r) => { answer = r; }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    expect(placeCard()).toBeTruthy();
    await expand();
    expect(placeCard()).toBeNull();
    expect(announced()).toBe("Closed the place card. The place was not added.");
    await act(async () => answer({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } }));
    expect(placeCard()).toBeNull();
    expect(screen.queryByTestId("pending-pin")).toBeNull();
    expect(announced()).toBe("Closed the place card. The place was not added.");
  });

  it("does not claim a place was left out while its add is still on the way", async () => {
    let saved!: (v: { stop: Stop }) => void;
    vi.mocked(api.addStop).mockReturnValue(new Promise((r) => { saved = r; }));
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "drop pin" }));
    await screen.findByText("Tunnel View");
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));
    await expand();
    expect(placeCard()).toBeNull();
    expect(announced()).toBe("Closed the place card.");
    await act(async () => saved({ stop: newStop({ id: "new", order: 2, name: "Tunnel View" }) }));
    await waitFor(() => expect(announced()).toBe("Added Tunnel View. 3 stops in your trip."));
  });

  it("lowers a full sheet to half when a place is picked, so its card does not cover the header", async () => {
    render(<TripEditor initialTrip={withStops(seed)} />);
    await expand();
    expect(snap()).toBe("full");
    await userEvent.click(screen.getByRole("button", { name: "pick place" }));
    expect(snap()).toBe("half");
    expect(placeCard()).toBeTruthy();
    expect(announced()).toBe("Selected Fresno, California. Use Add stop to include it.");
  });

  it("takes the map banner and notices off the header of a full sheet, and puts them back below it", async () => {
    render(<TripEditor initialTrip={withStops(seed)} mapUsageHigh />);
    const banner = () => screen.getByText(/map usage is high/i).parentElement!;
    const notices = () => banner().nextElementSibling!;
    expect(banner().className).not.toContain("opacity-0");
    await expand();
    // Still in the page (a live region put back would be read out again), but not painted and not in the way of taps.
    expect(banner().className.split(" ")).toEqual(expect.arrayContaining(["opacity-0", "pointer-events-none"]));
    expect(banner().className.split(" ")).not.toContain("pointer-events-auto");
    expect(notices().className.split(" ")).toContain("opacity-0");
    await userEvent.click(screen.getByRole("button", { name: "Shrink panel" }));
    expect(banner().className).not.toContain("opacity-0");
    expect(banner().className.split(" ")).toContain("pointer-events-auto");
    expect(notices().className).not.toContain("opacity-0");
  });

  it("keeps the card when the sheet only moves between the lower heights", async () => {
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    await userEvent.click(screen.getByRole("button", { name: "Shrink panel" }));
    await expand();
    expect(snap()).toBe("half");
    expect(stopCard()).toBeTruthy();
  });

  it("leaves the card alone where the panel is not a bottom sheet (desktop)", async () => {
    window.sessionStorage.setItem(`rtpp.panel.v1:${window.location.pathname}`, JSON.stringify({ tab: "stops", snap: "full" }));
    view.sheet = false;
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    expect(stopCard()).toBeTruthy();
    expect(snap()).toBe("full");
  });

  it("turning to portrait with a full sheet closes the card, keeps unsaved typing in the open drawer and does not move focus out of it", async () => {
    window.sessionStorage.setItem(`rtpp.panel.v1:${window.location.pathname}`, JSON.stringify({ tab: "stops", snap: "full" }));
    view.side = true;
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    await userEvent.click(within(stopCard()!).getByRole("button", { name: "Open details" }));
    const notes = within(await screen.findByRole("dialog", { name: "Edit A" })).getByLabelText("Notes") as HTMLTextAreaElement;
    await userEvent.type(notes, "half a thought");
    await change({ side: false });
    expect(stopCard()).toBeNull();
    expect(screen.getByRole("dialog", { name: "Edit A" })).toBeTruthy();
    expect(notes.value).toBe("half a thought");
    expect(document.activeElement).toBe(notes);
  });

  it("hands focus to the open tab when the card that held it is closed by turning the phone", async () => {
    window.sessionStorage.setItem(`rtpp.panel.v1:${window.location.pathname}`, JSON.stringify({ tab: "stops", snap: "full" }));
    view.side = true;
    render(<TripEditor initialTrip={withStops(seed)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    within(stopCard()!).getByRole("button", { name: "Open details" }).focus();
    await change({ side: false });
    expect(stopCard()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Stops" }));
  });
});
