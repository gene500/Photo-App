// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { APPLE_MAX_STOPS_PER_LINK, appleMapsUrl, appleMapsUrls, buildGpx, googleMapsUrl, gpxFileName } from "./export";
import { itineraryFileName } from "./itinerary";

const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `S${i}`, lat: 40 + i / 10, lng: -120 - i / 10, notes: null as string | null }));

describe("buildGpx", () => {
  it("emits a GPX 1.1 document with a wpt per stop and no timestamps", () => {
    const gpx = buildGpx({ name: "Coast", stops: [{ name: "A", lat: 1.5, lng: 2.5, notes: "dawn" }, { name: "B", lat: 3, lng: 4, notes: null }] });
    expect(gpx.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(gpx).toContain('<gpx version="1.1"');
    expect(gpx).toContain('xmlns="http://www.topografix.com/GPX/1/1"');
    expect(gpx).toContain('<wpt lat="1.5" lon="2.5">');
    expect(gpx).toContain("<desc>dawn</desc>");
    expect(gpx.match(/<wpt /g)).toHaveLength(2);
    expect(gpx.match(/<desc>/g)).toHaveLength(1);
    expect(gpx).not.toContain("<trk>");
    expect(gpx).not.toContain("<time>");
  });

  it("adds a track from the route geometry as lng/lat pairs", () => {
    const gpx = buildGpx({ name: "t", stops: mk(2), route: [[-120, 40], [-121, 41]] });
    expect(gpx).toContain("<trk>");
    expect(gpx).toContain('<trkpt lat="40" lon="-120"/>');
    expect(gpx).toContain('<trkpt lat="41" lon="-121"/>');
  });

  it("escapes & < > \" ' everywhere", () => {
    const evil = `A&B <x> "q" 'z'`;
    const gpx = buildGpx({ name: evil, stops: [{ name: evil, lat: 1, lng: 2, notes: evil }] });
    expect(gpx).not.toContain("<x>");
    expect(gpx).toContain("A&amp;B &lt;x&gt; &quot;q&quot; &apos;z&apos;");
  });

  it("strips characters illegal in XML 1.0", () => {
    const gpx = buildGpx({ name: "n\u0000\u0008\u000b￾", stops: [{ name: "a\u0001b\ud800c\tz", lat: 1, lng: 2, notes: null }] });
    expect(gpx).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800￾]/);
    expect(gpx).toContain("<name>abc\tz</name>");
  });

  it("is well-formed XML", () => {
    const gpx = buildGpx({ name: "x&y", stops: mk(3), route: [[1, 2], [3, 4]] });
    const doc = new DOMParser().parseFromString(gpx, "application/xml");
    expect(doc.getElementsByTagName("parsererror")).toHaveLength(0);
    expect(doc.getElementsByTagName("wpt")).toHaveLength(3);
  });
});

describe("buildGpx numbers and hostile text", () => {
  it("writes plain decimals (no exponent) and trims trailing zeros", () => {
    const gpx = buildGpx({ name: "n", stops: [{ name: "a", lat: 4e-7, lng: -1e-9, notes: null }, { name: "b", lat: 40.12345678901, lng: 100, notes: null }] });
    expect(gpx).not.toMatch(/e[-+]?\d/i);
    expect(gpx).toContain('<wpt lat="0.0000004" lon="0">');
    expect(gpx).toContain('<wpt lat="40.1234568" lon="100">');
  });

  it("skips points with non-finite coordinates", () => {
    const gpx = buildGpx({ name: "n", stops: [{ name: "bad", lat: NaN, lng: 1, notes: null }, { name: "ok", lat: 1, lng: 2, notes: null }], route: [[Infinity, 1], [3, 4]] });
    expect(gpx.match(/<wpt /g)).toHaveLength(1);
    expect(gpx.match(/<trkpt /g)).toHaveLength(1);
    expect(gpx).not.toMatch(/NaN|Infinity/);
  });

  it("round-trips hostile characters through a real XML parser", () => {
    const hostile = `A&B <script>"q" 'z' ]]> \u0000\u0007\u001f ok`;
    const gpx = buildGpx({ name: hostile, stops: [{ name: hostile, lat: 1, lng: 2, notes: hostile }], route: [[2, 1], [3, 2]] });
    const doc = new DOMParser().parseFromString(gpx, "application/xml");
    expect(doc.getElementsByTagName("parsererror")).toHaveLength(0);
    const expected = `A&B <script>"q" 'z' ]]>  ok`;
    expect(doc.querySelector("metadata > name")?.textContent).toBe(expected);
    expect(doc.querySelector("wpt > name")?.textContent).toBe(expected);
    expect(doc.querySelector("wpt > desc")?.textContent).toBe(expected);
    expect(doc.getElementsByTagName("script")).toHaveLength(0);
  });
});

