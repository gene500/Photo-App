import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dateOnlyToUtc, formatDateOnly, formatInstantDate, isDateOnly, localDateOnly, shiftDepartAtLocal, utcToDateOnly } from "./dates";

const CONFIG = { numRuns: 100, seed: 20261202 };
const DAY = 86_400_000;
/** Any instant whose year has four digits (the format of a date-only string). */
const instant = fc.date({ min: new Date("1000-01-01T00:00:00Z"), max: new Date("9999-12-31T23:59:59Z"), noInvalidDate: true });
const dateOnly = instant.map(utcToDateOnly);

describe("dates properties", () => {
  it("a date-only string round-trips through a UTC midnight Date", () => {
    fc.assert(
      fc.property(dateOnly, (s) => {
        expect(isDateOnly(s)).toBe(true);
        const d = dateOnlyToUtc(s);
        expect(d.getTime() % DAY === 0).toBe(true); // (a plain toBe(0) would trip over -0 before 1970)
        expect(utcToDateOnly(d)).toBe(s);
      }),
      CONFIG,
    );
  });

  it("utcToDateOnly always gives a valid date-only string, and localDateOnly does too", () => {
    // localDateOnly does not pad the year, so the property keeps one day clear of the four-digit range edges, whatever the machine's time zone.
    const inner = fc.date({ min: new Date("1001-01-02T00:00:00Z"), max: new Date("9998-12-30T00:00:00Z"), noInvalidDate: true });
    fc.assert(
      fc.property(instant, inner, (d, e) => {
        expect(isDateOnly(utcToDateOnly(d))).toBe(true);
        expect(isDateOnly(localDateOnly(e))).toBe(true);
      }),
      CONFIG,
    );
  });

  it("isDateOnly never throws on any text, and agrees with dateOnlyToUtc and formatDateOnly", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.stringMatching(/^\d{4}-\d{2}-\d{2}$/)), (s) => {
        const ok = isDateOnly(s);
        if (ok) {
          expect(utcToDateOnly(dateOnlyToUtc(s))).toBe(s);
          expect(formatDateOnly(s)).not.toBe("");
        } else {
          expect(() => dateOnlyToUtc(s)).toThrow();
          expect(formatDateOnly(s)).toBe("");
        }
      }),
      CONFIG,
    );
  });

  it("adjacent calendar days differ by exactly one UTC day", () => {
    fc.assert(
      fc.property(fc.date({ min: new Date("1000-01-01T00:00:00Z"), max: new Date("9998-12-30T00:00:00Z"), noInvalidDate: true }), (d) => {
        const a = dateOnlyToUtc(utcToDateOnly(d));
        const next = utcToDateOnly(new Date(a.getTime() + DAY));
        expect(dateOnlyToUtc(next).getTime() - a.getTime()).toBe(DAY);
        expect(next > utcToDateOnly(a)).toBe(true); // YYYY-MM-DD strings sort like the dates
      }),
      CONFIG,
    );
  });

  it("formatInstantDate never throws on any text and is empty exactly when the text is not a time", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), instant.map((d) => d.toISOString())), (s) => {
        const out = formatInstantDate(s);
        expect(out === "").toBe(Number.isNaN(new Date(s).getTime()));
      }),
      CONFIG,
    );
  });

  it("shiftDepartAtLocal gives a valid instant on the target day window (no first stop), whatever the clock offset", () => {
    fc.assert(
      fc.property(
        fc.date({ min: new Date("1990-01-01T00:00:00Z"), max: new Date("2100-12-31T00:00:00Z"), noInvalidDate: true }),
        fc.integer({ min: -400, max: 400 }),
        fc.integer({ min: -12 * 60, max: 36 * 60 - 1 }), // minutes from the planned day's UTC midnight: the window the trips API accepts
        (day, shift, minutes) => {
          const from = utcToDateOnly(day);
          const to = utcToDateOnly(new Date(dateOnlyToUtc(from).getTime() + shift * DAY));
          const departAt = new Date(dateOnlyToUtc(from).getTime() + minutes * 60_000).toISOString();
          const out = shiftDepartAtLocal(departAt, from, to);
          const t = new Date(out).getTime();
          const toMs = dateOnlyToUtc(to).getTime();
          expect(Number.isNaN(t)).toBe(false);
          expect(t).toBeGreaterThanOrEqual(toMs - 12 * 3_600_000);
          expect(t).toBeLessThan(toMs + 36 * 3_600_000);
          if (shift === 0) expect(out).toBe(departAt); // moving to the same day changes nothing
        },
      ),
      CONFIG,
    );
  });

  it("shiftDepartAtLocal with a first stop lands on that stop's solar day", () => {
    fc.assert(
      fc.property(
        fc.date({ min: new Date("1990-01-01T00:00:00Z"), max: new Date("2100-12-31T00:00:00Z"), noInvalidDate: true }),
        fc.integer({ min: -400, max: 400 }),
        fc.double({ min: -180, max: 180, noNaN: true }),
        fc.integer({ min: 0, max: 23 * 60 }),
        (day, shift, lng, minutes) => {
          const from = utcToDateOnly(day);
          const to = utcToDateOnly(new Date(dateOnlyToUtc(from).getTime() + shift * DAY));
          // A start on the planned day at that longitude (solar day = UTC day moved by 4 minutes per degree).
          const solarMidnight = dateOnlyToUtc(from).getTime() - lng * 4 * 60_000;
          const departAt = new Date(solarMidnight + minutes * 60_000).toISOString();
          const out = shiftDepartAtLocal(departAt, from, to, lng);
          // Either answer the function can give (same local clock, or whole days) is on the target day when the start was on its day.
          expect(Number.isNaN(new Date(out).getTime())).toBe(false);
          expect(new Date(new Date(out).getTime() + lng * 4 * 60_000).toISOString().slice(0, 10)).toBe(to);
        },
      ),
      CONFIG,
    );
  });
});
