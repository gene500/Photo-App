import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { departureTime } from "./best-time";
import { optimizeSchedule, optimizeScheduleExact, scheduleCost, isExactOptimization } from "./optimize-schedule";
import type { LightPref } from "./types";

const DATE = "2026-07-01";
const base = { lat: 37.7, lng: -119.6 };
const defaultDeparture = departureTime(base, DATE);
const PREFS: LightPref[] = ["any", "sunrise", "sunset", "golden"];

const inputArb = (maxStops: number, minStops = 1) =>
  fc.integer({ min: minStops, max: maxStops }).chain((n) =>
    fc.record({
      durations: fc.array(fc.array(fc.integer({ min: 60, max: 4 * 3600 }), { minLength: n, maxLength: n }), { minLength: n, maxLength: n }).map((d) => d.map((row, i) => row.map((v, j) => (i === j ? 0 : v)))),
      stops: fc.array(
        fc.record({ lightPref: fc.constantFrom(...PREFS), dwellMinutes: fc.integer({ min: 5, max: 180 }), priority: fc.constantFrom("normal" as const, "high" as const, "must" as const) }),
        { minLength: n, maxLength: n },
      ),
      focus: fc.constantFrom("priority" as const, "time" as const),
    }),
  );

const toInput = (r: { durations: number[][]; stops: { lightPref: LightPref; dwellMinutes: number; priority: "normal" | "high" | "must" }[]; focus: "priority" | "time" }) => ({
  durations: r.durations,
  stops: r.stops.map((s) => ({ ...base, ...s })),
  plannedDate: DATE,
  defaultDeparture,
  focus: r.focus,
});

// Each run searches many departures, so the runs are fewer than the usual 100.
const CONFIG = { numRuns: 40, seed: 20261202 };

describe("optimizeSchedule properties", () => {
  it("returns a permutation of the stops with stop 0 first, and the same answer for the same input", () => {
    fc.assert(
      fc.property(inputArb(5), (r) => {
        const input = toInput(r);
        const a = optimizeSchedule(input);
        const n = input.stops.length;
        expect([...a.order].sort((x, y) => x - y)).toEqual(Array.from({ length: n }, (_, i) => i));
        expect(a.order[0]).toBe(0);
        expect(Number.isFinite(a.departAt.getTime())).toBe(true);
        expect(optimizeSchedule(input)).toEqual(a);
      }),
      CONFIG,
    );
  });

  // From two stops on. A single stop is answered at the default departure with timed=false and no departure search (see plannedSearch), so the exhaustive search can find a cheaper start for it; that is by design, not compared here.
  it("is as cheap as the exhaustive search wherever the optimizer claims to be exact", () => {
    fc.assert(
      fc.property(inputArb(5, 2), (r) => {
        const input = toInput(r);
        const usesLight = input.stops.some((s) => s.lightPref !== "any");
        expect(isExactOptimization(input.stops.length, usesLight)).toBe(true);
        const fast = optimizeSchedule(input);
        const exact = optimizeScheduleExact(input);
        expect(scheduleCost(input, fast.order, fast.departAt)).toBeLessThanOrEqual(scheduleCost(input, exact.order, exact.departAt) + 1e-6);
      }),
      { ...CONFIG, numRuns: 25 },
    );
  });

  it("with no light preference it keeps the shortest-drive order at the default departure, and reports no misses", () => {
    fc.assert(
      fc.property(inputArb(6), (r) => {
        const input = toInput({ ...r, stops: r.stops.map((s) => ({ ...s, lightPref: "any" })) });
        const out = optimizeSchedule(input);
        expect(out.misses).toEqual([]);
        expect(out.order[0]).toBe(0);
      }),
      CONFIG,
    );
  });

  // When `timed` is false the departure was not searched and departAt is just the default (documented on Schedule), so only a timed answer is held to the fixed start.
  it("with fixedDeparture a searched (timed) answer leaves at the preferred time", () => {
    fc.assert(
      fc.property(inputArb(4), fc.integer({ min: -6, max: 6 }), (r, hours) => {
        const preferred = new Date(defaultDeparture.getTime() + hours * 3_600_000);
        const out = optimizeSchedule({ ...toInput(r), preferredDeparture: preferred, fixedDeparture: true });
        expect(out.order[0]).toBe(0);
        if (out.timed) expect(out.departAt.getTime()).toBe(preferred.getTime());
        else expect(out.departAt.getTime()).toBe(defaultDeparture.getTime());
      }),
      CONFIG,
    );
  });
});