describe("gpxFileName", () => {
  it("sanitizes the trip name", () => {
    expect(gpxFileName("Big Sur / 2026: \"best\"?")).toBe("Big-Sur-2026-best.gpx");
    expect(gpxFileName("../../etc/passwd")).toBe("etc-passwd.gpx");
    expect(gpxFileName("   ", "2026-07-01")).toBe("trip-2026-07-01.gpx");
    expect(gpxFileName("日本")).toMatch(/^trip-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\.gpx$/);
    expect(gpxFileName("日本 Alps", "2026-07-01")).toBe("Alps.gpx");
    expect(gpxFileName("a".repeat(200)).length).toBeLessThanOrEqual(64);
  });
});

describe("file names without ASCII letters or digits", () => {
  it("keeps different non-ASCII names apart with a stable hash, and includes the date", () => {
    const a = gpxFileName("日本の旅", "2026-07-01");
    const b = gpxFileName("東京の旅", "2026-07-01");
    expect(a).toMatch(/^trip-2026-07-01-[0-9a-f]{6}\.gpx$/);
    expect(a).not.toBe(b);
    expect(gpxFileName("日本の旅", "2026-07-01")).toBe(a);
    expect(gpxFileName("🚗🚗", "2026-07-01")).toMatch(/^trip-2026-07-01-[0-9a-f]{6}\.gpx$/);
    expect(itineraryFileName("رحلة", "2026-07-01")).toMatch(/^trip-2026-07-01-[0-9a-f]{6}-itinerary\.pdf$/);
  });
  it("has no hash when the name is just blank or punctuation", () => {
    expect(gpxFileName("???", "2026-07-01")).toBe("trip-2026-07-01.gpx");
    expect(itineraryFileName("???", "2026-07-01")).toBe("trip-2026-07-01-itinerary.pdf");
  });
  it("prefixes Windows reserved names", () => {
    for (const n of ["CON", "con", "PRN", "Aux", "NUL", "COM1", "com9", "LPT3"]) {
      expect(gpxFileName(n, "2026-07-01")).toBe(`trip-${n}.gpx`);
      expect(itineraryFileName(n, "2026-07-01")).toBe(`trip-${n}-itinerary.pdf`);
    }
    expect(gpxFileName("COM10", "2026-07-01")).toBe("COM10.gpx");
    expect(gpxFileName("Console", "2026-07-01")).toBe("Console.gpx");
  });
});

describe("Maps links use the parking lot when a stop has one; GPX waypoints stay at the stop", () => {
  const withLot = [
    { name: "A", lat: 40, lng: -120, notes: null },
    { name: "Hike", lat: 41, lng: -121, notes: null, access: { lat: 41.01, lng: -121.02 } },
  ];
  it("Google and Apple point at the lot", () => {
    const u = new URL(googleMapsUrl(withLot)![0].url);
    expect(u.searchParams.get("origin")).toBe("40,-120");
    expect(u.searchParams.get("destination")).toBe("41.01,-121.02");
    expect(appleMapsUrl(withLot)).toContain("daddr=41.01%2C-121.02");
  });
  it("Google and Apple point at a road end", () => {
    const stops = [withLot[0], { name: "Arch", lat: 41, lng: -121, notes: null, access: { lat: 41.03, lng: -121.04, kind: "road-end" as const, trail: null } }];
    expect(new URL(googleMapsUrl(stops)![0].url).searchParams.get("destination")).toBe("41.03,-121.04");
    expect(appleMapsUrl(stops)).toContain("daddr=41.03%2C-121.04");
  });
  it("GPX keeps the stop's own coordinates", () => {
    expect(buildGpx({ name: "t", stops: withLot })).toContain('lat="41" lon="-121"');
  });
});

