import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteResult } from "@/lib/types";
import { createShareToken, linkMapStatus, shareStatus } from "@/server/share";
import { addStop, reorderStops } from "@/server/stops";
import { createTrip, updateTrip } from "@/server/trips";
import { prisma } from "@/server/db";
import { createTestUser, resetDb, sampleTripInput } from "../../../../tests/helpers/db";

const getDirections = vi.fn();
vi.mock("@/server/external/mapbox", () => ({ getDirections: (...a: unknown[]) => getDirections(...a) }));

const mapLoadState = vi.fn();
vi.mock("@/server/budget", () => ({ mapLoadState: () => mapLoadState() }));

import { verifyUsagePass } from "@/server/usage-pass";
import SharedTripPage from "./page";

const route: RouteResult = { geometry: [[-120, 36], [-119, 37]], distance: 1000, duration: 600, legs: [{ distance: 1000, duration: 600 }] };
const spot = (name: string, lat: number, lng: number) => ({ name, lat, lng, source: "manual" as const, lightPref: "any" as const, priority: "normal" as const, dwellMinutes: 30 });

/** What the share page hands its view for a token: the stops in order and the route it was fetched for. */
async function render(token: string) {
  const el = (await SharedTripPage({ params: Promise.resolve({ token }) } as never)) as { props: { trip: { stops: { name: string }[] }; route: RouteResult | null; mapAllowed: boolean; usagePass?: string } };
  return el.props;
}

