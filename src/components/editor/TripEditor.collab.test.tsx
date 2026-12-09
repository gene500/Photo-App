// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { resetPlacePhotoCache } from "@/lib/place-photo-cache";

vi.mock("@/lib/api-client", () => ({
  api: {
    tripVersion: vi.fn(),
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
const count = (n: number) => screen.queryByText(new RegExp(`· ${n} ${n === 1 ? "stop" : "stops"}$`));


const members = [{ id: "u1", name: "Owen", email: "o@example.com", role: "owner" as const }, { id: "u2", name: "Edie", email: "e@example.com", role: "editor" as const }];

beforeEach(() => {
  window.sessionStorage.clear();
  installMemoryStorage();
  vi.clearAllMocks();
  resetPlacePhotoCache();
  vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
  vi.mocked(api.locate).mockResolvedValue({ area: null });
  vi.mocked(api.directions).mockResolvedValue({ route });
});

describe("TripEditor with other members", () => {
  it("never asks for the version on a solo trip", async () => {
    render(<TripEditor initialTrip={withStops(mk(["a", "b"]))} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(api.tripVersion).not.toHaveBeenCalled();
  });

  it("refetches quietly when the version changes and nothing is unsaved", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.tripVersion).mockResolvedValueOnce({ version: "v1" }).mockResolvedValue({ version: "v2" });
      vi.mocked(api.getTrip).mockResolvedValue({ trip: withStops(mk(["a", "b", "c"]), { members }) });
      render(<TripEditor initialTrip={withStops(mk(["a", "b"]), { members })} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
      await waitFor(() => expect(api.getTrip).toHaveBeenCalledWith("t1"));
      await waitFor(() => expect(count(3)).toBeTruthy());
      expect(screen.queryByText(/Someone else changed this trip/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the stop's updatedAt with a save and shows the 409 message, then refetches", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    vi.mocked(api.updateStop).mockRejectedValue(Object.assign(new Error("Someone else changed this stop. Reload to see it"), { status: 409 }));
    vi.mocked(api.getTrip).mockResolvedValue({ trip: withStops(mk(["a", "b", "c"])) });
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: A"));
    expect(api.updateStop).toHaveBeenCalledWith("a", { visited: true, expectedUpdatedAt: "2026-12-06T10:00:00.000Z" });
    expect((await screen.findByRole("alert")).textContent).toContain("Someone else changed this stop. Reload to see it");
    await waitFor(() => expect(count(3)).toBeTruthy());
    expect(api.updateStop).toHaveBeenCalledTimes(1);
  });

  it("takes the new updatedAt from a save, so the next save does not look stale", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    vi.mocked(api.updateStop).mockImplementation(async (id) => ({ stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:05:00.000Z" } }));
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: A"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByLabelText("Visited: A"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.updateStop).mock.calls[1]![1]).toMatchObject({ expectedUpdatedAt: "2026-12-06T10:05:00.000Z" });
  });

  it("R3-J2: a cascaded earlier stop takes the server's whole stop, not only the new version stamp", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    vi.mocked(api.updateStop).mockImplementation(async (id) => ({
      stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:05:00.000Z" },
      stops: [{ ...stamped[0]!, name: "A edited by Edie", visited: true, updatedAt: "2026-12-06T10:05:00.000Z" }],
    }));
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: B"));
    expect(await screen.findByLabelText("Visited: A edited by Edie")).toBeTruthy();
  });

  it("R5C-1: an open drawer saves with the updatedAt it was opened with, even after a cascade refreshed the list copy", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    vi.mocked(api.updateStop).mockImplementation(async (id) => ({
      stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:05:00.000Z" },
      stops: [{ ...stamped[0]!, notes: "B's notes", visited: true, updatedAt: "2026-12-06T10:05:00.000Z" }],
    }));
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    const card = await screen.findByRole("region", { name: "Selected stop" });
    await userEvent.click(within(card).getByRole("button", { name: "Open details" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit A" });
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: B")); // the cascade hands A a newer updatedAt
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1));
    vi.mocked(api.updateStop).mockClear();
    await userEvent.type(within(dialog).getByLabelText("Notes"), "mine");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateStop).mock.calls[0]![1]).toMatchObject({ notes: "mine", expectedUpdatedAt: "2026-12-06T10:00:00.000Z" });
  });

  it("R5C-3: a cascaded stop older than the local one does not roll it back", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    vi.mocked(api.updateStop).mockImplementation(async (id) => ({
      stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:05:00.000Z" },
      stops: [{ ...stamped[0]!, name: "A old", visited: true, updatedAt: "2026-12-06T09:00:00.000Z" }],
    }));
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: B"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByLabelText("Visited: A old")).toBeNull();
    expect(screen.getByLabelText("Visited: A")).toBeTruthy();
  });

  it("R6C-4: an older cascade answer is ignored for content but still brings the visited tick", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    stamped[0]!.updatedAt = "2026-12-06T10:09:00.000Z"; // A already carries a newer stamp (a move answer)
    vi.mocked(api.updateStop).mockImplementation(async (id) => ({
      stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:10:00.000Z" },
      stops: [{ ...stamped[0]!, name: "A old", visited: true, updatedAt: "2026-12-06T10:05:00.000Z" }],
    }));
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: B"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByLabelText("Visited: A") as HTMLInputElement).checked).toBe(true));
    expect(screen.queryByLabelText("Visited: A old")).toBeNull();
  });

  it("R5C-3: a cascade does not move back a stop whose move is still saving", async () => {
    const stamped = mk(["a", "b"]).map((s) => ({ ...s, updatedAt: "2026-12-06T10:00:00.000Z" }));
    let finishMove: (v: { stop: Stop }) => void = () => {};
    vi.mocked(api.updateStop).mockImplementation(((id: string, patch: { lat?: number }) => {
      if (patch.lat !== undefined) return new Promise((r) => { finishMove = r as typeof finishMove; });
      return Promise.resolve({
        stop: { ...stamped.find((s) => s.id === id)!, visited: true, updatedAt: "2026-12-06T10:06:00.000Z" },
        stops: [{ ...stamped[0]!, visited: true, updatedAt: "2026-12-06T10:07:00.000Z" }],
      });
    }) as never);
    render(<TripEditor initialTrip={withStops(stamped)} />);
    await userEvent.click(screen.getByRole("button", { name: "drag first marker" }));
    expect(screen.getByTestId("first-stop").textContent).toBe("38,-118");
    await openMyTrip();
    await userEvent.click(screen.getByLabelText("Visited: B"));
    await waitFor(() => expect(api.updateStop).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("first-stop").textContent).toBe("38,-118");
    await act(async () => { finishMove({ stop: { ...stamped[0]!, lat: 38, lng: -118, updatedAt: "2026-12-06T10:08:00.000Z" } }); });
  });

  it("explains a refused reorder in plain words", async () => {
    vi.mocked(api.reorderStops).mockRejectedValue(Object.assign(new Error("x"), { status: 409 }));
    vi.mocked(api.getTrip).mockResolvedValue({ trip: withStops(mk(["a", "b", "c"])) });
    render(<TripEditor initialTrip={withStops(mk(["a", "b"]))} />);
    await userEvent.click(screen.getByRole("button", { name: "reorder" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Someone else added or removed a stop");
  });
});