describe("googleMapsUrl", () => {
  it("returns null under 2 stops", () => {
    expect(googleMapsUrl(mk(0))).toBeNull();
    expect(googleMapsUrl(mk(1))).toBeNull();
  });
  it("2 stops: origin and destination only", () => {
    const r = googleMapsUrl(mk(2))!;
    expect(r).toHaveLength(1);
    const u = new URL(r[0].url);
    expect(u.origin + u.pathname).toBe("https://www.google.com/maps/dir/");
    expect(u.searchParams.get("api")).toBe("1");
    expect(u.searchParams.get("origin")).toBe("40,-120");
    expect(u.searchParams.get("destination")).toBe("40.1,-120.1");
    expect(u.searchParams.has("waypoints")).toBe(false);
  });
  it("5 stops: 3 waypoints joined by |", () => {
    const r = googleMapsUrl(mk(5))!;
    expect(r).toHaveLength(1);
    expect(new URL(r[0].url).searchParams.get("waypoints")).toBe("40.1,-120.1|40.2,-120.2|40.3,-120.3");
    expect(r[0].url).toContain("%7C");
  });
  it("12 stops: chunked into linked parts with at most 9 waypoints each", () => {
    const r = googleMapsUrl(mk(12))!;
    expect(r.map((p) => p.label)).toEqual(["Part 1/2", "Part 2/2"]);
    const p1 = new URL(r[0].url).searchParams, p2 = new URL(r[1].url).searchParams;
    expect(p1.get("waypoints")!.split("|")).toHaveLength(9);
    expect(p1.get("origin")).toBe("40,-120");
    expect(p1.get("destination")).toBe("41,-121"); // stop index 10
    expect(p2.get("origin")).toBe("41,-121");
    expect(p2.get("destination")).toBe("41.1,-121.1");
    expect(p2.has("waypoints")).toBe(false);
  });
  it("11 stops fit one link (9 waypoints); 12 and 22 split into linked parts", () => {
    expect(googleMapsUrl(mk(11))).toHaveLength(1);
    expect(new URL(googleMapsUrl(mk(11))![0].url).searchParams.get("waypoints")!.split("|")).toHaveLength(9);
    const r22 = googleMapsUrl(mk(22))!;
    expect(r22).toHaveLength(3); // stops 0-10, 10-20, 20-21
    const origins = r22.map((p) => new URL(p.url).searchParams);
    expect(origins[1].get("origin")).toBe(origins[0].get("destination"));
    expect(origins[2].get("origin")).toBe(origins[1].get("destination"));
    expect(origins[2].get("destination")).toBe("42.1,-122.1"); // the last stop
    for (const q of origins) expect((q.get("waypoints") ?? "").split("|").filter(Boolean).length).toBeLessThanOrEqual(9);
  });
  it("single link has no part label", () => {
    expect(googleMapsUrl(mk(11))![0].label).toBe("");
  });
});

describe("appleMapsUrl", () => {
  it("returns null under 2 stops", () => {
    expect(appleMapsUrl(mk(1))).toBeNull();
  });
  it("builds saddr and one daddr per later stop", () => {
    const u = new URL(appleMapsUrl(mk(2))!);
    expect(u.origin).toBe("https://maps.apple.com");
    expect(u.searchParams.get("saddr")).toBe("40,-120");
    expect(u.searchParams.getAll("daddr")).toEqual(["40.1,-120.1"]);
    const five = new URL(appleMapsUrl(mk(5))!);
    expect(five.searchParams.getAll("daddr")).toEqual(["40.1,-120.1", "40.2,-120.2", "40.3,-120.3", "40.4,-120.4"]);
    expect(five.searchParams.get("dirflg")).toBe("d");
  });
  it("12 stops all fit in one link", () => {
    expect(new URL(appleMapsUrl(mk(12))!).searchParams.getAll("daddr")).toHaveLength(11);
  });
});

