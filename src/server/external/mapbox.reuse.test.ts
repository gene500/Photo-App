import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LngLat } from "@/lib/types";
import { prisma } from "../db";
import { budgetCap, clearOwnerCache, monthEnd, monthKey } from "../budget";
import { USER_SHARE_FRACTION, type BudgetProduct } from "../budget-config";
import { HttpError } from "../http";
import { resetDb } from "../../../tests/helpers/db";
import { clearMapboxCaches, ExternalServiceError, geocode, getDirections, getDurationMatrix, getWalkingTrail, locateArea, retrievePlace, reverseGeocode, searchPlaces } from "./mapbox";

/** Paid Mapbox calls the app can answer without making again (F22.3: drive-time subsets, shared and remembered answers). */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const used = async (key: string) => Number((await prisma.rateLimitCounter.findUnique({ where: { key } }))?.count ?? 0);
const globalUsed = (p: BudgetProduct) => used(`budget:${p}:${monthKey(Date.now())}`);
const shareKey = (p: BudgetProduct, userId: string) => `budget-user:${p}:${monthKey(Date.now())}:${userId}`;
const makeUser = (name: string) => prisma.user.create({ data: { email: `${name}@example.com`, passwordHash: "x" } });
const useUpShare = (p: BudgetProduct, userId: string) =>
  prisma.rateLimitCounter.create({ data: { key: shareKey(p, userId), count: Math.floor(budgetCap(p)! * USER_SHARE_FRACTION), resetAt: monthEnd(Date.now()) } });
const payer = (userId: string) => ({ payer: { userId, address: null } });

/** A matrix whose cell (i, j) depends on the two POINTS asked, not on their positions, as the real service's does. */
const seconds = (a: string, b: string) => (a === b ? 0 : Math.round(Math.abs(Number(a.split(",")[0]) * 997 - Number(b.split(",")[0]) * 131)) + 1);
const matrixService = () =>
  vi.fn(async (input: RequestInfo | URL) => {
    const points = new URL(String(input)).pathname.split("/").pop()!.split(";");
    return json({ code: "Ok", durations: points.map((a, i) => points.map((b, j) => (i === j ? 0 : seconds(a, b)))) });
  });
const spots = (n: number, from = 0): LngLat[] => Array.from({ length: n }, (_, i) => [-119 + (from + i) / 100, 37]);

beforeEach(async () => {
  await resetDb();
  clearMapboxCaches();
  clearOwnerCache();
  delete process.env.OWNER_EMAIL;
  delete process.env.EXTERNAL_APIS_FAKE;
  process.env.MAPBOX_TOKEN = "test-token";
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.MAPBOX_TOKEN;
});

