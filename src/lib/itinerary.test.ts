import { describe, expect, it } from "vitest";
import { buildItinerary, itineraryFileName, parkText, type ItineraryStopSource } from "./itinerary";

const stop = (over: Partial<ItineraryStopSource> = {}): ItineraryStopSource => ({
  name: "Spot",
  lat: 1,
  lng: 2,
  notes: null,
  lightPref: "any",
  arrival: null,
  ...over,
});

const base = {
  tripName: "Trip",
  plannedDate: "2026-10-16",
  departAt: null,
  totalDistanceM: null,
  totalDurationS: null,
  timeFormat: "12h" as const,
  distanceUnit: "km" as const,
};

const build = (stops: ItineraryStopSource[], extra: Partial<Parameters<typeof buildItinerary>[0]> = {}) =>
  buildItinerary({ ...base, stops, ...extra });

describe("buildItinerary", () => {
  it("gives each stop the app's dot colour", () => {
    const out = build([stop(), stop({ source: "suggested" }), stop({ source: "suggested", visited: true }), stop({ visited: true })]);
    expect(out.stops.map((s) => s.color)).toEqual(["#3b3226", "#b4572f", "#e0a98a", "#b8a272"]);
  });

  it("numbers stops from 1 and formats arrivals", () => {
    const a = new Date(2026, 9, 16, 6, 30);
    const b = new Date(2026, 9, 16, 18, 5);
    const out = build([stop({ name: "A", arrival: a }), stop({ name: "B", arrival: b })]);
    expect(out.stops.map((s) => [s.index, s.name, s.arrival])).toEqual([
      [1, "A", "6:30 AM"],
      [2, "B", "6:05 PM"],
    ]);
    expect(build([stop({ arrival: a })], { timeFormat: "24h" }).stops[0].arrival).toBe("06:30");
  });

  it("says when the time is not set", () => {
    expect(build([stop()]).stops[0].arrival).toBe("Time not set");
  });

  it("describes the preferred light, none for any", () => {
    expect(build([stop({ lightPref: "golden" })]).stops[0].bestLight).toBe("Best at golden hour");
    expect(build([stop({ lightPref: "golden", priority: "must" })]).stops[0].bestLight).toBe("Best at golden hour · Must-have");
    expect(build([stop({ lightPref: "golden", priority: "normal" })]).stops[0].bestLight).toBe("Best at golden hour");
    expect(build([stop({ lightPref: "any", priority: "must" })]).stops[0].bestLight).toBeNull();
    expect(build([stop({ name: "Arch", visited: true })]).stops[0].name).toBe("Arch (visited)");
    expect(build([stop({ lightPref: "any" })]).stops[0].bestLight).toBeNull();
  });

  it("joins notes and shot notes with a blank line", () => {
    expect(build([stop({ notes: "Park here", shotNotes: "Wide lens" })]).stops[0].notes).toBe("Park here\n\nWide lens");
    expect(build([stop({ notes: "Park here", shotNotes: "  " })]).stops[0].notes).toBe("Park here");
    expect(build([stop({ notes: " ", shotNotes: "" })]).stops[0].notes).toBeNull();
  });

  it("writes weather in words with the warning", () => {
    const w = [{ text: "☀️ 21°", label: "Sunny, 21°C", warning: "Cloud likely" }, { text: "☁️ 9°" }, null];
    const out = build([stop(), stop(), stop()], { weather: w });
    expect(out.stops.map((s) => s.weather)).toEqual(["Sunny, 21°C. Cloud likely", "☁️ 9°", null]);
    expect(build([stop()]).stops[0].weather).toBeNull();
  });

  it("reads the weather like the screen, with the temperature and a capital letter", () => {
    const w = [{ text: "☀️ 21°C", label: "sunny" }, { text: "x 9°C", label: "light rain, 9°C", warning: "Wind" }];
    const out = build([stop(), stop()], { weather: w });
    expect(out.stops.map((s) => s.weather)).toEqual(["Sunny, 21°C", "Light rain, 9°C. Wind"]);
  });

  it("passes the note through, null by default", () => {
    expect(build([stop()], { note: "Estimates" }).note).toBe("Estimates");
    expect(build([stop()]).note).toBeNull();
    expect(build([stop()], { note: null }).note).toBeNull();
  });

  it("builds the route, start and date lines", () => {
    const out = build([stop()], { totalDistanceM: 120000, totalDurationS: 5400, departAt: new Date(2026, 9, 16, 5, 0) });
    expect(out.routeLine).toBe("120 km · 1 h 30 min");
    expect(out.startLine).toBe("Starts 5:00 AM");
    expect(out.dateLine).toBe("Planned for 2026-10-16");
    const bare = build([stop()], { totalDistanceM: 1000 });
    expect(bare.routeLine).toBeNull();
    expect(bare.startLine).toBeNull();
  });

  it("never prints undefined or null for a bare stop", () => {
    const text = JSON.stringify(build([stop()]).stops[0], (_k, v) => (v === null ? "" : v));
    expect(text).not.toMatch(/undefined|null/);
  });
});

describe("itineraryFileName", () => {
  it("slugs the trip name", () => {
    expect(itineraryFileName("Big Sur / 2026")).toBe("Big-Sur-2026-itinerary.pdf");
    expect(itineraryFileName("???", "2026-07-01")).toBe("trip-2026-07-01-itinerary.pdf");
  });
});

