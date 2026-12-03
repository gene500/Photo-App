import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/external/place-notices", () => ({ collectPlaceNotices: vi.fn(async () => []) }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/shared-limit", () => ({ enforcePaidLimit: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { budgetCap, clearOwnerCache, monthKey } from "@/server/budget";
import { USER_SHARE_FRACTION } from "@/server/budget-config";
import { clearMapboxCaches } from "@/server/external/mapbox";
import { prisma } from "@/server/db";
import { createTestUser, resetDb } from "../../../../tests/helpers/db";
import { POST } from "./route";

/** F21-77: the user's share is charged for every paid drive-time call, and only for a call really made. */

const M = "mapbox-matrix" as const;
const SHARE = Math.floor(budgetCap(M)! * USER_SHARE_FRACTION);
const coordinates = [[-119.8, 36.7], [-119.7, 36.8], [-119.6, 36.9]];
const origin = { lat: 36.65, lng: -119.85 };
// Three stops and the origin are 16 matrix units.
const WITH_ORIGIN = 16;

let userId = "";
const used = async (key: string) => Number((await prisma.rateLimitCounter.findUnique({ where: { key } }))?.count ?? 0);
const shareKey = () => `budget-user:${M}:${monthKey(Date.now())}:${userId}`;
const shareUsed = () => used(shareKey());
const globalUsed = () => used(`budget:${M}:${monthKey(Date.now())}`);

/** No road leads from the origin (the first of four points) to any stop, so the route asks again without it. */
const upstream = vi.fn(async (input: RequestInfo | URL) => {
  const n = new URL(String(input)).pathname.split("/").pop()!.split(";").length;
  const durations = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : n === 4 && i === 0 ? null : 600)));
  return Response.json({ code: "Ok", durations });
});

const post = (extra: object = {}, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/optimize", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost", ...headers },
    body: JSON.stringify({ coordinates, ...extra }),
  }));

describe("POST /api/optimize and the user's share", () => {
  const savedOwner = process.env.OWNER_EMAIL;
  beforeEach(async () => {
    await resetDb();
    clearMapboxCaches();
    clearOwnerCache();
    delete process.env.OWNER_EMAIL;
    delete process.env.EXTERNAL_APIS_FAKE;
    process.env.MAPBOX_TOKEN = "test-token";
    upstream.mockClear();
    vi.stubGlobal("fetch", upstream);
    userId = (await createTestUser()).id;
    vi.mocked(getCurrentUserId).mockResolvedValue(userId);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MAPBOX_TOKEN;
    if (savedOwner !== undefined) process.env.OWNER_EMAIL = savedOwner;
  });

  it("answers an origin fallback from the first call's stop-to-stop times, and charges that call only", async () => {
    const res = await post({ origin });
    expect(res.status).toBe(200);
    expect((await res.json()).order).toHaveLength(coordinates.length);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await globalUsed()).toBe(WITH_ORIGIN);
    expect(await shareUsed()).toBe(WITH_ORIGIN);
    // The call with a live position is made every time; the fallback still costs nothing.
    expect((await post({ origin })).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await globalUsed()).toBe(2 * WITH_ORIGIN);
    expect(await shareUsed()).toBe(2 * WITH_ORIGIN);
  });

  it("counts every drive-time element against the asking address too (A98)", async () => {
    expect((await post({ origin }, { "x-forwarded-for": "203.0.113.7" })).status).toBe(200);
    const rows = await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: `budget-ip:${M}:` } } });
    expect(rows.map((r) => Number(r.count))).toEqual([WITH_ORIGIN]);
  });

  it("needs no share beyond the first call for an origin fallback", async () => {
    await prisma.rateLimitCounter.create({ data: { key: shareKey(), count: SHARE - WITH_ORIGIN, resetAt: Date.now() + 86_400_000 } });
    expect((await post({ origin })).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await shareUsed()).toBe(SHARE);
  });

  it("refuses a live-position request the share has no room for, without making the call", async () => {
    await prisma.rateLimitCounter.create({ data: { key: shareKey(), count: SHARE - WITH_ORIGIN + 1, resetAt: Date.now() + 86_400_000 } });
    const res = await post({ origin });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toContain("your share");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("neither makes nor charges the fallback call for a client that left during the first one", async () => {
    const gone = new AbortController();
    upstream.mockImplementationOnce(async (input) => {
      gone.abort();
      return upstream.getMockImplementation()!(input);
    });
    const res = await POST(new Request("http://localhost/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ coordinates, origin }),
      signal: gone.signal,
    }));
    expect(res.status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await shareUsed()).toBe(WITH_ORIGIN);
  });

  it("re-plans the unvisited rest after each tick from the drive times it already has (T20.01-1)", async () => {
    const trip = Array.from({ length: 25 }, (_, i) => [-119.8 + i / 100, 36.7]);
    const ask = (coords: number[][], extra: object = {}) =>
      POST(new Request("http://localhost/api/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ coordinates: coords, ...extra }),
      }));
    upstream.mockImplementation(async (input) => {
      const n = new URL(String(input)).pathname.split("/").pop()!.split(";").length;
      return Response.json({ code: "Ok", durations: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : 600))) });
    });
    expect((await ask(trip)).status).toBe(200);
    // The editor's quiet run: from the last visited stop on, keeping the start time.
    for (let done = 1; done < 24; done++) expect((await ask(trip.slice(done - 1), { fixDeparture: true })).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await shareUsed()).toBe(625);
  });

  it("still optimizes from cached drive times once the share is used up", async () => {
    expect((await post()).status).toBe(200);
    await prisma.rateLimitCounter.update({ where: { key: shareKey() }, data: { count: SHARE } });
    expect((await post()).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
