import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LngLat } from "@/lib/types";
import { prisma } from "../db";
import { budgetCap, clearOwnerCache, monthEnd, monthKey } from "../budget";
import { USER_SHARE_FRACTION, type BudgetProduct } from "../budget-config";
import { resetDb } from "../../../tests/helpers/db";
import { clearMapboxCaches, geocode, getDirections, getDurationMatrix, retrievePlace, reverseGeocode, searchPlaces } from "./mapbox";

/** R3-G1: an account whose share is used up is refused on a cached answer exactly as on an uncached one. */
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const makeUser = (name: string) => prisma.user.create({ data: { email: `${name}@example.com`, passwordHash: "x" } });
const useUpShare = (p: BudgetProduct, userId: string) =>
  prisma.rateLimitCounter.create({ data: { key: `budget-user:${p}:${monthKey(Date.now())}:${userId}`, count: Math.floor(budgetCap(p)! * USER_SHARE_FRACTION), resetAt: monthEnd(Date.now()) } });
const payer = (userId: string) => ({ payer: { userId, address: null } });
const spots = (n: number): LngLat[] => Array.from({ length: n }, (_, i) => [-119 + i / 100, 37]);

const service = () =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.includes("directions-matrix")) {
      const n = url.pathname.split("/").pop()!.split(";").length;
      return json({ code: "Ok", durations: Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : 5))) });
    }
    if (url.pathname.includes("directions/v5")) return json({ code: "Ok", routes: [{ geometry: { coordinates: [[0, 0], [1, 1]] }, legs: [{ distance: 1, duration: 1 }], distance: 1, duration: 1 }] });
    if (url.pathname.includes("retrieve")) return json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "X" } }] });
    if (url.pathname.includes("suggest")) return json({ suggestions: [{ name: "Y", mapbox_id: "id1" }] });
    return json({ features: [{ geometry: { coordinates: [1, 2] }, properties: { name: "Z" } }] });
  });

beforeEach(async () => {
  await resetDb();
  clearMapboxCaches();
  clearOwnerCache();
  delete process.env.OWNER_EMAIL;
  delete process.env.EXTERNAL_APIS_FAKE;
  process.env.MAPBOX_TOKEN = "test-token";
});
afterEach(() => delete process.env.MAPBOX_TOKEN);

describe("cached Mapbox answers and a used-up share (R3-G1)", () => {
  it("refuses a drive-time subset hit like a miss", async () => {
    const a = await makeUser("a");
    const b = await makeUser("b");
    const f = service();
    await getDurationMatrix(spots(3), f as never, payer(a.id));
    await useUpShare("mapbox-matrix", b.id);
    await expect(getDurationMatrix(spots(2), f as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
    await expect(getDurationMatrix([spots(2)[0]!, [-100, 30]], f as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
  });

  it("refuses cached directions, geocode, search, retrieve and reverse answers", async () => {
    const a = await makeUser("a");
    const b = await makeUser("b");
    const f = service();
    const route = [[-119, 37], [-118, 38]] as LngLat[];
    await getDirections(route, f as never, payer(a.id));
    await geocode("Zion", {}, f as never);
    await searchPlaces("Zion", { sessionToken: "s" }, f as never);
    await retrievePlace("id1", "s", f as never);
    await reverseGeocode({ lat: 1, lng: 2 }, f as never);
    await useUpShare("mapbox-directions", b.id);
    await useUpShare("mapbox-geocoding", b.id);
    await expect(getDirections(route, f as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
    await expect(geocode("Zion", payer(b.id), f as never)).rejects.toMatchObject({ status: 429 });
    await expect(searchPlaces("Zion", { sessionToken: "s", ...payer(b.id) }, f as never)).rejects.toMatchObject({ status: 429 });
    await expect(retrievePlace("id1", "s", f as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
    await expect(reverseGeocode({ lat: 1, lng: 2 }, f as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
  });

  it("still answers a cached hit for an account with room, without a new call or charge", async () => {
    const a = await makeUser("a");
    const f = service();
    await geocode("Zion", payer(a.id), f as never);
    const calls = f.mock.calls.length;
    await geocode("Zion", payer(a.id), f as never);
    expect(f.mock.calls.length).toBe(calls);
    expect((await prisma.rateLimitCounter.findUnique({ where: { key: `budget-user:mapbox-geocoding:${monthKey(Date.now())}:${a.id}` } }))?.count).toBe(1);
  });
});

describe("joining a lookup in flight and a used-up share (R5S-6)", () => {
  it("refuses a caller whose share is used up while another account's identical lookup is pending", async () => {
    const a = await makeUser("a");
    const b = await makeUser("b");
    await useUpShare("mapbox-directions", b.id);
    const route = [[-119, 37], [-118, 38]] as LngLat[];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = vi.fn(async () => {
      await gate;
      return json({ code: "Ok", routes: [{ geometry: { coordinates: [[0, 0], [1, 1]] }, legs: [{ distance: 1, duration: 1 }], distance: 1, duration: 1 }] });
    });
    const first = getDirections(route, slow as never, payer(a.id));
    await new Promise((r) => setTimeout(r, 50));
    await expect(getDirections(route, slow as never, payer(b.id))).rejects.toMatchObject({ status: 429 });
    release();
    await first;
    expect(slow).toHaveBeenCalledTimes(1);
  });
});