describe("share page follows the owner's saved stop order", () => {
  beforeEach(async () => {
    await resetDb();
    getDirections.mockReset();
    mapLoadState.mockReset();
    mapLoadState.mockResolvedValue("ok");
    getDirections.mockResolvedValue(route);
  });

  it("returns the stops in the new order, with the route fetched for that order, after the owner saves an Optimize", async () => {
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const a = (await addStop(user.id, trip.id, spot("A", 36, -120)))!;
    const b = (await addStop(user.id, trip.id, spot("B", 37, -119)))!;
    const c = (await addStop(user.id, trip.id, spot("C", 38, -118)))!;
    const token = (await createShareToken(user.id, trip.id))!;

    const before = await render(token);
    expect(before.trip.stops.map((s) => s.name)).toEqual(["A", "B", "C"]);
    expect(getDirections).toHaveBeenLastCalledWith([[-120, 36], [-119, 37], [-118, 38]], undefined, { payer: { userId: user.id, address: null } });

    // What the editor's Optimize saves: the new order, then the optimized mark.
    await reorderStops(user.id, trip.id, [c.id, a.id, b.id]);
    await updateTrip(user.id, trip.id, { routeOptimizedFor: "v1:0123456789abcdef" });

    const after = await render(token);
    expect(after.trip.stops.map((s) => s.name)).toEqual(["C", "A", "B"]);
    expect(getDirections).toHaveBeenLastCalledWith([[-118, 38], [-120, 36], [-119, 37]], undefined, { payer: { userId: user.id, address: null } });
    expect(after.route).toEqual(route);
    // The mark itself is the owner's private state.
    expect(JSON.stringify(after.trip)).not.toContain("routeOptimizedFor");
  });

  it("carries a valid signed pass for the map usage ping", async () => {
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const token = (await createShareToken(user.id, trip.id))!;
    expect(verifyUsagePass((await render(token)).usagePass).ok).toBe(true);
  });

  it("mints an anonymous pass tied to this share token, not a signed-in one", async () => {
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const token = (await createShareToken(user.id, trip.id))!;
    const other = (await createShareToken(user.id, (await createTrip(user.id, sampleTripInput)).id))!;
    const a = verifyUsagePass((await render(token)).usagePass);
    const b = verifyUsagePass((await render(token)).usagePass);
    const c = verifyUsagePass((await render(other)).usagePass);
    expect(a).toMatchObject({ ok: true, signedIn: false });
    if (!a.ok || !b.ok || !c.ok) throw new Error("unreachable");
    expect(a.tokenKey).toBeTruthy();
    expect(a.tokenKey).toBe(b.tokenKey);
    expect(c.tokenKey).not.toBe(a.tokenKey);
    expect((await render(token)).usagePass).not.toContain(token);
  });

  it("keeps the live map past the link's daily map loads, and drops it only while the month's total is at warn or worse (SEC-A-1)", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    const user = await createTestUser();
    const link = async () => (await createShareToken(user.id, (await createTrip(user.id, sampleTripInput)).id))!;
    const token = await link();
    const first = verifyUsagePass((await render(token)).usagePass);
    if (!first.ok) throw new Error("unreachable");
    const key = `usage-ping-token-day:${first.tokenKey}`;
    await prisma.rateLimitCounter.create({ data: { key, count: 99, resetAt: Date.now() + 3_600_000 } });
    expect((await render(token)).mapAllowed).toBe(true);
    await prisma.rateLimitCounter.update({ where: { key }, data: { count: 100 } });
    expect((await render(token)).mapAllowed).toBe(true);
    mapLoadState.mockResolvedValue("warn");
    const full = await render(token);
    expect(full.mapAllowed).toBe(false);
    expect(full.usagePass).toBeTruthy();
    expect((await render(await link())).mapAllowed).toBe(true);
    await prisma.rateLimitCounter.update({ where: { key }, data: { resetAt: Date.now() - 1 } });
    expect((await render(token)).mapAllowed).toBe(true);
    vi.unstubAllEnvs();
  });

  it("fetches the route to a stop's saved parking lot instead of the stop", async () => {
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const a = (await addStop(user.id, trip.id, spot("A", 36, -120)))!;
    await addStop(user.id, trip.id, spot("B", 37, -119));
    await prisma.stop.update({ where: { id: a.id }, data: { accessLat: 36.01, accessLng: -120.02, accessName: "Lot", accessResolvedAt: new Date() } });
    const token = (await createShareToken(user.id, trip.id))!;
    await render(token);
    expect(getDirections).toHaveBeenLastCalledWith([[-120.02, 36.01], [-119, 37]], undefined, { payer: { userId: user.id, address: null } });
  });

  it("fetches the route to a road end's coordinates, not the stop", async () => {
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const a = (await addStop(user.id, trip.id, spot("A", 36, -120)))!;
    await addStop(user.id, trip.id, spot("B", 37, -119));
    await prisma.stop.update({ where: { id: a.id }, data: { accessLat: 36.02, accessLng: -120.03, accessName: "Road end", accessKind: "road-end", accessTrail: JSON.stringify([[-120.03, 36.02], [-120, 36]]), accessResolvedAt: new Date() } });
    const token = (await createShareToken(user.id, trip.id))!;
    await render(token);
    expect(getDirections).toHaveBeenLastCalledWith([[-120.03, 36.02], [-119, 37]], undefined, { payer: { userId: user.id, address: null } });
  });

  it("asks for the route while the map state is still being read", async () => {
    let release!: (s: string) => void;
    mapLoadState.mockReturnValue(new Promise<string>((r) => (release = r)));
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    await addStop(user.id, trip.id, spot("A", 36, -120));
    await addStop(user.id, trip.id, spot("B", 37, -119));
    const token = (await createShareToken(user.id, trip.id))!;
    const page = render(token);
    try {
      await vi.waitFor(() => expect(getDirections).toHaveBeenCalled(), { timeout: 2_000 });
    } finally {
      release("shared-off");
    }
    expect(await page).toMatchObject({ mapAllowed: false, route });
  });

  it("reads the link's counters while the map state is still being read", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    const token = (await createShareToken(user.id, trip.id))!;
    const reads = vi.spyOn(prisma.rateLimitCounter, "findUnique");
    try {
      for (const [ask, expected] of [[() => linkMapStatus(token), 1], [() => shareStatus(user.id, trip.id), 2]] as const) {
        let release!: (s: string) => void;
        mapLoadState.mockReturnValue(new Promise<string>((r) => (release = r)));
        reads.mockClear();
        const pending = ask();
        try {
          await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(expected), { timeout: 2_000 });
        } finally {
          release("ok");
          await pending;
        }
      }
    } finally {
      reads.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([["ok", true], ["warn", true], ["shared-off", false], ["all-off", false]] as const)("passes mapAllowed for map state %s", async (state, allowed) => {
    mapLoadState.mockResolvedValue(state);
    const user = await createTestUser();
    const trip = await createTrip(user.id, sampleTripInput);
    await addStop(user.id, trip.id, spot("A", 36, -120));
    const token = (await createShareToken(user.id, trip.id))!;
    expect((await render(token)).mapAllowed).toBe(allowed);
  });
});

