import { describe, expect, it, vi } from "vitest";
import { fetchForecast, createForecastLookup } from "./external/weather";
import { createTypicalLookup } from "./external/typical-weather";
import { createOsmHoursClient } from "./external/osm-hours";
import { getCommonsPhoto, getCommonsPhotoCount } from "./external/commons";
import { getWikipediaPhoto } from "./external/wikimedia";
import { getWikipediaNotable } from "./external/wikipedia-notability";
import { fetchNpsTrails } from "./hike/nps";
import { fetchOverpass } from "./suggestions/overpass";

/** The calls that carry no key are as strict as the keyed ones: a service answering with a redirect is not followed (SEC-B-04). */

const place = { lat: 37.1, lng: -119.1, name: "Tunnel View" };
const point = { lat: 37.1, lng: -119.1 };

const calls: [string, (f: typeof fetch) => Promise<unknown>][] = [
  ["Open-Meteo forecast, one point", (f) => fetchForecast(37.1, -119.1, "2026-11-09", "2026-11-11", f)],
  ["Open-Meteo forecast, several points", (f) => createForecastLookup({ fetchImpl: f }).many([point, { lat: 38, lng: -120 }], "2026-11-10", "2026-11-09")],
  ["Open-Meteo archive", (f) => createTypicalLookup({ fetchImpl: f })([point], "2027-03-10", "2026-11-09")],
  ["Overpass opening hours", (f) => createOsmHoursClient({ fetchImpl: f }).hoursForPoints([point])],
  ["Overpass search", (f) => fetchOverpass("q", { fetchImpl: f, hedgeMs: Infinity, sleep: async () => {} })],
  ["Commons photo", (f) => getCommonsPhoto(place, f)],
  ["Commons photo count", (f) => getCommonsPhotoCount(place, f)],
  ["Wikipedia photo", (f) => getWikipediaPhoto(place, f)],
  ["Wikipedia notability", (f) => getWikipediaNotable(place, f)],
  ["NPS trail lines", (f) => fetchNpsTrails(37.1, -119.1, 0.05, f)],
];

describe("keyless outbound calls", () => {
  it.each(calls)("%s refuses redirects", async (_name, run) => {
    const service = vi.fn<typeof fetch>(async () => Response.json({}));
    await run(service).catch(() => {});
    expect(service).toHaveBeenCalled();
    for (const [, init] of service.mock.calls) expect(init?.redirect).toBe("error");
  });
});