describe("drive times already fetched answer a subset of their points (T20.01-1)", () => {
  it("gives exactly what a fresh call would, with no call and no charge", async () => {
    const user = await makeUser("tick");
    const all = spots(25);
    const service = matrixService();
    await getDurationMatrix(all, service, payer(user.id));
    const tail = [all[24]!, all[3]!, all[7]!, all[8]!];
    const reused = await getDurationMatrix(tail, service, payer(user.id));
    expect(service).toHaveBeenCalledTimes(1);
    expect(await globalUsed("mapbox-matrix")).toBe(625);
    expect(await used(shareKey("mapbox-matrix", user.id))).toBe(625);
    clearMapboxCaches();
    expect(reused).toEqual(await getDurationMatrix(tail, service));
  });

  it("lets a whole day of ticks run on one paid matrix", async () => {
    const user = await makeUser("day");
    const all = spots(25);
    const service = matrixService();
    for (let done = 0; done < 24; done++) await getDurationMatrix(all.slice(done), service, payer(user.id));
    expect(service).toHaveBeenCalledTimes(1);
    expect(await used(shareKey("mapbox-matrix", user.id))).toBe(625);
  });

  it("keeps unreachable pairs unreachable, and repeated points zero apart", async () => {
    const [a, b, c] = spots(3) as [LngLat, LngLat, LngLat];
    const service = vi.fn(async () => json({ code: "Ok", durations: [[0, null, 5], [7, 0, 8], [9, 10, 0]] }));
    await getDurationMatrix([a, b, c], service);
    expect(await getDurationMatrix([a, b, a], service)).toEqual([[0, Infinity, 0], [7, 0, 7], [0, Infinity, 0]]);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it("still answers after the stops have been answered once the share is used up, when the account asked them itself", async () => {
    const user = await makeUser("spent");
    const service = matrixService();
    await getDurationMatrix(spots(5), service, payer(user.id));
    await prisma.rateLimitCounter.delete({ where: { key: shareKey("mapbox-matrix", user.id) } });
    await useUpShare("mapbox-matrix", user.id);
    await expect(getDurationMatrix(spots(3), service, payer(user.id))).resolves.toHaveLength(3);
    expect(service).toHaveBeenCalledTimes(1);
  });

  // R3-G1: an answer another account asked for is refused like a new one, or the used-up account could probe what others asked.
  it("refuses a subset another account's call answered once the share is used up, like a new one", async () => {
    const user = await makeUser("spent");
    const service = matrixService();
    await getDurationMatrix(spots(5), service);
    await useUpShare("mapbox-matrix", user.id);
    await expect(getDurationMatrix(spots(3), service, payer(user.id))).rejects.toMatchObject({ status: 429 });
    expect(service).toHaveBeenCalledTimes(1);
  });

  it("makes a paid call as soon as one point was not fetched before", async () => {
    const service = matrixService();
    await getDurationMatrix(spots(4), service);
    await getDurationMatrix([...spots(3), ...spots(1, 40)], service);
    expect(service).toHaveBeenCalledTimes(2);
    expect(await globalUsed("mapbox-matrix")).toBe(16 + 16);
  });

  it("does not put points from two different answers together", async () => {
    const service = matrixService();
    await getDurationMatrix(spots(2), service);
    await getDurationMatrix(spots(2, 10), service);
    await getDurationMatrix([spots(1)[0]!, spots(1, 10)[0]!], service);
    expect(service).toHaveBeenCalledTimes(3);
  });

  it("never answers a request with the live position from the cache, nor keeps that position for a later one", async () => {
    const service = matrixService();
    await getDurationMatrix(spots(4), service);
    await getDurationMatrix(spots(3), service, { liveStart: true });
    expect(service).toHaveBeenCalledTimes(2);
    clearMapboxCaches();
    await getDurationMatrix(spots(4), service, { liveStart: true });
    await getDurationMatrix(spots(3), service);
    expect(service).toHaveBeenCalledTimes(4);
  });

  it("keeps the stop-to-stop times of a request with the live position: they say nothing about it", async () => {
    const [live, ...stops] = spots(5) as [LngLat, LngLat, LngLat, LngLat, LngLat];
    const service = matrixService();
    await getDurationMatrix([live, ...stops], service, { liveStart: true });
    const reused = await getDurationMatrix([stops[2]!, stops[0]!, stops[3]!], service);
    expect(service).toHaveBeenCalledTimes(1);
    await getDurationMatrix([live, stops[0]!], service);
    expect(service).toHaveBeenCalledTimes(2);
    clearMapboxCaches();
    expect(reused).toEqual(await getDurationMatrix([stops[2]!, stops[0]!, stops[3]!], service));
  });

  it("keeps drive times for a trip day (12 hours), then asks again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T06:00:00Z"));
    const service = matrixService();
    await getDurationMatrix(spots(4), service);
    vi.setSystemTime(new Date("2026-11-10T17:59:00Z"));
    await getDurationMatrix(spots(3), service);
    expect(service).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-11-10T18:01:00Z"));
    await getDurationMatrix(spots(3), service);
    expect(service).toHaveBeenCalledTimes(2);
  });
});

