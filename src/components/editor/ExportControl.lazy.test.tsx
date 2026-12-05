// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ExportControl } from "./ExportControl";

// The mock factory runs when the module is first imported, so it tells whether the PDF code was loaded.
const code = vi.hoisted(() => ({ loads: 0, create: vi.fn(async () => new Blob(["x"])) }));
vi.mock("@/lib/itinerary-download", () => {
  code.loads++;
  return { createItineraryPdf: code.create, loadWeatherLines: vi.fn(async () => [null, null]), mapTokenFromEnv: vi.fn(() => null) };
});

const stops = [0, 1].map((i) => ({ name: `S${i}`, lat: 40 + i, lng: -120, notes: null }));
const pdf = { departAt: null, totalDistanceM: 1, totalDurationS: 1, stops: stops.map((s) => ({ ...s, lightPref: "any" as const, arrival: null })) };

describe("ExportControl", () => {
  it("loads the PDF code only when Download PDF is pressed", async () => {
    render(<ExportControl tripName="T" stops={stops} route={null} pdf={pdf} />);
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(code.loads).toBe(0);
    await userEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
    expect(code.loads).toBe(1);
    expect(code.create).toHaveBeenCalledTimes(1);
  });
});
