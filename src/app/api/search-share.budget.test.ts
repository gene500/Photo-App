import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/shared-limit", () => ({ enforcePaidLimit: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { enforcePaidLimit } from "@/server/shared-limit";
import { budgetCap, clearOwnerCache, monthKey } from "@/server/budget";
import { ADDRESS_SHARE_FRACTION, USER_SHARE_FRACTION } from "@/server/budget-config";
import { clearMapboxCaches } from "@/server/external/mapbox";
import { prisma } from "@/server/db";
import { createTestUser, resetDb } from "../../../tests/helpers/db";
import { GET as geocode } from "./geocode/route";
import { GET as locate } from "./locate/route";
import { GET as retrieve } from "./geocode/retrieve/route";
import { GET as reverse } from "./reverse-geocode/route";
import { POST as directions } from "./directions/route";

/** F21-11: place search and trip-name lookup charge the user's share for the paid calls actually made. */

const G = "mapbox-geocoding" as const;
const SHARE = Math.floor(budgetCap(G)! * USER_SHARE_FRACTION);
const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const NAME = "Arches National Park";
const point = { geometry: { coordinates: [-109.6, 38.7] }, properties: { name: NAME } };

let userId = "";
let suggestFails = false;
const used = async (key: string) => Number((await prisma.rateLimitCounter.findUnique({ where: { key } }))?.count ?? 0);
const shareKey = () => `budget-user:${G}:${monthKey(Date.now())}:${userId}`;
const shareUsed = () => used(shareKey());
const globalUsed = () => used(`budget:${G}:${monthKey(Date.now())}`);

const upstream = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  // The first area pass (towns) finds nothing, so the second (regions) is asked too: the dearest area lookup.
  if (url.pathname.endsWith("/forward")) return Response.json({ features: url.searchParams.get("types")?.startsWith("place") ? [] : [point] });
  if (url.pathname.endsWith("/suggest")) {
    if (suggestFails) return new Response("no", { status: 500 });
    return Response.json({ suggestions: [{ name: NAME, mapbox_id: "abc", feature_type: "poi", poi_category: ["park"], place_formatted: "Utah" }] });
  }
  if (url.pathname.startsWith("/directions/v5/")) {
    return Response.json({ code: "Ok", routes: [{ geometry: { coordinates: [[-109.6, 38.7], [-109.5, 38.8]] }, legs: [{ distance: 1, duration: 1 }], distance: 1, duration: 1 }] });
  }
  return Response.json({ features: [point] });
});

/** The x-forwarded-for of the requests below; "" sends none. */
let address = "";
const from = (): Record<string, string> => (address ? { "x-forwarded-for": address } : {});
const addressRows = (product: string) => prisma.rateLimitCounter.findMany({ where: { key: { startsWith: `budget-ip:${product}:` } }, orderBy: { key: "asc" } });
const get = (route: typeof geocode, path: string) => route(new Request(`http://localhost/api/${path}`, { headers: from() }));
const search = () => get(geocode, `geocode?q=arches&session=${SESSION}`);
const find = () => get(locate, `locate?q=${encodeURIComponent(NAME)}`);

