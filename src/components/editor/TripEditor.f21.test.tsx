// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { resetPlacePhotoCache } from "@/lib/place-photo-cache";

vi.mock("@/lib/api-client", () => ({
  api: {
    directions: vi.fn(), addStop: vi.fn(), suggestions: vi.fn(), reorderStops: vi.fn(), resolveAccess: vi.fn(),
    updateStop: vi.fn(), uploadPhoto: vi.fn(), deleteStop: vi.fn(), updateTrip: vi.fn(), reverseGeocode: vi.fn(), suggestionPopularity: vi.fn(), placePhoto: vi.fn(async () => ({ photo: null })), geocode: vi.fn(), optimizeOrder: vi.fn(), getTrip: vi.fn(), locate: vi.fn(async () => ({ area: null })),
  },
}));
const mapProps = vi.hoisted(() => ({ last: null as import("./map-types").MapViewProps | null }));
vi.mock("./MapView", () => ({
  MapView: (p: import("./map-types").MapViewProps) => (mapProps.last = p, (
    <>
      <button type="button" onClick={() => p.onMapClick({ lat: 37.5, lng: -119.5 })}>drop pin</button>
      <button type="button" onClick={() => p.onStopClick(p.stops[0]!.id)}>first marker</button>
    </>
  )),
}));
vi.mock("./SearchBar", () => ({ SearchBar: () => <div /> }));
// Drag gestures can't be simulated in jsdom: a button calls the same onReorder a drag-end would.
vi.mock("./StopList", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./StopList")>();
  type Props = Parameters<typeof actual.StopList>[0];
  function StopList(props: Props) {
    const ids = props.stops.map((s) => s.id);
    const last = ids[ids.length - 1]!;
    return (
      <>
        <button type="button" onClick={() => props.onReorder([ids[0]!, last, ...ids.slice(1, -1)], last)}>user move</button>
        <button type="button" onClick={() => props.onReorder([...ids].reverse(), ids[0])}>user reverse</button>
        <actual.StopList {...props} />
      </>
    );
  }
  return { ...actual, StopList };
});
vi.mock("@/lib/itinerary-download", () => ({
  createItineraryPdf: vi.fn(), loadWeatherLines: vi.fn(), saveBlob: vi.fn(), mapTokenFromEnv: vi.fn(() => null),
}));
import { api } from "@/lib/api-client";
import { routeSignature } from "@/lib/route-signature";
import type { Stop, TripWithStops } from "@/lib/types";
import { TripEditor } from "./TripEditor";

const trip: TripWithStops = { id: "t1", name: "Sierra loop", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] };
const route = { geometry: [[-119.79, 36.74], [-119.12, 37.96]] as [number, number][], legs: [{ distance: 100_000, duration: 3_600 }], distance: 100_000, duration: 3_600 };
const mk = (id: string, order: number, over: Partial<Stop> = {}): Stop => ({
  id, tripId: "t1", order, name: id.toUpperCase(), lat: 36 + order, lng: -119, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: "2026-01-01T00:00:00.000Z", ...over,
});
const four = [mk("a", 0), mk("b", 1), mk("c", 2), mk("d", 3)];
const WAIT = { timeout: 4000 };
const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const netError = () => Object.assign(new Error("You're offline or the server can't be reached. Try again."), { status: 0 });
const ordered = (list: Stop[], ids: string[]) => ids.map((id, order) => ({ ...list.find((s) => s.id === id)!, order }));
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function serverUpdate(list: Stop[]) {
  const rows = list.map((x) => ({ ...x }));
  return async (id: string, patch: Partial<Stop>) => {
    const at = rows.findIndex((x) => x.id === id);
    Object.assign(rows[at]!, patch);
    return { stop: { ...rows[at]! } };
  };
}
const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const openMyTrip = () => userEvent.click(screen.getByRole("tab", { name: "My trip" }));
const openStops = () => userEvent.click(screen.getByRole("tab", { name: "Stops" }));
const tick = async (name: string) => { await openMyTrip(); await userEvent.click(screen.getByLabelText(`Visited: ${name}`)); };
const order = () => screen.getAllByTestId("trip-row").map((r) => within(r).getByRole("button", { name: /^\d+\./ }).textContent!.slice(-1)).join("");
const checked = (name: string) => (screen.getByLabelText(`Visited: ${name}`) as HTMLInputElement).checked;
const optimizeButton = () => screen.getByRole("button", { name: "Optimize route" });
const savedOptimized = () => vi.mocked(api.updateTrip).mock.calls.filter(([, p]) => !!(p as { routeOptimizedFor?: string | null }).routeOptimizedFor);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  installMemoryStorage();
  vi.resetAllMocks();
  resetPlacePhotoCache();
  vi.mocked(api.placePhoto).mockResolvedValue({ photo: null });
  vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [] });
  vi.mocked(api.locate).mockResolvedValue({ area: null });
  vi.mocked(api.directions).mockResolvedValue({ route });
  vi.mocked(api.reverseGeocode).mockResolvedValue({ place: { name: "Tunnel View", lat: 37.5, lng: -119.5 } });
  vi.mocked(api.updateTrip).mockImplementation(async (_id, patch) => ({ trip: { ...trip, ...patch } as never }));
  vi.mocked(api.updateStop).mockImplementation(serverUpdate(four));
  vi.mocked(api.reorderStops).mockImplementation(async (_t, ids) => ({ stops: ordered(four, ids) }));
  vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 3, 2, 1], departAt: null, misses: [] });
  vi.mocked(api.getTrip).mockRejectedValue(netError());
});
afterEach(() => { vi.useRealTimers(); Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true }); });

