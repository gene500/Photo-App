// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api-client";
import { createItineraryPdf, loadWeatherLines } from "@/lib/itinerary-download";
import { saveBlob } from "@/lib/save-blob";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import { SETTINGS_KEY } from "@/lib/settings";
import type { PublicTrip } from "@/lib/types";
import { SharedTripView } from "./SharedTripView";

const estimateSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/straight-line", async (orig) => {
  const actual = await orig<typeof import("@/lib/straight-line")>();
  return { ...actual, estimateLegDurations: (...a: Parameters<typeof actual.estimateLegDurations>) => { estimateSpy(...a); return actual.estimateLegDurations(...a); } };
});
vi.mock("@/lib/save-blob", () => ({ saveBlob: vi.fn() }));
vi.mock("@/lib/itinerary-download", () => ({
  createItineraryPdf: vi.fn(),
  loadWeatherLines: vi.fn(),
  mapTokenFromEnv: vi.fn(() => null),
}));

const stop = (order: number, name: string, extra: Partial<PublicTrip["stops"][number]> = {}): PublicTrip["stops"][number] => ({
  order, name, lat: 36 + order * 0.3, lng: -120, source: "manual", lightPref: "any", dwellMinutes: 30,
  shotNotes: null, shotChecklist: [], priority: "normal", access: null, ...extra,
});

const trip: PublicTrip = {
  name: "Coast run",
  plannedDate: "2026-07-01",
  departAt: null,
  stops: [
    stop(0, "First view", { ...({ notes: "Park by the gate" } as object) }),
    stop(1, "Second view", { shotNotes: "Use a polarizer", shotChecklist: [{ text: "Wide shot", done: true }, { text: "Detail", done: false }], lightPref: "sunset" }),
  ],
};

describe("SharedTripView map allowance", () => {
  it("still lists the stops when the map is not allowed", () => {
    render(<SharedTripView trip={trip} mapAllowed={false} />);
    expect(screen.getAllByTestId("shared-stop")).toHaveLength(2);
  });
});

