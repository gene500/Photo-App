import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { localClockAt, timeZoneAt } from "./time-zone";

const CONFIG = { numRuns: 100, seed: 20261202 };
const lat = fc.double({ min: -90, max: 90, noNaN: true });
const lng = fc.double({ min: -180, max: 180, noNaN: true });
// Any instant from 1970 to 2100.
const ms = fc.integer({ min: 0, max: 4_102_444_800_000 });

describe("time-zone properties", () => {
  it("names a zone Intl accepts for every point on the globe, and never throws", () => {
    fc.assert(
      fc.property(lat, lng, (la, lo) => {
        const zone = timeZoneAt(la, lo);
        expect(typeof zone).toBe("string");
        expect(() => new Intl.DateTimeFormat("en-US", { timeZone: zone! })).not.toThrow();
        expect(timeZoneAt(la, lo)).toBe(zone); // same input, same answer
      }),
      CONFIG,
    );
  });

  it("never throws for any number at all (off the globe, infinite, NaN), and gives a string or null", () => {
    fc.assert(
      fc.property(fc.double(), fc.double(), (la, lo) => {
        const zone = timeZoneAt(la, lo);
        expect(zone === null || (typeof zone === "string" && zone.length > 0)).toBe(true);
        if (Number.isNaN(la) || Number.isNaN(lo)) expect(zone).toBeNull();
      }),
      CONFIG,
    );
  });

  it("the local clock is always a real weekday (0-6) and minute of the day (0-1439)", () => {
    fc.assert(
      fc.property(ms, lat, lng, (t, la, lo) => {
        const c = localClockAt(t, la, lo);
        expect(Number.isInteger(c.dayIndex) && c.dayIndex >= 0 && c.dayIndex <= 6).toBe(true);
        expect(Number.isInteger(c.minuteOfDay) && c.minuteOfDay >= 0 && c.minuteOfDay <= 1439).toBe(true);
      }),
      CONFIG,
    );
  });

  it("the local clock moves forward by the elapsed minutes (within an hour, away from a clock change: same point, 1 minute later)", () => {
    fc.assert(
      fc.property(ms, lat, lng, (t, la, lo) => {
        const a = localClockAt(t, la, lo);
        const b = localClockAt(t + 60_000, la, lo);
        const step = (b.dayIndex * 1440 + b.minuteOfDay - (a.dayIndex * 1440 + a.minuteOfDay) + 7 * 1440) % (7 * 1440);
        // One minute later is +1 minute, or a clock change at that exact minute (spring forward +61 or +31, fall back -59 or -29, taken modulo a week).
        expect([1, 31, 61, 7 * 1440 - 29, 7 * 1440 - 59]).toContain(step);
      }),
      CONFIG,
    );
  });
});
