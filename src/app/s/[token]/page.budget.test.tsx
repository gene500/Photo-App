import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteResult } from "@/lib/types";
import { budgetCap, clearOwnerCache, monthKey } from "@/server/budget";
import { USER_SHARE_FRACTION } from "@/server/budget-config";
import { clearMapboxCaches } from "@/server/external/mapbox";
import { prisma } from "@/server/db";
import { createShareToken } from "@/server/share";
import { addStop } from "@/server/stops";
import { createTrip } from "@/server/trips";
import { createTestUser, resetDb, sampleTripInput } from "../../../../tests/helpers/db";
import SharedTripPage from "./page";

/** F21-53: the route lookup on a public share page is charged to the owner's share of the directions budget. */

const D = "mapbox-directions" as const;
const SHARE = Math.floor(budgetCap(D)! * USER_SHARE_FRACTION);
const answer = () =>
  Response.json({ code: "Ok", routes: [{ geometry: { coordinates: [[-120, 36], [-119, 37]] }, legs: [{ distance: 1000, duration: 600 }], distance: 1000, duration: 600 }] });
const spot = (name: string, lat: number, lng: number) => ({ name, lat, lng, source: "manual" as const, lightPref: "any" as const, priority: "normal" as const, dwellMinutes: 30 });

const render = async (token: string) =>
  ((await SharedTripPage({ params: Promise.resolve({ token }) } as never)) as { props: { route: RouteResult | null } }).props;
const count = async (key: string) => Number((await prisma.rateLimitCounter.findUnique({ where: { key } }))?.count ?? 0);

async function sharedTrip() {
  const user = await createTestUser();
  const trip = await createTrip(user.id, sampleTripInput);
  await addStop(user.id, trip.id, spot("A", 36, -120));
  await addStop(user.id, trip.id, spot("B", 37, -119));
  const token = (await createShareToken(user.id, trip.id))!;
  return { user, token, shareKey: `budget-user:${D}:${monthKey(Date.now())}:${user.id}`, globalKey: `budget:${D}:${monthKey(Date.now())}` };
}

describe("share page route and the owner's directions share", () => {
  const savedOwner = process.env.OWNER_EMAIL;
  beforeEach(async () => {
    await resetDb();
    clearMapboxCaches();
    clearOwnerCache();
    delete process.env.OWNER_EMAIL;
    delete process.env.EXTERNAL_APIS_FAKE;
    process.env.MAPBOX_TOKEN = "test-token";
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MAPBOX_TOKEN;
    if (savedOwner !== undefined) process.env.OWNER_EMAIL = savedOwner;
    else delete process.env.OWNER_EMAIL;
  });

  it("charges no address for a viewer's lookup: neither the viewer's nor the owner's (A98)", async () => {
    const t = await sharedTrip();
    expect((await render(t.token)).route).not.toBeNull();
    expect(await count(t.shareKey)).toBe(1);
    expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "budget-ip:" } } })).toBe(0);
  });

  it("asks once, not on every view, when the trip has no driving route (T20.01-3)", async () => {
    const t = await sharedTrip();
    const owner = await prisma.user.findUniqueOrThrow({ where: { id: t.user.id } });
    process.env.OWNER_EMAIL = owner.email; // the owner has no share limit, so only the app's total stands
    const upstream = vi.fn(async () => Response.json({ code: "NoRoute" }));
    vi.stubGlobal("fetch", upstream);
    for (let i = 0; i < 20; i++) expect((await render(t.token)).route).toBeNull();
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await count(t.globalKey)).toBe(1);
  });

  it("charges the owner once for a real lookup and nothing for a cached one", async () => {
    const t = await sharedTrip();
    expect((await render(t.token)).route).not.toBeNull();
    expect(await count(t.shareKey)).toBe(1);
    expect((await render(t.token)).route).not.toBeNull();
    expect(await count(t.shareKey)).toBe(1);
    expect(await count(t.globalKey)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("draws a straight line, with no paid call, once the owner's share is used up", async () => {
    const t = await sharedTrip();
    await prisma.rateLimitCounter.create({ data: { key: t.shareKey, count: SHARE, resetAt: Date.now() + 86_400_000 } });
    expect((await render(t.token)).route).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(await count(t.globalKey)).toBe(0);
  });
});