describe("appleMapsUrls", () => {
  it("returns null under 2 stops, and one unlabelled link up to the cap", () => {
    expect(appleMapsUrls(mk(1))).toBeNull();
    const one = appleMapsUrls(mk(APPLE_MAX_STOPS_PER_LINK))!;
    expect(one).toHaveLength(1);
    expect(one[0]!.label).toBe("");
  });
  it("splits longer trips into linked parts that share an end point, each within the cap", () => {
    const stops = mk(45);
    const links = appleMapsUrls(stops)!;
    expect(links.map((l) => l.label)).toEqual(["Part 1/3", "Part 2/3", "Part 3/3"]);
    let previousEnd: string | null = null;
    for (const l of links) {
      const u = new URL(l.url);
      const points = [u.searchParams.get("saddr")!, ...u.searchParams.getAll("daddr")];
      expect(points.length).toBeLessThanOrEqual(APPLE_MAX_STOPS_PER_LINK);
      if (previousEnd) expect(points[0]).toBe(previousEnd);
      previousEnd = points[points.length - 1]!;
      expect(l.url.length).toBeLessThan(1000);
    }
    expect(previousEnd).toBe("44.4,-124.4");
  });
});

describe("buildGpx line breaks", () => {
  it("writes only LF, even for notes typed with CRLF", () => {
    const gpx = buildGpx({ name: "T", stops: [{ name: "A", lat: 1, lng: 2, notes: "one\r\ntwo\rthree" }] });
    expect(gpx).not.toContain("\r");
    expect(gpx).toContain("one\ntwo\nthree");
  });
});

describe("coordinates outside the valid range never reach a file or a link (F21-25)", () => {
  const stop = (lat: number, lng: number, name = "s") => ({ name, lat, lng, notes: null });
  it("GPX writes longitude 180 as -180 (the schema excludes 180), also when it only rounds to 180", () => {
    const gpx = buildGpx({ name: "n", stops: [stop(1, 180), stop(2, 179.99999999)], route: [[180, 3], [-180, 4]] });
    expect(gpx).toContain('<wpt lat="1" lon="-180">');
    expect(gpx).toContain('<wpt lat="2" lon="-180">');
    expect(gpx).toContain('<trkpt lat="3" lon="-180"/>');
    expect(gpx).toContain('<trkpt lat="4" lon="-180"/>');
    expect(gpx).not.toContain('lon="180"');
  });
  it("GPX keeps the edges and skips anything past them, never writing exponent notation", () => {
    const gpx = buildGpx({
      name: "n",
      stops: [stop(90, 179.5), stop(-90, -180), stop(91, 0), stop(-90.1, 0), stop(0, 181), stop(0, -180.5), stop(1e21, 0), stop(0, 1e21), stop(0, -1e300)],
      route: [[0, 91], [181, 0], [1e21, 2], [5, 6]],
    });
    expect(gpx.match(/<wpt /g)).toHaveLength(2);
    expect(gpx).toContain('<wpt lat="90" lon="179.5">');
    expect(gpx).toContain('<wpt lat="-90" lon="-180">');
    expect(gpx.match(/<trkpt /g)).toHaveLength(1);
    expect(gpx).not.toMatch(/\de[-+]?\d/i);
  });
  it("Maps links leave out an unusable stop instead of sending 0,0 or an exponent", () => {
    const stops = [stop(1, 180), stop(1e21, 2), stop(91, 2), stop(NaN, 2), stop(3, 4), { ...stop(5, 6), access: { lat: 0, lng: 181 } }];
    const g = new URL(googleMapsUrl(stops)![0].url).searchParams;
    expect([g.get("origin"), g.get("destination"), g.get("waypoints")]).toEqual(["1,-180", "3,4", null]);
    for (const url of [appleMapsUrl(stops)!, appleMapsUrls(stops)![0].url]) {
      const a = new URL(url).searchParams;
      expect(a.get("saddr")).toBe("1,-180");
      expect(a.getAll("daddr")).toEqual(["3,4"]);
    }
  });
  it("has no Maps link when fewer than two stops are usable", () => {
    const stops = [stop(1, 2), stop(91, 2)];
    expect(googleMapsUrl(stops)).toBeNull();
    expect(appleMapsUrl(stops)).toBeNull();
    expect(appleMapsUrls(stops)).toBeNull();
  });
});