const editor = (stops: Stop[] = four) => render(<TripEditor initialTrip={{ ...trip, stops }} />);

describe("F21-33: a manual reorder wins over the quiet re-plan", () => {
  it("cancels the pending run", async () => {
    editor();
    await tick("A");
    await waitFor(() => expect(checked("A")).toBe(true));
    await openStops();
    await click("user move");
    await settle(2000);
    expect(api.optimizeOrder).not.toHaveBeenCalled();
    await openMyTrip();
    expect(order()).toBe("ADBC");
  });

  it("cancels the run queued while offline", async () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    editor();
    await tick("A");
    await settle(1000);
    await openStops();
    await click("user move");
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    act(() => { window.dispatchEvent(new Event("online")); });
    await settle(2000);
    expect(api.optimizeOrder).not.toHaveBeenCalled();
  });

  it("drops a run that is still waiting for parking lots", async () => {
    const lot = deferred<{ stop: Stop }>();
    const pendingLot = four.map((s) => (s.id === "d" ? { ...s, accessResolvedAt: null } : s));
    vi.mocked(api.resolveAccess).mockReturnValue(lot.promise);
    editor(pendingLot);
    await tick("A");
    await settle(1000); // the run has started and is waiting
    expect(api.optimizeOrder).not.toHaveBeenCalled();
    await openStops();
    await click("user move");
    await act(async () => lot.resolve({ stop: { ...pendingLot[3]!, accessResolvedAt: "2026-01-01T00:00:00.000Z" } }));
    await settle(2000);
    expect(api.optimizeOrder).not.toHaveBeenCalled();
  });

  it("drops the answer of a run in flight", async () => {
    const answer = deferred<{ order: number[] }>();
    vi.mocked(api.optimizeOrder).mockReturnValueOnce(answer.promise);
    editor();
    await tick("A");
    await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalledTimes(1), WAIT);
    await openStops();
    await click("user move");
    await act(async () => answer.resolve({ order: [0, 1, 3, 2] }));
    await settle(2000);
    expect(api.reorderStops).toHaveBeenCalledTimes(1); // only the user's
    expect(savedOptimized()).toHaveLength(0);
    await openMyTrip();
    expect(order()).toBe("ADBC");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("while the quiet order save is in flight, sends the user's order after it and drops the rest of the quiet run", async () => {
    const quietSave = deferred<{ stops: Stop[] }>();
    vi.mocked(api.reorderStops).mockReturnValueOnce(quietSave.promise);
    editor();
    await tick("A");
    await waitFor(() => expect(api.reorderStops).toHaveBeenCalledTimes(1), WAIT);
    await openStops();
    await click("user reverse");
    await settle(100);
    expect(api.reorderStops).toHaveBeenCalledTimes(1); // held until the quiet save has landed
    await act(async () => quietSave.resolve({ stops: ordered(four, ["a", "d", "c", "b"]) }));
    await waitFor(() => expect(api.reorderStops).toHaveBeenCalledTimes(2));
    await settle(2000);
    expect(savedOptimized()).toHaveLength(0);
    await openMyTrip();
    // A is visited, so it stays first; the rest are reversed from the order on screen when dragged (A D C B).
    expect(order()).toBe("ABCD");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("does not arm a run for a tick whose save answers after the reorder", async () => {
    const save = deferred<{ stop: Stop }>();
    vi.mocked(api.updateStop).mockReturnValueOnce(save.promise);
    editor();
    await tick("A");
    await openStops();
    await click("user move");
    await act(async () => save.resolve({ stop: { ...four[0]!, visited: true } }));
    await settle(2000);
    expect(api.optimizeOrder).not.toHaveBeenCalled();
  });

  it("still re-plans for a tick made after the reorder", async () => {
    editor();
    await click("user move");
    await tick("A");
    await waitFor(() => expect(api.optimizeOrder).toHaveBeenCalledTimes(1), WAIT);
  });
});

describe("F21-34: Optimize while Undo is saving", () => {
  it("is disabled, so it cannot re-optimize over the undo", async () => {
    editor();
    await openMyTrip();
    await userEvent.click(optimizeButton());
    const undo = await screen.findByRole("button", { name: "Undo" });
    const save = deferred<{ stops: Stop[] }>();
    vi.mocked(api.reorderStops).mockReturnValueOnce(save.promise);
    await userEvent.click(undo);
    expect(optimizeButton().getAttribute("aria-disabled")).toBe("true");
    await userEvent.keyboard("{Enter}"); // focus moved to Optimize
    await userEvent.click(optimizeButton());
    await settle(200);
    await act(async () => save.resolve({ stops: four }));
    await settle(200);
    expect(api.optimizeOrder).toHaveBeenCalledTimes(1);
    expect(optimizeButton().getAttribute("aria-disabled")).toBeNull();
  });
});

describe("F21-36: failed reorders with the server unreachable", () => {
  it("goes back to the last saved order, not to the first failed move", async () => {
    const first = deferred<{ stops: Stop[] }>();
    const second = deferred<{ stops: Stop[] }>();
    vi.mocked(api.reorderStops).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    editor();
    await click("user move");
    await click("user reverse");
    await act(async () => first.reject(netError()));
    await act(async () => second.reject(netError()));
    await settle(100);
    await openMyTrip();
    expect(order()).toBe("ABCD");
  });

  it("goes back to the order of the last save that succeeded", async () => {
    const second = deferred<{ stops: Stop[] }>();
    const third = deferred<{ stops: Stop[] }>();
    editor();
    await click("user move"); // saved: A D B C
    await settle(50);
    vi.mocked(api.reorderStops).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    await click("user reverse");
    await click("user move");
    await act(async () => second.reject(netError()));
    await act(async () => third.reject(netError()));
    await settle(100);
    await openMyTrip();
    expect(order()).toBe("ADBC");
  });
});

describe("F21-37: a save whose answer is lost", () => {
  const ticked = { ...trip, stops: four.map((s) => (s.id === "a" ? { ...s, visited: true } : s)) };

  it("re-reads the trip after a visited tick fails on the network", async () => {
    vi.mocked(api.updateStop).mockRejectedValue(netError());
    vi.mocked(api.getTrip).mockResolvedValue({ trip: ticked });
    editor();
    await tick("A");
    await waitFor(() => expect(checked("A")).toBe(true));
  });

  it("re-reads when the connection comes back if the first re-read failed too", async () => {
    vi.mocked(api.updateStop).mockRejectedValue(netError());
    editor();
    await tick("A");
    await waitFor(() => expect(api.getTrip).toHaveBeenCalledTimes(1));
    await settle(500);
    expect(api.getTrip).toHaveBeenCalledTimes(1); // no retry loop while unreachable
    vi.mocked(api.getTrip).mockResolvedValue({ trip: ticked });
    act(() => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(checked("A")).toBe(true));
  });

  const added = mk("e", 4, { name: "Tunnel View", lat: 37.5, lng: -119.5 });

  it("shows a stop whose add answer was lost, and Add stop again does not duplicate it", async () => {
    vi.mocked(api.addStop).mockRejectedValue(netError());
    vi.mocked(api.getTrip).mockResolvedValue({ trip: { ...trip, stops: [...four, added] } });
    editor();
    await click("drop pin");
    await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
    await waitFor(() => expect(screen.getByText(/· 5 stops$/)).toBeTruthy());
    await click("Add stop");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add stop" })).toBeNull());
    expect(api.addStop).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/· 5 stops$/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("checks for the stop before a retry adds it", async () => {
    vi.mocked(api.addStop).mockRejectedValue(netError());
    editor();
    await click("drop pin");
    await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
    await waitFor(() => expect(api.getTrip).toHaveBeenCalled());
    await settle(100);
    await click("Add stop"); // still unreachable: nothing is sent
    await settle(100);
    expect(api.addStop).toHaveBeenCalledTimes(1);
    vi.mocked(api.getTrip).mockResolvedValue({ trip: { ...trip, stops: [...four, added] } });
    await click("Add stop");
    await waitFor(() => expect(screen.getByText(/· 5 stops$/)).toBeTruthy());
    expect(api.addStop).toHaveBeenCalledTimes(1);
  });

  it("adds on retry when the re-read shows the stop never arrived", async () => {
    vi.mocked(api.addStop).mockRejectedValueOnce(netError()).mockResolvedValueOnce({ stop: added });
    vi.mocked(api.getTrip).mockResolvedValue({ trip: { ...trip, stops: four } });
    editor();
    await click("drop pin");
    await userEvent.click(await screen.findByRole("button", { name: "Add stop" }));
    await waitFor(() => expect(api.getTrip).toHaveBeenCalled());
    await click("Add stop");
    await waitFor(() => expect(screen.getByText(/· 5 stops$/)).toBeTruthy());
    expect(api.addStop).toHaveBeenCalledTimes(2);
  });
});

describe("F21-38: announcing a reorder from a stale tab", () => {
  it("says the position the server saved", async () => {
    // Another tab ticked C, so the server keeps it first and D lands third.
    vi.mocked(api.reorderStops).mockResolvedValue({ stops: ordered(four, ["c", "a", "d", "b"]) });
    editor();
    await click("user move");
    await waitFor(() => expect(screen.getByTestId("announcer").textContent).toBe("Moved D to position 3 of 4."));
  });
});

describe("F21-39: Undo that fails to save", () => {
  async function optimizeThenFailUndo() {
    editor();
    await openMyTrip();
    await userEvent.click(optimizeButton());
    await screen.findByRole("button", { name: "Undo" });
    vi.mocked(api.updateTrip).mockRejectedValueOnce(Object.assign(new Error("The server had a problem."), { status: 500 }));
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByRole("alert");
    await settle(100);
  }

  it("does not claim success, says what failed and keeps Undo for a retry", async () => {
    await optimizeThenFailUndo();
    expect(screen.getByRole("alert").textContent).toMatch(/Press Undo to try again/);
    expect(screen.getByTestId("announcer").textContent).not.toContain("Optimize undone");
    const before = vi.mocked(api.updateTrip).mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByTestId("announcer").textContent).toContain("Optimize undone"));
    expect(vi.mocked(api.updateTrip).mock.calls.length).toBe(before + 1);
    expect(vi.mocked(api.updateTrip).mock.calls.at(-1)![1]).toMatchObject({ routeOptimizedFor: null });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(order()).toBe("ABCD");
  });

  it("restores a start time the optimizer moved when Undo is retried", async () => {
    vi.mocked(api.optimizeOrder).mockResolvedValue({ order: [0, 3, 2, 1], departAt: "2026-07-01T20:00:00.000Z", misses: [] });
    await optimizeThenFailUndo();
    expect(screen.getByRole("alert").textContent).toMatch(/departure time/);
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(vi.mocked(api.updateTrip).mock.calls.at(-1)![1]).toMatchObject({ departAt: null }));
  });

  it("keyboard Undo swap keeps focus in the panel", async () => {
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "n1", name: "Other view", lat: 40, lng: -118, kind: "viewpoint", popularity: null } as never] });
    editor();
    await openMyTrip();
    await userEvent.click(screen.getByRole("button", { name: /^2\./ }));
    await click("Find alternatives");
    await userEvent.click(await screen.findByRole("button", { name: "Swap in Other view" }));
    const undo = await screen.findByRole("button", { name: "Undo swap" });
    undo.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo swap" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: "My trip" })));
  });
});