describe("a route that can never be found is remembered (T20.01-3)", () => {
  const stops: LngLat[] = [[-109.6, 38.7], [-157.8, 21.3]];
  it.each([
    ["NoRoute", 200, "No driving route found between these points"],
    ["NoSegment", 200, "Routing failed. Please try again."],
    ["InvalidInput", 422, "Routing failed. Please try again."],
  ])("%s costs one call, then fails the same way for free", async (code, status, message) => {
    const user = await makeUser("noroute");
    const service = vi.fn(async () => json({ code }, status));
    for (let i = 0; i < 5; i++) await expect(getDirections(stops, service, payer(user.id))).rejects.toThrow(message);
    expect(service).toHaveBeenCalledTimes(1);
    expect(await globalUsed("mapbox-directions")).toBe(1);
    expect(await used(shareKey("mapbox-directions", user.id))).toBe(1);
  });

  it("is asked again after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T06:00:00Z"));
    const service = vi.fn(async () => json({ code: "NoRoute" }));
    await expect(getDirections(stops, service)).rejects.toThrow();
    vi.setSystemTime(new Date("2026-11-10T06:59:00Z"));
    await expect(getDirections(stops, service)).rejects.toThrow();
    expect(service).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-11-10T07:01:00Z"));
    await expect(getDirections(stops, service)).rejects.toThrow();
    expect(service).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a server error", () => json({}, 500)],
    ["a server error naming NoRoute", () => json({ code: "NoRoute" }, 503)],
    ["a rate limit", () => json({ code: "NoRoute" }, 429)],
    ["a refused key", () => json({ message: "Not Authorized" }, 401)],
    ["an unreadable answer", () => new Response("<html>")],
  ])("does not remember %s", async (_label, answer) => {
    const service = vi.fn(async () => answer());
    await expect(getDirections(stops, service)).rejects.toThrow(ExternalServiceError);
    await expect(getDirections(stops, service)).rejects.toThrow(ExternalServiceError);
    expect(service).toHaveBeenCalledTimes(2);
  });

  it("does not remember a refused budget", async () => {
    const user = await makeUser("broke");
    await useUpShare("mapbox-directions", user.id);
    const service = vi.fn(async () => json({ code: "NoRoute" }));
    await expect(getDirections(stops, service, payer(user.id))).rejects.toMatchObject({ status: 429 });
    await expect(getDirections(stops, service)).rejects.toThrow("No driving route found");
    expect(service).toHaveBeenCalledTimes(1);
  });
});

/** An upstream that answers only when told to, so that every request is in flight at the same time. */
function held(answer: () => Response) {
  const waiting: (() => void)[] = [];
  const service = vi.fn(() => new Promise<Response>((resolve) => waiting.push(() => resolve(answer()))));
  const release = async () => {
    // Long enough for every caller to have reached the upstream (or joined someone who has).
    await new Promise((r) => setTimeout(r, 100));
    while (waiting.length) {
      waiting.shift()!();
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { service: service as unknown as typeof fetch & typeof service, release };
}

const route = { code: "Ok", routes: [{ geometry: { coordinates: [[0, 0], [1, 1]] }, legs: [{ distance: 1000, duration: 60 }], distance: 1000, duration: 60 }] };
const features = { features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "Spot" } }] };

type Ask = (f: typeof fetch, opts: { payer: { userId: string; address: null } }) => Promise<unknown>;
const CALLERS: [string, BudgetProduct, number, unknown, Ask][] = [
  ["directions", "mapbox-directions", 1, route, (f, o) => getDirections([[0, 0], [1, 1]], f, o)],
  ["a walking trail", "mapbox-directions", 1, route, (f, o) => getWalkingTrail([0, 0], [1, 1], f, o)],
  ["a matrix", "mapbox-matrix", 4, { code: "Ok", durations: [[0, 1], [2, 0]] }, (f, o) => getDurationMatrix([[0, 0], [1, 1]], f, o)],
  ["geocode", "mapbox-geocoding", 1, features, (f, o) => geocode("arch", o, f)],
  ["an area", "mapbox-geocoding", 1, features, (f, o) => locateArea("arch", f, o)],
  ["a search", "mapbox-geocoding", 1, { suggestions: [{ name: "Arch", mapbox_id: "a1" }] }, (f, o) => searchPlaces("arch", { sessionToken: crypto.randomUUID(), ...o }, f)],
  ["a retrieve", "mapbox-geocoding", 1, features, (f, o) => retrievePlace("a1", "s1", f, o)],
  ["a reverse lookup", "mapbox-geocoding", 1, features, (f, o) => reverseGeocode({ lat: 1, lng: 2 }, f, o)],
];