describe("SharedTripView", () => {
  // The map code can arrive late and replace the preview: focus inside it moves to the page instead of being lost.
  it("has a main area that can take focus (F21-67)", () => {
    render(<SharedTripView trip={trip} />);
    screen.getByRole("main").focus();
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("estimates the fallback drive times between the parking lots (like the editor), not the stops", () => {
    estimateSpy.mockClear();
    const t = { ...trip, stops: [
      stop(0, "A", { lat: 36, lng: -120, access: { lat: 36.5, lng: -120.5, name: "Lot A", walkMeters: 800 } }),
      stop(1, "B", { lat: 36.3, lng: -120 }),
    ] };
    render(<SharedTripView trip={t} />);
    expect(estimateSpy).toHaveBeenCalled();
    expect(estimateSpy.mock.calls[0]![0]).toEqual([{ lat: 36.5, lng: -120.5 }, { lat: 36.3, lng: -120 }]);
  });

  it("shows the trip read-only: name, numbered stops and shot list but never private notes, a pin per stop", () => {
    render(<SharedTripView trip={trip} />);
    expect(screen.getByRole("heading", { name: "Coast run" })).toBeTruthy();
    expect(screen.getByText(/view only/i)).toBeTruthy();
    const rows = screen.getAllByTestId("shared-stop");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("First view");
    expect(document.body.textContent).not.toContain("Park by the gate");
    expect(rows[1]!.textContent).toContain("Use a polarizer");
    expect(rows[1]!.textContent).toContain("Wide shot");
    expect(screen.getByRole("button", { name: "Stop 2: Second view" })).toBeTruthy();
    expect(screen.getByText("Best at sunset")).toBeTruthy();
  });

  it("tells viewers where to park, without private data", () => {
    const t = { ...trip, stops: [stop(0, "Overlook", { access: { lat: 36, lng: -120, name: "North lot", walkMeters: null } }), stop(1, "Beach", { access: { lat: 36, lng: -120, name: null, walkMeters: null } }), stop(2, "Plain")] };
    render(<SharedTripView trip={t} />);
    const rows = screen.getAllByTestId("shared-stop").map((r) => r.textContent ?? "");
    expect(rows[0]).toContain("Park at North lot");
    expect(rows[1]).toContain("Park at the parking lot");
    expect(rows[2]).not.toContain("Park at");
  });

  it("a road end reads like a lot, with a straight-line note when it has no trail", () => {
    const t = { ...trip, stops: [stop(0, "Arch", { access: { lat: 36, lng: -120, name: "Road end", walkMeters: 1070, kind: "road-end", trail: [[-120, 36], [-120.01, 36.01]] } }), stop(1, "Dune", { access: { lat: 36, lng: -120, name: "Road end", walkMeters: 1070, kind: "road-end", trail: null } })] };
    render(<SharedTripView trip={t} />);
    const rows = screen.getAllByTestId("shared-park").map((r) => r.textContent);
    expect(rows[0]).toMatch(/^Park at Road end( ~\d{1,2}:\d{2} [AP]M)?, walk 0\.7 mi \(~20 min\) to Arch$/);
    expect(rows[1]).toMatch(/^Park at Road end( ~\d{1,2}:\d{2} [AP]M)?, walk at least 0\.7 mi \(~20 min\) to Dune \(straight line, no mapped trail\)$/);
  });

  it("a stop with no known walking route says so, draws no line to it and passes none to the PDF (T20.02-2)", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    const t = { ...trip, stops: [stop(0, "Arch"), stop(1, "Dune", { access: { lat: 36, lng: -120, name: "Nearest road", walkMeters: null, kind: "road-end", trail: null } })] };
    render(<SharedTripView trip={t} />);
    expect(screen.getByTestId("shared-park").textContent).toBe("Park at Nearest road. No known walking route to Dune, so no walk time is included");
    expect(screen.queryAllByTestId("access-trail")).toHaveLength(0);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const arg = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0];
    expect(arg.trails).toEqual([]);
    expect(arg.input.stops[1]!.parkLine).toBe(screen.getByTestId("shared-park").textContent);
  });

  it("says in plain words when a map-image limit left a visitor's PDF with the drawn map (T21 L5)", async () => {
    vi.mocked(createItineraryPdf).mockImplementationOnce(async (a) => { a.onMapLimit?.(); return new Blob(["x"]); });
    render(<SharedTripView trip={trip} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const save = await screen.findByRole("button", { name: "Download" });
    expect(save.closest('[role="alertdialog"]')!.textContent).toContain("The PDF uses a simple drawn map instead of the Mapbox map, because a limit on map images has been reached.");
  });

  it("draws the trail on the share map, passes the trails to the PDF and the road-end park line, and never resolves access", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    const resolve = vi.spyOn(api, "resolveAccess");
    const mk = (trail: [number, number][] | null) => ({ lat: 36, lng: -120, name: "Road end", walkMeters: 1070, kind: "road-end" as const, trail });
    const t = { ...trip, stops: [stop(0, "Arch", { access: mk([[-120.01, 36.01], [-120, 36]]) }), stop(1, "Dune", { access: mk(null) })] };
    render(<SharedTripView trip={t} />);
    const lines = screen.getAllByTestId("access-trail");
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.getAttribute("data-mapped"))).toEqual(["true", "false"]);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const arg = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0];
    expect(arg.trails).toHaveLength(2);
    expect(arg.input.stops[1]!.parkLine).toMatch(/to Dune \(straight line, no mapped trail\)$/);
    expect(arg.input.stops[1]!.parkLine).toBe(screen.getAllByTestId("shared-park")[1]!.textContent);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("says how far to walk, in the viewer's distance unit, on screen and in the PDF input", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    const t = { ...trip, stops: [stop(0, "Overlook", { access: { lat: 36, lng: -120, name: "North lot", walkMeters: 1930 } }), stop(1, "Beach", { access: { lat: 36, lng: -120, name: null, walkMeters: 640 } })] };
    render(<SharedTripView trip={t} />);
    const rows = screen.getAllByTestId("shared-park").map((r) => r.textContent);
    // default unit is miles; the park time is the lot arrival (the subject arrival is a walk later)
    expect(rows[0]).toMatch(/^Park at North lot( ~\d{1,2}:\d{2} [AP]M)?, walk 1\.2 mi \(~30 min\) to Overlook$/);
    expect(rows[1]).toMatch(/^Park at the parking lot( ~\d{1,2}:\d{2} [AP]M)?, walk 0\.4 mi \(~10 min\) to Beach$/);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const stops = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].input.stops;
    expect(stops[0]!.parkLine).toMatch(/^Park at North lot( ~\d{1,2}:\d{2} [AP]M)?, walk 1\.2 mi \(~30 min\) to Overlook$/);
  });

  it("lets a long unbroken lot name wrap instead of widening the page", () => {
    const t = { ...trip, stops: [stop(0, "Overlook", { access: { lat: 36, lng: -120, name: "W".repeat(120), walkMeters: null } })] };
    render(<SharedTripView trip={t} />);
    expect(screen.getByTestId("shared-park").className).toMatch(/break-words/);
  });

  it("puts the parking line in the PDF input", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    const t = { ...trip, stops: [stop(0, "Overlook", { access: { lat: 36, lng: -120, name: "North lot", walkMeters: null } }), stop(1, "Plain")] };
    render(<SharedTripView trip={t} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const stops = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].input.stops;
    expect(stops[0]!.parkLine).toBe("Park at North lot");
    expect(stops[1]!.parkLine).toBeNull();
  });

  it("labels High and Must-have stops but not Normal ones", () => {
    const t = { ...trip, stops: [stop(0, "A", { lightPref: "sunset", priority: "must" }), stop(1, "B", { lightPref: "sunset", priority: "high" }), stop(2, "C", { lightPref: "sunset" })] };
    render(<SharedTripView trip={t} />);
    const rows = screen.getAllByTestId("shared-stop").map((r) => r.textContent ?? "");
    expect(rows[0]).toContain("Must-have");
    expect(rows[1]).toContain("High priority");
    expect(rows[2]).not.toMatch(/Must-have|High priority/);
  });

  it("drops the straight-line caveat when a real driving route is supplied", () => {
    const route = { geometry: [[-120, 36.3], [-120, 36.6]] as [number, number][], legs: [{ distance: 40000, duration: 2400 }], distance: 40000, duration: 2400 };
    const { rerender } = render(<SharedTripView trip={trip} />);
    expect(screen.getByText(/straight-line distances/i)).toBeTruthy();
    rerender(<SharedTripView trip={trip} route={route} />);
    expect(screen.queryByText(/straight-line distances/i)).toBeNull();
  });

  it("offers no editing controls and renders no images", () => {
    const { container } = render(<SharedTripView trip={trip} />);
    expect(container.querySelector("input, textarea, img")).toBeNull();
    for (const label of [/delete/i, /add stop/i, /visited/i, /edit/i, /share/i]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
  });

  it("handles a trip with no stops", () => {
    render(<SharedTripView trip={{ ...trip, stops: [] }} />);
    expect(screen.getByText("No stops yet.")).toBeTruthy();
  });
});