describe("paid search routes and the user's share", () => {
  const savedOwner = process.env.OWNER_EMAIL;
  beforeEach(async () => {
    await resetDb();
    clearMapboxCaches();
    clearOwnerCache();
    delete process.env.OWNER_EMAIL;
    delete process.env.EXTERNAL_APIS_FAKE;
    process.env.MAPBOX_TOKEN = "test-token";
    suggestFails = false;
    address = "";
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

  it("locate charges all four paid calls it makes, and nothing when answered from the cache", async () => {
    expect((await find()).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(4);
    expect(await globalUsed()).toBe(4);
    expect(await shareUsed()).toBe(4);
    expect((await find()).status).toBe(200);
    expect(await shareUsed()).toBe(4);
  });

  it("geocode charges one unit for a search, and two when the fallback geocoder runs", async () => {
    expect((await search()).status).toBe(200);
    expect(await shareUsed()).toBe(1);
    expect((await search()).status).toBe(200); // cached
    expect(await shareUsed()).toBe(1);
    clearMapboxCaches();
    suggestFails = true;
    expect((await search()).status).toBe(200);
    expect(await shareUsed()).toBe(3);
    expect(await globalUsed()).toBe(3);
  });

  it.each([["geocode", search, 1], ["locate", find, 4]] as const)("%s counts its paid calls against the asking address too (A98)", async (_name, call, units) => {
    address = "203.0.113.7";
    expect((await call()).status).toBe(200);
    expect((await addressRows(G)).map((r) => Number(r.count))).toEqual([units]);
  });

  it.each([["geocode", search], ["locate", find]] as const)("%s answers 429 with Retry-After and makes no paid call once the share is used up", async (_name, call) => {
    await prisma.rateLimitCounter.create({ data: { key: shareKey(), count: SHARE, resetAt: Date.now() + 86_400_000 } });
    const res = await call();
    expect(res.status).toBe(429);
    expect((await res.json()).error).toContain("your share");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(upstream).not.toHaveBeenCalled();
  });
});

/** F21-74: directions, click-to-name and picking a suggestion charge only for paid calls really made, so cached answers stay free. */

const directionsCall = (lng: number) =>
  directions(new Request("http://localhost/api/directions", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", ...from() },
    body: JSON.stringify({ coordinates: [[lng, 38.7], [-109.5, 38.8]] }),
  }));
/** `n` picks the thing asked for: the same number is answered from the cache, a new one needs a paid call. */
const pointRoutes = [
  ["directions", "mapbox-directions", (n: number) => directionsCall(-109 - n / 10)],
  ["reverse-geocode", G, (n: number) => get(reverse, `reverse-geocode?lat=${38 + n / 10}&lng=-109.6`)],
  ["geocode/retrieve", G, (n: number) => get(retrieve, `geocode/retrieve?id=abc${n}&session=${SESSION}`)],
] as const;

describe.each(pointRoutes)("/api/%s and the user's share (F21-74)", (name, product, call) => {
  const savedOwner = process.env.OWNER_EMAIL;
  const userKey = () => `budget-user:${product}:${monthKey(Date.now())}:${userId}`;
  const totalKey = () => `budget:${product}:${monthKey(Date.now())}`;
  const fill = (key: string, count: number) =>
    prisma.rateLimitCounter.upsert({ where: { key }, create: { key, count, resetAt: Date.now() + 86_400_000 }, update: { count } });

  beforeEach(async () => {
    await resetDb();
    clearMapboxCaches();
    clearOwnerCache();
    delete process.env.OWNER_EMAIL;
    delete process.env.EXTERNAL_APIS_FAKE;
    process.env.MAPBOX_TOKEN = "test-token";
    upstream.mockClear();
    vi.mocked(enforcePaidLimit).mockClear();
    vi.stubGlobal("fetch", upstream);
    userId = (await createTestUser()).id;
    vi.mocked(getCurrentUserId).mockResolvedValue(userId);
    address = "";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MAPBOX_TOKEN;
    if (savedOwner !== undefined) process.env.OWNER_EMAIL = savedOwner;
  });

  it("counts the paid call against the asking address, one allowance for a whole IPv6 /64 (A98)", async () => {
    address = "2001:db8:1:2::1";
    expect((await call(1)).status).toBe(200);
    address = "2001:db8:1:2:ffff:ffff:ffff:ffff";
    expect((await call(2)).status).toBe(200);
    expect((await addressRows(product)).map((r) => Number(r.count))).toEqual([2]);
    address = "203.0.113.7";
    expect((await call(3)).status).toBe(200);
    expect(await addressRows(product)).toHaveLength(2);
  });

  it("refuses an address that has used its allowance, with the reset date, spending nothing else (A98)", async () => {
    address = "203.0.113.7";
    expect((await call(1)).status).toBe(200);
    const [row] = await addressRows(product);
    await fill(row!.key, Math.floor(budgetCap(product)! * ADDRESS_SHARE_FRACTION));
    const res = await call(2);
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/^This network has reached this month's limit for .+\. It resets on [A-Z][a-z]+ 1, \d{4} \(UTC\)\.$/);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await used(userKey())).toBe(1);
    expect(await used(totalKey())).toBe(1);
  });

  it("charges one unit for the paid call and nothing for the cached answer, and still counts both against the minute limit", async () => {
    expect((await call(1)).status).toBe(200);
    expect((await call(1)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await used(userKey())).toBe(1);
    expect(await used(totalKey())).toBe(1);
    expect(vi.mocked(enforcePaidLimit).mock.calls).toEqual([[name.replace("/", "-"), userId], [name.replace("/", "-"), userId]]);
  });

  it("with the shared monthly budget used up, still serves a cached answer and refuses only a new paid call", async () => {
    expect((await call(1)).status).toBe(200);
    await fill(totalKey(), budgetCap(product)!);
    expect((await call(1)).status).toBe(200);
    const res = await call(2);
    expect(res.status).toBe(429);
    expect((await res.json()).error).toContain("This month's limit");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  // R3-G1: a cached answer is refused exactly like a new one once the account's own share is used up (no cache probing).
  it("with the user's share used up, refuses a cached answer exactly like a new paid call", async () => {
    expect((await call(1)).status).toBe(200);
    await fill(userKey(), Math.floor(budgetCap(product)! * USER_SHARE_FRACTION));
    for (const n of [1, 2]) {
      const res = await call(n);
      expect(res.status).toBe(429);
      expect((await res.json()).error).toContain("your share");
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