describe("identical lookups at the same moment share one paid call (T20.01-4)", () => {
  it.each(CALLERS)("%s", async (_label, product, units, body, ask) => {
    const user = await makeUser("parallel");
    const { service, release } = held(() => json(body));
    const calls = Promise.all(Array.from({ length: 10 }, () => ask(service, payer(user.id))));
    await release();
    const answers = await calls;
    expect(service).toHaveBeenCalledTimes(1);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(await globalUsed(product)).toBe(units);
    expect(await used(shareKey(product, user.id))).toBe(units);
  });

  it("never passes the first caller's budget refusal to another, who pays for the call instead", async () => {
    const [broke, fine, third] = [await makeUser("broke"), await makeUser("fine"), await makeUser("third")];
    await useUpShare("mapbox-directions", broke.id);
    const { service, release } = held(() => json(route));
    const results = Promise.allSettled([broke, fine, third].map((u) => getDirections([[0, 0], [1, 1]], service, payer(u.id))));
    await release();
    const [a, b, c] = await results;
    expect(a).toMatchObject({ status: "rejected", reason: expect.any(HttpError) });
    expect(b!.status).toBe("fulfilled");
    expect(c!.status).toBe("fulfilled");
    expect(service).toHaveBeenCalledTimes(1);
    expect(await used(shareKey("mapbox-directions", fine.id)) + await used(shareKey("mapbox-directions", third.id))).toBe(1);
  });

  it("refuses a caller with nothing left even while another is paying for the same lookup (R5S-6)", async () => {
    const [fine, broke] = [await makeUser("fine"), await makeUser("broke")];
    await useUpShare("mapbox-directions", broke.id);
    const { service, release } = held(() => json(route));
    const results = Promise.allSettled([fine, broke].map((u) => getDirections([[0, 0], [1, 1]], service, payer(u.id))));
    await release();
    expect((await results).map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it.each(CALLERS)("%s: a caller with nothing left is refused while another pays for the same lookup (in-flight gate)", async (_label, product, _units, body, ask) => {
    const [fine, broke] = [await makeUser("fine"), await makeUser("broke")];
    await useUpShare(product, broke.id);
    const { service, release } = held(() => json(body));
    const results = Promise.allSettled([fine, broke].map((u) => ask(service, payer(u.id))));
    await release();
    expect((await results).map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(service).toHaveBeenCalledTimes(1);
  });

  it("shares a provider failure rather than paying for it again", async () => {
    const { service, release } = held(() => json({}, 500));
    const results = Promise.allSettled([1, 2, 3].map(() => getDirections([[0, 0], [1, 1]], service)));
    await release();
    expect((await results).map((r) => r.status === "rejected" && r.reason instanceof ExternalServiceError)).toEqual([true, true, true]);
    expect(service).toHaveBeenCalledTimes(1);
    expect(await globalUsed("mapbox-directions")).toBe(1);
  });

  it("asks again once the shared call has ended in a passing failure", async () => {
    const service = vi.fn(async () => json({}, 500));
    await expect(getDirections([[0, 0], [1, 1]], service)).rejects.toThrow();
    await expect(getDirections([[0, 0], [1, 1]], service)).rejects.toThrow();
    expect(service).toHaveBeenCalledTimes(2);
  });

  it("does not share requests that carry the live position", async () => {
    const { service, release } = held(() => json({ code: "Ok", durations: [[0, 1], [2, 0]] }));
    const results = Promise.all([1, 2].map(() => getDurationMatrix([[0, 0], [1, 1]], service, { liveStart: true })));
    await release();
    await results;
    expect(service).toHaveBeenCalledTimes(2);
  });
});
