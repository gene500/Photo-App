// @vitest-environment jsdom
// F21 small-screen and large-text layout. jsdom does no layout, so these check the classes that carry each rule.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), usePathname: () => "/trips/t1" }));
vi.mock("@/lib/use-weather", () => ({ useWeatherLine: () => null }));
import type { PublicTrip, Stop, Trip } from "@/lib/types";
import { SharedTripView } from "./share/SharedTripView";
import { StopCard } from "./editor/StopCard";
import { StopsPanel } from "./editor/StopsPanel";
import { TripHeader } from "./editor/TripHeader";
import { TripList } from "./trips/TripList";
import { Dialog } from "./ui/Dialog";

const long = "Aussichtsplattformgletscherblick".repeat(6);
const classes = (el: Element) => el.className.split(/\s+/);
const trip: Trip = { id: "t1", name: long.slice(0, 119), plannedDate: "2026-07-01", departAt: null, shareToken: null };
const stop: Stop = { id: "s1", tripId: "t1", order: 0, name: long, lat: 37.7, lng: -119.7, notes: null, source: "manual", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null };

describe("long trip titles (F21-35, F21-61)", () => {
  it("clamps the editor title on large screens too, harder on very short ones", () => {
    render(<TripHeader trip={trip} onSave={vi.fn()} />);
    const title = screen.getByRole("heading", { level: 1 });
    expect(classes(title)).toContain("lg:line-clamp-3");
    expect(classes(title)).toContain("lg:[@media(max-height:30rem)]:line-clamp-1");
  });

  it("clamps the shared page title on large screens, keeps the full name in a title and prints it whole", () => {
    const shared: PublicTrip = { name: trip.name, plannedDate: "2026-07-01", departAt: null, stops: [] };
    render(<SharedTripView trip={shared} mapAllowed={false} />);
    const title = screen.getByRole("heading", { level: 1 });
    expect(classes(title)).toEqual(expect.arrayContaining(["lg:line-clamp-3", "print:line-clamp-none"]));
    expect(title.getAttribute("title")).toBe(trip.name);
  });
});

describe("Edit trip form (F21-40)", () => {
  it("keeps one h1 with the trip name while the form is open", async () => {
    render(<TripHeader trip={trip} onSave={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Edit trip" }));
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]!.textContent).toBe(trip.name);
    expect(classes(headings[0]!)).toContain("sr-only");
  });
});

describe("trip panel (F21-49, F21-60)", () => {
  it("can be scrolled by wheel and touch when its content does not fit, and keeps room for the list", () => {
    window.sessionStorage.clear();
    render(<StopsPanel header={<h1>x</h1>} title="x" collapsedSummary="x" summary={null} stops={<p>stops content</p>} trip={null} suggestions={null} suggestionCount={0} />);
    const panel = screen.getByRole("complementary", { name: "Trip panel" });
    expect(classes(panel)).toEqual(expect.arrayContaining(["overflow-y-auto", "overflow-x-hidden"]));
    expect(classes(panel)).not.toContain("overflow-hidden");
    expect(classes(screen.getByRole("tabpanel"))).toContain("min-h-24");
    expect(classes(screen.getByRole("tabpanel"))).not.toContain("min-h-0");
  });
});

describe("map stop card (F21-56, F21-57)", () => {
  const card = () => render(<StopCard stop={stop} bestTime={{ window: "golden hour", at: new Date("2026-07-02T02:45:00Z") }} arrival={null} onToggleVisited={vi.fn()} onOpenDetails={vi.fn()} onClose={vi.fn()} />);

  it("wraps and clamps a long unbroken name so Close stays in the card", () => {
    card();
    const name = screen.getByTitle(long);
    expect(classes(name)).toEqual(expect.arrayContaining(["min-w-0", "break-words", "line-clamp-3"]));
    expect(name.textContent).toBe(long);
  });

  it("scrolls inside the room it is given", () => {
    card();
    expect(classes(screen.getByRole("region", { name: "Selected stop" }))).toEqual(expect.arrayContaining(["min-h-0", "overflow-y-auto"]));
  });
});

describe("trips list at large text sizes (F21-58)", () => {
  it("wraps Delete under the name by the room the text needs, not by screen width", () => {
    render(<TripList trips={[{ id: "t1", name: "Yosemite weekend", plannedDate: "2026-07-01", stopCount: 3 } as never]} />);
    const link = document.querySelector('[data-trip-link="t1"]') as HTMLElement;
    expect(classes(link.parentElement!)).toContain("flex-wrap");
    expect(classes(link)).toContain("flex-[1_1_12.5rem]");
    const name = screen.getByTitle("Yosemite weekend").parentElement!;
    expect(classes(name)).toContain("min-w-0");
    expect(name.className).not.toContain("min-w-[");
    expect(classes(screen.getByRole("button", { name: "Delete Yosemite weekend" }))).toContain("ml-auto");
  });
});

describe("confirm dialog (F21-59)", () => {
  it("scrolls when it is taller than the screen", () => {
    render(<Dialog open title="Delete stop?" description={long} onCancel={vi.fn()}><button type="button">Cancel</button></Dialog>);
    expect(classes(screen.getByRole("alertdialog"))).toEqual(expect.arrayContaining(["max-h-[calc(100dvh-2rem)]", "overflow-y-auto"]));
  });
});