describe("SharedTripView with saved settings", () => {
  it("honours the 24-hour clock without needing an account", async () => {
    installMemoryStorage().setItem(SETTINGS_KEY, JSON.stringify({ timeFormat: "24h" }));
    vi.resetModules();
    const { SettingsProvider } = await import("@/components/settings/SettingsProvider");
    const { SharedTripView: View } = await import("./SharedTripView");
    render(<SettingsProvider><View trip={{ ...trip, departAt: "2026-07-01T14:05:00Z" }} /></SettingsProvider>);
    expect(screen.getAllByTestId("shared-time").every((el) => !/[AP]M/.test(el.textContent ?? ""))).toBe(true);
    expect(document.body.textContent).not.toMatch(/Starts \d{1,2}:\d{2} [AP]M/);
  });
});

describe("SharedTripView Download PDF", () => {
  beforeEach(() => {
    vi.mocked(createItineraryPdf).mockReset();
    vi.mocked(saveBlob).mockReset();
    vi.mocked(loadWeatherLines).mockReset();
  });

  it("is not offered with 0 or 1 stops", () => {
    const { rerender } = render(<SharedTripView trip={{ ...trip, stops: [] }} />);
    expect(screen.queryByRole("button", { name: "Download PDF" })).toBeNull();
    rerender(<SharedTripView trip={{ ...trip, stops: [stop(0, "Only")] }} />);
    expect(screen.queryByRole("button", { name: "Download PDF" })).toBeNull();
  });

  it("is hidden when printed, like the map links", async () => {
    render(<SharedTripView trip={trip} />);
    expect((await screen.findByRole("button", { name: "Download PDF" })).className).toContain("print:hidden");
    const links = screen.queryByTestId("open-in-maps");
    if (links) expect(links.className).toContain("print:hidden");
  });

  it("builds the PDF without weather and saves it", async () => {
    const blob = new Blob(["x"]);
    vi.mocked(createItineraryPdf).mockResolvedValue(blob);
    const route = { geometry: [[-120, 36.3], [-120, 36.6]] as [number, number][], legs: [{ distance: 40000, duration: 2400 }], distance: 40000, duration: 2400 };
    render(<SharedTripView trip={trip} route={route} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    expect(createItineraryPdf).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(createItineraryPdf).mock.calls[0]![0];
    expect(arg.input.stops).toHaveLength(2);
    expect(arg.input.stops.every((s) => s.weather === null)).toBe(true);
    expect(arg.input.routeLine).toBeTruthy();
    expect(loadWeatherLines).not.toHaveBeenCalled();
    expect(saveBlob).not.toHaveBeenCalled(); // only from the fresh tap on the dialog's Download
    await userEvent.click(await screen.findByRole("button", { name: "Download" }));
    expect(saveBlob).toHaveBeenCalledWith(blob, "Coast-run-itinerary.pdf");
  });

  it("keeps private stop notes out of the PDF but includes shot notes", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    render(<SharedTripView trip={trip} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const stops = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].input.stops;
    expect(JSON.stringify(stops)).not.toContain("Park by the gate");
    expect(JSON.stringify(stops)).toContain("Use a polarizer");
  });

  it("colours the PDF discs like the map: a suggested stop differs from a manual one", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    render(<SharedTripView trip={{ ...trip, stops: [stop(0, "Mine"), stop(1, "Idea", { source: "suggested" })] }} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const stops = vi.mocked(createItineraryPdf).mock.calls.at(-1)![0].input.stops;
    expect(stops[0]!.color).not.toBe(stops[1]!.color);
  });

  it("has no route line when routing was unavailable", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    render(<SharedTripView trip={trip} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    expect(vi.mocked(createItineraryPdf).mock.calls[0]![0].input.routeLine).toBeNull();
    expect(vi.mocked(createItineraryPdf).mock.calls[0]![0].input.note).toBe("Times are estimates from straight-line distances.");
  });

  it("has no estimates note when a route exists", async () => {
    vi.mocked(createItineraryPdf).mockResolvedValue(new Blob(["x"]));
    const route = { geometry: [[-120, 36.3], [-120, 36.6]] as [number, number][], legs: [{ distance: 40000, duration: 2400 }], distance: 40000, duration: 2400 };
    render(<SharedTripView trip={trip} route={route} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    expect(vi.mocked(createItineraryPdf).mock.calls[0]![0].input.note).toBeNull();
  });

  it("shows the Preparing dialog while pending", async () => {
    let resolve!: (b: Blob) => void;
    vi.mocked(createItineraryPdf).mockReturnValue(new Promise<Blob>((r) => { resolve = r; }));
    render(<SharedTripView trip={trip} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Itinerary PDF" });
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(dialog.textContent).toContain("Preparing your PDF…");
    expect(createItineraryPdf).toHaveBeenCalledTimes(1);
    await act(async () => resolve(new Blob(["x"])));
    expect(saveBlob).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Download" }));
    expect(saveBlob).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Download PDF" }));
  });

  it("shows the failure in the dialog", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(createItineraryPdf).mockRejectedValue(new Error("boom"));
    render(<SharedTripView trip={trip} />);
    await userEvent.click(await screen.findByRole("button", { name: "Download PDF" }));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("Could not create the PDF. Try again.");
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it("offers Apple Maps and Google Maps links for the route", () => {
    render(<SharedTripView trip={trip} />);
    const apple = screen.getByRole("link", { name: /open in apple maps/i }) as HTMLAnchorElement;
    const google = screen.getByRole("link", { name: /open in google maps/i }) as HTMLAnchorElement;
    expect(apple.href).toContain("maps.apple.com");
    expect(google.href).toContain("google.com/maps");
    expect(apple.rel).toContain("noopener");
  });

  it("names the side panel like the editor's", () => {
    render(<SharedTripView trip={trip} />);
    expect(screen.getByRole("complementary", { name: "Trip panel" })).toBeTruthy();
  });

  it("shows no map links with fewer than two stops", () => {
    render(<SharedTripView trip={{ ...trip, stops: trip.stops.slice(0, 1) }} />);
    expect(screen.queryByRole("link", { name: /open in/i })).toBeNull();
  });

  it("prints as a plain list of every stop: no map, no fixed-height scroll panel", () => {
    const { container } = render(<SharedTripView trip={trip} />);
    expect(container.querySelector("main")!.className).toContain("print:overflow-visible");
    expect(container.querySelector("aside")!.className).toContain("print:static");
    expect(container.querySelector("aside")!.className).toContain("print:h-auto");
    expect(container.querySelector("ol")!.className).toContain("print:overflow-visible");
    expect(container.querySelector("main > div")!.className).toContain("print:hidden");
  });

  it("never shows a Visited mark, even if the data carried one (progress is not shared)", () => {
    render(<SharedTripView trip={{ ...trip, stops: [stop(0, "Done", { visited: true } as never), stop(1, "Pending", { lightPref: "sunset", priority: "must" })] }} />);
    expect(screen.queryByText("· Visited")).toBeNull();
    expect(screen.queryByText(/visited/i)).toBeNull();
    expect(screen.getByText(/Must-have/)).toBeTruthy();
  });

  it("with no saved start shows the same default start as the editor (now on the trip day), not sunrise", async () => {
    render(<SharedTripView trip={{ ...trip, departAt: null }} />);
    expect(await screen.findByText(/Starts \d{1,2}:\d{2}/)).toBeTruthy();
  });
});

describe("SharedTripView footer and map links (F37 A2)", () => {
  it("O9-2: links to the privacy policy and terms for visitors who never saw a login page", () => {
    render(<SharedTripView trip={trip} route={null} mapAllowed={false} />);
    expect(screen.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
    expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/terms");
  });

  it("O9-4: the map links are at least 24px tall (min-h-6)", () => {
    render(<SharedTripView trip={trip} route={null} mapAllowed={false} />);
    const links = screen.getAllByRole("link", { name: /Open in (Apple|Google) Maps/ });
    expect(links.length).toBeGreaterThan(0);
    for (const a of links) expect(a.className).toContain("min-h-6");
  });
});
