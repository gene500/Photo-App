// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { resetPlacePhotoCache } from "@/lib/place-photo-cache";

vi.mock("@/lib/api-client", () => ({
  api: {
    directions: vi.fn(), addStop: vi.fn(), suggestions: vi.fn(), reorderStops: vi.fn(),
    updateStop: vi.fn(), uploadPhoto: vi.fn(), deleteStop: vi.fn(), updateTrip: vi.fn(), reverseGeocode: vi.fn(), suggestionPopularity: vi.fn(), placePhoto: vi.fn(async () => ({ photo: null })), geocode: vi.fn(), optimizeOrder: vi.fn(), getTrip: vi.fn(), locate: vi.fn(async () => ({ area: null })),
  },
}));
vi.mock("./MapView", () => ({
  MapView: (p: import("./map-types").MapViewProps) => (
    <div>
      <button type="button" onClick={() => p.onMapClick({ lat: 37.5, lng: -119.5 })}>drop pin</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopClick(p.stops[0].id)}>click first marker</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopMove?.(p.stops[0].id, { lat: 38, lng: -118 })}>drag first marker</button>
      <button type="button" onClick={() => p.stops[0] && p.onStopMove?.(p.stops[0].id, { lat: 39, lng: -117 })}>drag first marker elsewhere</button>
      {p.stops[0] && <span data-testid="first-stop">{p.stops[0].lat},{p.stops[0].lng}</span>}
      {p.routeGeometry && <span data-testid="route-line">{p.routeGeometry.length}</span>}
      <button type="button" onClick={() => p.suggestions?.[0] && p.onSuggestionClick?.(p.suggestions[0].osmId)}>click first suggestion</button>
      {p.flyTo && <span data-testid="fly-to">{p.flyTo.lat},{p.flyTo.lng},{p.flyTo.area ? "area" : "point"}</span>}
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
        <actual.StopList {...props} />
      </>
    );
  }
  return { ...actual, StopList };
});
vi.mock("@/lib/itinerary-download", () => ({
  createItineraryPdf: vi.fn(), loadWeatherLines: vi.fn(), mapTokenFromEnv: vi.fn(() => null),
}));
import { api } from "@/lib/api-client";
import type { Stop, TripWithStops } from "@/lib/types";
import { TripEditor } from "./TripEditor";

const trip: TripWithStops = { id: "t1", name: "Sierra loop", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] };
const route = { geometry: [[-119.79, 36.74], [-119.12, 37.96]] as [number, number][], legs: [{ distance: 100_000, duration: 3_600 }], distance: 100_000, duration: 3_600 };
const newStop = (over: Partial<Stop>): Stop => ({
  id: "s1", tripId: "t1", order: 0, name: "Pin 1", lat: 37.5, lng: -119.5, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null, ...over,
});
const mk = (ids: string[], over: Partial<Stop> = {}) => ids.map((id, order) => newStop({ id, order, name: id.toUpperCase(), lat: 36 + order, lng: -119, ...over }));
const withStops = (stops: Stop[], over: Partial<TripWithStops> = {}): TripWithStops => ({ ...trip, ...over, stops });
const openMyTrip = () => userEvent.click(screen.getByRole("tab", { name: "My trip" }));
import { routeSignature } from "@/lib/route-signature";

const openStops = () => userEvent.click(screen.getByRole("tab", { name: "Stops" }));

beforeEach(() => {
  window.sessionStorage.clear();
  installMemoryStorage();
  vi.clearAllMocks();
  resetPlacePhotoCache();
  vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
  vi.mocked(api.locate).mockResolvedValue({ area: null });
  vi.mocked(api.directions).mockResolvedValue({ route });
  vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
});

const optimized = (stops: Stop[]): TripWithStops => ({ ...withStops(stops), routeOptimizedFor: routeSignature("2026-07-01", stops) });
const openDrawer = async () => {
  await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
  const card = await screen.findByRole("region", { name: "Selected stop" });
  await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
  return screen.findByRole("dialog", { name: "Edit A" });
};

describe("TripEditor fixes (F37 A2)", () => {
  it("N4-1: a 404 on a stop save by a removed editor keeps the drawer text and the stop, and shows the 'no longer shared' state", async () => {
    vi.mocked(api.updateStop).mockRejectedValue(Object.assign(new Error("Trip not found"), { status: 404 }));
    vi.mocked(api.getTrip).mockRejectedValue(Object.assign(new Error("Trip not found"), { status: 404 }));
    render(<TripEditor initialTrip={withStops(mk(["a", "b"]))} />);
    const dialog = await openDrawer();
    await userEvent.type(within(dialog).getByLabelText("Notes"), "my words");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByText(/no longer shared with you/).length).toBeGreaterThan(0));
    expect((within(dialog).getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("my words");
    expect(screen.getByRole("dialog", { name: "Edit A" })).toBeTruthy();
    expect(screen.queryByText(/removed from the list/)).toBeNull();
    await openStops();
    expect(screen.getByLabelText("Edit A")).toBeTruthy(); // the stop is still listed
  });

  it("N4-1: a 404 on a stop save when the trip no longer lists the stop still removes it (deleted elsewhere)", async () => {
    vi.mocked(api.updateStop).mockRejectedValue(Object.assign(new Error("Stop not found"), { status: 404 }));
    vi.mocked(api.getTrip).mockResolvedValue({ trip: withStops(mk(["b"])) });
    render(<TripEditor initialTrip={withStops(mk(["a", "b"]))} />);
    const dialog = await openDrawer();
    await userEvent.type(within(dialog).getByLabelText("Notes"), "x");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText(/deleted elsewhere/)).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: "Edit A" })).toBeNull();
  });

  it("O4-1: 'Route unavailable' has a Retry button that asks for the route again", async () => {
    vi.mocked(api.directions).mockRejectedValueOnce(new Error("Directions are unavailable")).mockResolvedValue({ route });
    render(<TripEditor initialTrip={optimized(mk(["a", "b"]))} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toBe("Route unavailable"));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/100|62|mi|km/));
    expect(vi.mocked(api.directions).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("O2-1: renaming the trip updates the browser tab title", async () => {
    vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
    render(<TripEditor initialTrip={withStops([])} />);
    await userEvent.click(screen.getByRole("button", { name: "Edit trip" }));
    const input = screen.getByLabelText("Trip name");
    await userEvent.clear(input);
    await userEvent.type(input, "Beta");
    await userEvent.click(screen.getByRole("button", { name: "Save trip" }));
    await waitFor(() => expect(document.title).toBe("Beta · Photo Op Planner"));
  });

  it("O2-2: saving a rename on a deleted trip shows one 'Trip not found' alert, not two", async () => {
    vi.mocked(api.updateTrip).mockRejectedValue(Object.assign(new Error("Trip not found"), { status: 404 }));
    vi.mocked(api.getTrip).mockRejectedValue(Object.assign(new Error("Trip not found"), { status: 404 }));
    render(<TripEditor initialTrip={withStops([])} />);
    await userEvent.click(screen.getByRole("button", { name: "Edit trip" }));
    await userEvent.type(screen.getByLabelText("Trip name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save trip" }));
    await screen.findByRole("alert");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
});
