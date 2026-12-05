// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { resetPlacePhotoCache } from "@/lib/place-photo-cache";

// Render-count probe: formatPhotoCount is called for every card each time the suggestions panel renders (the map is mocked).
const probe = vi.hoisted(() => ({ cards: 0, highlighted: [] as (string | null | undefined)[] }));
vi.mock("@/lib/format", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/format")>();
  return { ...actual, formatPhotoCount: (n: Parameters<typeof actual.formatPhotoCount>[0]) => { probe.cards++; return actual.formatPhotoCount(n); } };
});
vi.mock("@/lib/api-client", () => ({
  api: {
    directions: vi.fn(), addStop: vi.fn(), suggestions: vi.fn(), reorderStops: vi.fn(), resolveAccess: vi.fn(),
    updateStop: vi.fn(), uploadPhoto: vi.fn(), deleteStop: vi.fn(), updateTrip: vi.fn(), reverseGeocode: vi.fn(), suggestionPopularity: vi.fn(async () => ({ counts: [], notable: [] })), placePhoto: vi.fn(async () => ({ photo: null })), geocode: vi.fn(), optimizeOrder: vi.fn(), locate: vi.fn(async () => ({ area: null })), weather: vi.fn(), weatherBatch: vi.fn(async () => ({ forecasts: [] })),
  },
}));
vi.mock("./MapView", () => ({
  MapView: (p: import("./map-types").MapViewProps) => {
    probe.highlighted.push(p.highlightedSuggestionId);
    return <button type="button" onClick={() => p.stops[0] && p.onStopClick(p.stops[0].id)}>click first marker</button>;
  },
}));
vi.mock("./SearchBar", () => ({ SearchBar: () => null }));
vi.mock("@/lib/use-hike", () => ({ useHike: () => null, useHikes: () => new Map() }));
import { api } from "@/lib/api-client";
import type { Stop } from "@/lib/types";
import { TripEditor } from "./TripEditor";

const mk = (id: string, order: number, lat: number, lng: number): Stop => ({
  id, tripId: "t1", order, name: `Stop ${id}`, lat, lng, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null,
});
const trip = { id: "t1", name: "Sierra loop", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [mk("a", 0, 36.74, -119.79), mk("b", 1, 37.96, -119.12)] };
const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("TripEditor suggestions panel", () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.sessionStorage.clear();
    installMemoryStorage();
    vi.clearAllMocks();
    resetPlacePhotoCache();
    probe.highlighted.length = 0;
    vi.mocked(api.suggestions).mockResolvedValue({ suggestions: [{ osmId: "n1", name: "Overlook", kind: "viewpoint", lat: 37.2, lng: -119.4 }] } as never);
    vi.mocked(api.directions).mockResolvedValue({ route: { geometry: [[-119.79, 36.74], [-119.12, 37.96]], legs: [], distance: 1, duration: 1 } });
  });

  it("is not re-rendered by hovering a card or by unrelated editor state, and its buttons still use the newest state", async () => {
    render(<TripEditor initialTrip={trip} />);
    await settle(1000);
    await userEvent.click(screen.getByRole("tab", { name: /Suggestions/ }));
    await userEvent.click(screen.getByRole("button", { name: "Find photo spots" }));
    await settle(5000);
    const card = screen.getByTestId("suggestion-card");
    await userEvent.click(screen.getByRole("button", { name: "click first marker" }));
    await settle(1000);
    const before = probe.cards;
    expect(before).toBeGreaterThan(0);
    // Keyboard focus is mocked away: only the editor's own highlight state changes.
    vi.spyOn(card, "matches").mockReturnValue(false);
    act(() => { fireEvent.focus(card); });
    expect(probe.highlighted.at(-1)).toBe("n1");
    act(() => { fireEvent.blur(card); });
    expect(probe.highlighted.at(-1)).toBeNull();
    expect(probe.cards).toBe(before);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss Overlook" }));
    expect(screen.queryByTestId("suggestion-card")).toBeNull();
  });
});
