import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { approxLocal } from "@/lib/opening-hours";
import { localClockAt, timeZoneAt } from "./time-zone";

describe("timeZoneAt (A101)", () => {
  it("names the zone at a point", () => {
    expect(timeZoneAt(40.71, -74.01)).toBe("America/New_York");
    expect(timeZoneAt(27.72, 85.32)).toBe("Asia/Kathmandu");
    expect(timeZoneAt(33.45, -112.07)).toBe("America/Phoenix");
  });
  it("gives no answer for coordinates that are not on the globe", () => {
    for (const [lat, lng] of [[NaN, 0], [0, NaN], [91, 0], [0, 181], [Infinity, 0]] as const) expect(timeZoneAt(lat, lng)).toBeNull();
  });
  it("only names zones that Intl on this server accepts", () => {
    const bad = new Set<string>();
    for (let lat = -90; lat <= 90; lat += 5) {
      for (let lng = -180; lng <= 180; lng += 5) {
        const zone = timeZoneAt(lat, lng)!;
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: zone });
        } catch {
          bad.add(zone);
        }
      }
    }
    expect([...bad]).toEqual([]);
  });
});

describe("localClockAt (A101)", () => {
  const ms = Date.UTC(2026, 5, 1, 20);
  it("uses the zone's clock, including daylight saving", () => {
    expect(localClockAt(ms, 37.9, -119.26)).toEqual({ dayIndex: 0, minuteOfDay: 13 * 60 });
  });
  it("falls back to the longitude guess when the lookup has no answer", () => {
    expect(localClockAt(ms, 95, -120)).toEqual(approxLocal(ms, -120));
    expect(localClockAt(ms, NaN, -120)).toEqual({ dayIndex: 0, minuteOfDay: 720 });
  });
});

describe("the zone data stays on the server (A101)", () => {
  const src = join(process.cwd(), "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => ({ path: relative(src, join(src, f)).split(sep).join("/"), text: readFileSync(join(src, f), "utf8") }));

  it("is imported by one server module, which only server code imports", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => f.text.includes("@photostructure/tz-lookup")).map((f) => f.path)).toEqual(["server/time-zone.ts"]);
    const importers = files.filter((f) => /from "(@\/server\/time-zone|(\.\.?\/)+time-zone)"/.test(f.text));
    expect(importers.length).toBeGreaterThan(0);
    for (const f of importers) {
      expect(f.path.startsWith("server/")).toBe(true);
      expect(f.text.startsWith('"use client"')).toBe(false);
    }
  });
  it("is pinned to one exact version", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@photostructure/tz-lookup"]).toBe("11.8.0");
  });
});
