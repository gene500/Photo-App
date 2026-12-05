// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../../tests/helpers/memory-storage";
import type { PublicTrip } from "@/lib/types";
import { SharedTripView } from "./SharedTripView";

// The mock factory runs when the module is first imported, so it tells whether the PDF code was loaded.
const code = vi.hoisted(() => ({ loads: 0, create: vi.fn(async () => new Blob(["x"])) }));
vi.mock("@/lib/itinerary-download", () => {
  code.loads++;
  return { createItineraryPdf: code.create, mapTokenFromEnv: vi.fn(() => null) };
});

const stop = (order: number) => ({ order, name: `S${order}`, lat: 36 + order, lng: -120, source: "manual" as const, lightPref: "any" as const, dwellMinutes: 30, shotNotes: null, shotChecklist: [], priority: "normal" as const, access: null });
const trip: PublicTrip = { name: "Coast run", plannedDate: "2026-07-01", departAt: null, stops: [stop(0), stop(1)] };

describe("SharedTripView", () => {
  it("loads the PDF code only when Download PDF is pressed", async () => {
    installMemoryStorage();
    render(<SharedTripView trip={trip} />);
    const button = await screen.findByRole("button", { name: "Download PDF" });
    expect(code.loads).toBe(0);
    await userEvent.click(button);
    expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
    expect(code.loads).toBe(1);
    expect(code.create).toHaveBeenCalledTimes(1);
  });
});
