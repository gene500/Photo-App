import { describe, expect, it, vi } from "vitest";
import alertsFixture from "../../../tests/fixtures/nps-alerts.json";
import parksFixture from "../../../tests/fixtures/nps-parks.json";
import { createNpsClient, NPS_ALERTS_TTL_MS, NPS_FAILURE_TTL_MS, NPS_PARKS_TTL_MS } from "./nps-alerts";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
function router(over: Partial<Record<"parks" | "alerts", () => Response>> = {}) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/parks")) return over.parks ? over.parks() : ok(parksFixture);
    return over.alerts ? over.alerts() : ok(alertsFixture);
  });
}
const point = { lat: 37.91, lng: -119.26 };

describe("NPS client", () => {
  it("does nothing and makes no request without a key", async () => {
    const f = router();
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => null });
    expect(await c.alertsForPoints([point])).toEqual([[]]);
    expect(f).not.toHaveBeenCalled();
  });
  it("sends the key as a header (not in the URL) with a User-Agent, and returns closure and road alerts for the nearest park", async () => {
    const f = router();
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "test-key-value" });
    const res = await c.alertsForPoints([point, { lat: 40, lng: -100 }]);
    expect(res[0]).toEqual([
      { kind: "closed", text: "Yosemite National Park: Tioga Road closed for the season (NPS alert)" },
      { kind: "alert", text: "Yosemite National Park: Glacier Point Road closed to vehicles past Badger Pass (NPS alert)" },
      { kind: "alert", text: "Yosemite National Park: Road closed (NPS alert)" },
    ]);
    expect(res[1]).toEqual([]);
    for (const [url, init] of f.mock.calls as unknown as [string, RequestInit][]) {
      expect(url).not.toContain("test-key-value");
      expect(url.startsWith("https://developer.nps.gov/api/v1/")).toBe(true);
      expect((init.headers as Record<string, string>)["X-Api-Key"]).toBe("test-key-value");
      expect((init.headers as Record<string, string>)["User-Agent"]).toMatch(/^RoadTripPhotoPlanner/);
    }
    expect(String(f.mock.calls[1]![0])).toContain("parkCode=yose");
  });
  it("never follows a redirect on a call that carries the key (F21-16)", async () => {
    const f = router();
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k" });
    await c.alertsForPoints([point]);
    expect((f.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => init.redirect)).toEqual(["error", "error"]);
  });
  it("caches parks for a day and alerts for an hour", async () => {
    let t = 0;
    const f = router();
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k", now: () => t });
    await c.alertsForPoints([point]);
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(2);
    t = NPS_ALERTS_TTL_MS + 1;
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(3); // alerts again, parks cached
    t = NPS_PARKS_TTL_MS + 1;
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(5);
  });
  it("asks for up to 500 alerts, and does not trust an answer that was cut off at that limit for a whole hour (F20-06)", async () => {
    let t = 0;
    const row = (alertsFixture as { data: Record<string, unknown>[] }).data[0]!;
    const full = { data: Array.from({ length: 500 }, () => row) };
    const f = router({ alerts: () => ok(full) });
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k", now: () => t });
    await c.alertsForPoints([point]);
    expect(String(f.mock.calls[1]![0])).toContain("limit=500");
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(2); // still cached inside the short window
    t = NPS_FAILURE_TTL_MS + 1;
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(3); // refetched long before the one-hour alert TTL
  });
  it("still caches a complete answer (fewer rows than the limit) for the full hour (F20-06)", async () => {
    let t = 0;
    const f = router();
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k", now: () => t });
    await c.alertsForPoints([point]);
    t = NPS_FAILURE_TTL_MS + 1;
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("yields nothing on a rate limit, a network error or a broken body, and remembers the failure briefly", async () => {
    let t = 0;
    const f = router({ parks: () => new Response("slow down", { status: 429 }) });
    const c = createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k", now: () => t });
    expect(await c.alertsForPoints([point])).toEqual([[]]);
    expect(await c.alertsForPoints([point])).toEqual([[]]);
    expect(f).toHaveBeenCalledTimes(1);
    t = NPS_FAILURE_TTL_MS + 1;
    await c.alertsForPoints([point]);
    expect(f).toHaveBeenCalledTimes(2);

    const boom = createNpsClient({ fetchImpl: (async () => { throw new Error("net"); }) as unknown as typeof fetch, key: () => "k" });
    expect(await boom.alertsForPoints([point])).toEqual([[]]);
    const bad = createNpsClient({ fetchImpl: (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch, key: () => "k" });
    expect(await bad.alertsForPoints([point])).toEqual([[]]);
    const alertsFail = createNpsClient({ fetchImpl: router({ alerts: () => new Response("", { status: 500 }) }) as unknown as typeof fetch, key: () => "k" });
    expect(await alertsFail.alertsForPoints([point])).toEqual([[]]);
  });
});

describe("NPS notice text", () => {
  const park = (parkCode: string, fullName: string) => ({ data: [{ parkCode, fullName, latitude: String(point.lat), longitude: String(point.lng) }] });
  const alert = (title: string) => ({ data: [{ parkCode: "yose", title, category: "Park Closure" }] });
  const notices = async (name: string, title: string) => {
    const f = router({ parks: () => ok(park("yose", name)), alerts: () => ok(alert(title)) });
    return (await createNpsClient({ fetchImpl: f as unknown as typeof fetch, key: () => "k" }).alertsForPoints([point]))[0]!.map((n) => n.text);
  };

  it("keeps the alert title when the park name is very long (F21-23)", async () => {
    const [text] = await notices("P".repeat(300), `Tioga Road closed ${"x".repeat(200)}`);
    expect(text!.length).toBeLessThanOrEqual(110);
    expect(text).toContain(`${"P".repeat(39)}\u2026: Tioga Road closed`);
  });

  it("keeps a short title whole behind a very long park name", async () => {
    expect(await notices("P".repeat(300), "Tioga Road closed")).toEqual([`${"P".repeat(39)}\u2026: Tioga Road closed (NPS alert)`]);
  });

  it("leaves a long real park name whole when the notice fits anyway", async () => {
    const name = "Chesapeake and Ohio Canal National Historical Park";
    expect(await notices(name, "Road closed")).toEqual([`${name}: Road closed (NPS alert)`]);
  });

  it("strips direction overrides and line breaks from the park name and title (F21-24)", async () => {
    expect(await notices("Yose\u202Emite\nPark", "Road\u2066 closed")).toEqual(["Yosemite Park: Road closed (NPS alert)"]);
  });
});