describe("buildItinerary parking line", () => {
  it("says where to park and how far to walk, in the chosen unit", () => {
    const s = stop({ name: "Overlook", access: { name: "North lot" }, walkMeters: 1930 });
    expect(build([s], { distanceUnit: "mi" }).stops[0].parkLine).toBe("Park at North lot, walk 1.2 mi (~30 min) to Overlook");
    expect(build([s], { distanceUnit: "km" }).stops[0].parkLine).toBe("Park at North lot, walk 1.9 km (~30 min) to Overlook");
  });

  it("uses a generic name when the lot has none", () => {
    const s = stop({ name: "Overlook", access: { name: null }, walkMeters: 1930 });
    expect(build([s], { distanceUnit: "mi" }).stops[0].parkLine).toBe("Park at the parking lot, walk 1.2 mi (~30 min) to Overlook");
  });

  it("uses the generic name when the lot name is only invisible characters", () => {
    expect(build([stop({ name: "Overlook", access: { name: "\u200B\u200D" }, walkMeters: 1930 })], { distanceUnit: "mi" }).stops[0].parkLine).toBe("Park at the parking lot, walk 1.2 mi (~30 min) to Overlook");
  });

  it("leaves out the walk part when the distance is unknown", () => {
    expect(build([stop({ access: { name: "North lot" } })]).stops[0].parkLine).toBe("Park at North lot");
    expect(build([stop({ access: { name: null }, walkMeters: null })]).stops[0].parkLine).toBe("Park at the parking lot");
  });

  it("adds the lot arrival time only when there is a walk, in the chosen clock", () => {
    const lotArrival = new Date("2026-07-01T17:17:00Z");
    const s = stop({ name: "Overlook", access: { name: "North lot" }, walkMeters: 1920, arrival: new Date("2026-07-01T17:47:00Z"), lotArrival });
    const line = (t: "12h" | "24h") => build([s], { timeFormat: t, distanceUnit: "mi" }).stops[0];
    expect(line("24h").parkLine).toMatch(/^Park at North lot ~\d{2}:17, walk 1\.2 mi \(~30 min\) to Overlook$/);
    expect(line("12h").parkLine).toMatch(/^Park at North lot ~\d{1,2}:17 [AP]M, walk 1\.2 mi \(~30 min\) to Overlook$/);
    // the subject arrival is the stop's arrival, 30 min after the lot
    expect(line("24h").arrival).toMatch(/:47$/);
    expect(build([{ ...s, walkMeters: null }], { distanceUnit: "mi" }).stops[0].parkLine).toBe("Park at North lot");
  });

  it("prints nothing without an access point", () => {
    expect(build([stop()]).stops[0].parkLine).toBeNull();
    expect(build([stop({ access: null, walkMeters: 500 })]).stops[0].parkLine).toBeNull();
  });
});

describe("parkText for a road end", () => {
  const trail: [number, number][] = [[-109.52, 38.74], [-109.51, 38.75]];
  const mapped = { name: "Road end", kind: "road-end" as const, trail };
  const unmapped = { name: "Road end", kind: "road-end" as const, trail: null };
  it("uses the lot format when the trail is mapped", () => {
    expect(parkText({ name: "Delicate Arch", access: mapped, walkMeters: 1070 }, "km")).toBe("Park at Road end, walk 1.1 km (~20 min) to Delicate Arch");
  });
  it("calls the walk a lower bound along a straight line when there is no trail (T20.02-2)", () => {
    expect(parkText({ name: "Delicate Arch", access: unmapped, walkMeters: 1070 }, "km")).toBe("Park at Road end, walk at least 1.1 km (~20 min) to Delicate Arch (straight line, no mapped trail)");
    expect(parkText({ name: "Delicate Arch", access: { ...unmapped, name: "Nearest road" }, walkMeters: 1070 }, "km", "5:17 AM")).toBe("Park at Nearest road ~5:17 AM, walk at least 1.1 km (~20 min) to Delicate Arch (straight line, no mapped trail)");
  });
  it("leaves a lot unchanged, with or without a trail", () => {
    expect(parkText({ name: "Delicate Arch", access: { name: "North lot" }, walkMeters: 1070 }, "km")).toBe("Park at North lot, walk 1.1 km (~20 min) to Delicate Arch");
    expect(parkText({ name: "Delicate Arch", access: { name: "North lot", kind: "lot", trail: null }, walkMeters: 1070 }, "km")).toBe("Park at North lot, walk 1.1 km (~20 min) to Delicate Arch");
  });
  it("puts the clock after the road end name", () => {
    expect(parkText({ name: "Delicate Arch", access: mapped, walkMeters: 1070 }, "km", "5:17 AM")).toBe("Park at Road end ~5:17 AM, walk 1.1 km (~20 min) to Delicate Arch");
  });
  it("says only where to park when the walk length is unknown", () => {
    expect(parkText({ name: "Delicate Arch", access: mapped, walkMeters: null }, "km")).toBe("Park at Road end");
  });
  it("says there is no known walk, and gives no distance or time, for a road point without a walk or a trail (T20.02-2)", () => {
    const text = parkText({ name: "Delicate Arch", access: { ...unmapped, name: "Nearest road" }, walkMeters: null }, "km", "5:17 AM");
    expect(text).toBe("Park at Nearest road. No known walking route to Delicate Arch, so no walk time is included");
  });
});