describe("F21-57: the stop card on a short screen", () => {
  it("is held between the search bar and the bottom of the map", async () => {
    editor();
    await click("first marker");
    const wrapper = screen.getByRole("region", { name: "Selected stop" }).parentElement!;
    expect(wrapper.className.split(" ")).toEqual(expect.arrayContaining(["flex", "min-h-24", "flex-col"]));
    expect(wrapper.parentElement!.className.split(" ")).toEqual(expect.arrayContaining(["bottom-3", "flex", "flex-col", "gap-2"]));
  });
});

describe("F21-51: results are announced", () => {
  const announcer = () => screen.getByTestId("announcer").textContent ?? "";
  const spot = { osmId: "n1", name: "Other view", lat: 40, lng: -118, kind: "viewpoint", popularity: null } as never;
  async function findSpots() {
    // An optimized trip, so there is a route to search along.
    render(<TripEditor initialTrip={{ ...trip, stops: four, routeOptimizedFor: routeSignature(trip.plannedDate, four) }} />);
    await openMyTrip();
    await waitFor(() => expect(screen.getByTestId("route-status").textContent).toMatch(/\d mi\b/), WAIT);
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await click("Find photo spots");
  }

  it("says how many photo spots Find photo spots found", async () => {
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [spot] });
    await findSpots();
    await waitFor(() => expect(announcer()).toBe("1 photo spot suggestion found."), WAIT);
  });

  it("says so when Find photo spots finds nothing new", async () => {
    await findSpots();
    await waitFor(() => expect(announcer()).toBe("No more suggestions along this route."), WAIT);
  });

  it("says a stop card opened from its map marker, again when the marker is pressed again", async () => {
    editor();
    await click("first marker");
    expect(announcer().trim()).toBe("Showing A. Its card is open.");
    const first = announcer();
    await click("first marker");
    expect(announcer().trim()).toBe("Showing A. Its card is open.");
    expect(announcer()).not.toBe(first); // a changed string is what gets read again
  });

  it("announces a swap once, in the page announcer", async () => {
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [spot] });
    editor();
    await openMyTrip();
    await userEvent.click(screen.getByRole("button", { name: /^2\./ }));
    await click("Find alternatives");
    await userEvent.click(await screen.findByRole("button", { name: "Swap in Other view" }));
    const note = await screen.findByTestId("swap-note");
    expect(announcer()).toBe("Swapped B for Other view. Undo swap is available.");
    expect(note.getAttribute("role")).toBeNull(); // a status that appears already filled is often not read
  });
});

describe("F21-65: where map notices go", () => {
  it("gives the map a place in the top card column, under the search field", async () => {
    editor();
    await click("first marker");
    const slot = mapProps.last!.noticeSlot!;
    const card = screen.getByRole("region", { name: "Selected stop" }).parentElement!;
    expect(slot.parentElement).toBe(card.parentElement);
    // F23: the slot clears the Mapbox logo like the cards do (5.5rem), not just the 3rem map controls.
    const column = [...slot.parentElement!.children];
    expect(column.indexOf(slot)).toBe(0 + 1); // right after the search field's wrapper
    expect(column.indexOf(slot)).toBeLessThan(column.indexOf(card));
    expect(slot.className.split(" ")).toEqual(expect.arrayContaining(["mr-[5.5rem]", "lg:mr-0", "empty:hidden"]));
  });
});
