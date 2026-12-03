import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPlaceNotices } from "./place-notices";

const stop = { lat: 37.9, lng: -119.26 };
// Monday 2026-06-01 20:00 UTC is 13:00 local at this stop (America/Los_Angeles, daylight saving)
const noonMon = Date.UTC(2026, 5, 1, 20);
const nps = (rows: { kind: "closed" | "alert"; text: string }[][]) => ({ alertsForPoints: vi.fn(async () => rows) });
const osm = (hours: (string | null)[]) => ({ hoursForPoints: vi.fn(async () => hours) });

afterEach(() => vi.unstubAllEnvs());

describe("collectPlaceNotices", () => {
  it("combines NPS alerts (closed first, capped) with OSM closed-at-arrival notes", async () => {
    const out = await collectPlaceNotices(
      [{ ...stop, arrivalMs: Date.UTC(2026, 5, 1, 4) }],
      "2026-06-01",
      { today: "2026-06-01", nps: nps([[{ kind: "alert", text: "a" }, { kind: "alert", text: "b" }, { kind: "alert", text: "c" }, { kind: "closed", text: "Tioga Road closed (NPS alert)" }]]), osm: osm(["Mo-Su 09:00-17:00"]) },
    );
    expect(out.filter((n) => n.source === "NPS").map((n) => n.text)).toEqual(["Tioga Road closed (NPS alert)", "a", "b"]);
    expect(out.at(-1)).toMatchObject({ stopIndex: 0, kind: "closed", source: "OpenStreetMap" });
    expect(out.at(-1)!.text).toContain("open 09:00-17:00");
  });
  it("says nothing when open, flags a day off, and flags near-the-edge as hours", async () => {
    const d = { today: "2026-06-01", nps: nps([[]]) };
    expect(await collectPlaceNotices([{ ...stop, arrivalMs: noonMon }], "2026-06-01", { ...d, osm: osm(["Mo-Su 09:00-17:00"]) })).toEqual([]);
    expect((await collectPlaceNotices([{ ...stop, arrivalMs: noonMon }], "2026-06-01", { ...d, osm: osm(["Tu-Su 09:00-17:00"]) }))[0]!.text).toContain("closed on Monday");
    // 15:30 UTC is 08:30 local: half an hour before opening
    expect((await collectPlaceNotices([{ ...stop, arrivalMs: Date.UTC(2026, 5, 1, 15, 30) }], "2026-06-01", { ...d, osm: osm(["Mo-Su 09:00-17:00"]) }))[0]).toMatchObject({ kind: "hours" });
  });
  it("judges arrival by the stop's own time zone, not by its longitude (A101)", async () => {
    // Kashgar, 75.99 E: the longitude alone says UTC+5, its zone (Asia/Urumqi) is UTC+6.
    const d = { today: "2026-06-01", nps: nps([[]]), osm: osm(["Mo-Su 10:00-18:00"]) };
    const at = (utcHour: number) => collectPlaceNotices([{ lat: 39.47, lng: 75.99, arrivalMs: Date.UTC(2026, 5, 1, utcHour) }], "2026-06-01", d);
    expect(await at(4)).toEqual([]); // 10:00 in the zone; the longitude guess (09:00) would have flagged it
    expect((await at(15))[0]!.text).toContain("open 10:00-18:00"); // 21:00 in the zone
    // Arizona keeps standard time all year: 19:00 UTC is noon in Phoenix, and so is the January instant.
    const phoenix = { lat: 33.45, lng: -112.07, arrivalMs: Date.UTC(2026, 5, 1, 16, 15) }; // 09:15 local
    expect(await collectPlaceNotices([phoenix], "2026-06-01", { ...d, osm: osm(["Mo-Su 09:00-17:00"]) })).toEqual([]);
  });
  it("ignores hours it cannot read and skips unknown hours silently", async () => {
    const d = { today: "2026-06-01", nps: nps([[]]) };
    expect(await collectPlaceNotices([{ ...stop, arrivalMs: noonMon }], "2026-06-01", { ...d, osm: osm(["Apr-Oct Mo-Su 09:00-17:00"]) })).toEqual([]);
    expect(await collectPlaceNotices([{ ...stop, arrivalMs: noonMon }], "2026-06-01", { ...d, osm: osm([null]) })).toEqual([]);
  });
  it("skips hours for a non-finite arrival (no 'closed on undefined')", async () => {
    const o = osm(["Tu-Su 09:00-17:00"]);
    for (const arrivalMs of [NaN, Infinity]) {
      expect(await collectPlaceNotices([{ ...stop, arrivalMs }], "2026-06-01", { today: "2026-06-01", nps: nps([[]]), osm: o })).toEqual([]);
    }
    expect(o.hoursForPoints).not.toHaveBeenCalled();
  });
  it("says nothing about hours when the longitude is not a number (F21-24)", async () => {
    const out = await collectPlaceNotices([{ lat: 37.9, lng: NaN, arrivalMs: noonMon }], "2026-06-01", { today: "2026-06-01", nps: nps([[]]), osm: osm(["Mo 09:00-17:00"]) });
    expect(out).toEqual([]);
  });
  it("does not name a closed day when the estimated clock is close to midnight", async () => {
    // 08:30 UTC is 01:30 local on Tuesday; an arrival estimate that close to midnight may really be Monday evening
    const out = await collectPlaceNotices([{ ...stop, arrivalMs: Date.UTC(2026, 5, 2, 8, 30) }], "2026-06-02", { today: "2026-06-02", nps: nps([[]]), osm: osm(["Mo-Fr 09:00-17:00; Tu off"]) });
    expect(out).toEqual([]);
  });
  it("does not ask NPS for a date far away, and does not ask OSM without an arrival", async () => {
    const n = nps([[{ kind: "closed", text: "x" }]]);
    const o = osm(["Mo-Su 09:00-17:00"]);
    expect(await collectPlaceNotices([stop], "2026-09-01", { today: "2026-06-01", nps: n, osm: o })).toEqual([]);
    expect(n.alertsForPoints).not.toHaveBeenCalled();
    expect(o.hoursForPoints).not.toHaveBeenCalled();
  });
  it("returns nothing when a source is too slow or throws", async () => {
    vi.useFakeTimers();
    const slow = { alertsForPoints: () => new Promise<never>(() => {}) };
    const p = collectPlaceNotices([stop], "2026-06-01", { today: "2026-06-01", nps: slow, osm: osm([]), deadlineMs: 50 });
    await vi.advanceTimersByTimeAsync(60);
    expect(await p).toEqual([]);
    vi.useRealTimers();
    const boom = { alertsForPoints: async () => { throw new Error("x"); } };
    expect(await collectPlaceNotices([stop], "2026-06-01", { today: "2026-06-01", nps: boom, osm: osm([]) })).toEqual([]);
  });
  it("uses canned data in fake-externals mode, with no network", async () => {
    vi.stubEnv("EXTERNAL_APIS_FAKE", "1");
    const f = vi.spyOn(globalThis, "fetch");
    const out = await collectPlaceNotices([{ lat: 37.91, lng: -119.26 }, { lat: 0, lng: 0 }], "2026-06-01");
    expect(out).toEqual([{ stopIndex: 0, kind: "closed", text: "Tioga Road: closed for the season (NPS alert)", source: "NPS" }]);
    expect(f).not.toHaveBeenCalled();
    f.mockRestore();
  });
});
