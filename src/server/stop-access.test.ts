import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/hike/service", () => ({ lookupHikeStatus: vi.fn() }));
vi.mock("@/server/hike/road-end-lookup", async (orig) => ({ ...(await orig<typeof import("@/server/hike/road-end-lookup")>()), lookupRoadEnd: vi.fn() }));
vi.mock("@/server/external/mapbox", async (orig) => ({ ...(await orig<typeof import("@/server/external/mapbox")>()), getWalkingTrail: vi.fn() }));
vi.mock("@/lib/access-trail", async (orig) => ({ ...(await orig<typeof import("@/lib/access-trail")>()), serializeAccessTrail: vi.fn((await orig<typeof import("@/lib/access-trail")>()).serializeAccessTrail) }));
import { lookupHikeStatus } from "@/server/hike/service";
import { lookupRoadEnd } from "@/server/hike/road-end-lookup";
import { getWalkingTrail, ExternalServiceError } from "@/server/external/mapbox";
import { HttpError } from "./http-error";
import { parseAccessTrail, serializeAccessTrail } from "@/lib/access-trail";
import { prisma } from "./db";
import { addStop } from "./stops";
import { createTrip } from "./trips";
import { ACCESS_DEADLINE_MS, ACCESS_MAX_MS, resolveStopAccess } from "./stop-access";
import { DEFAULT_TIMEOUT_MS } from "@/lib/api-client";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

const hike = (access: { lat: number; lng: number; name: string | null } | null) =>
  ({ distanceMeters: 1234.6, geometry: [[-119.5, 37]], source: "osm", attribution: "x", access }) as never;

/** Who a lookup is charged to; no address unless a test is about it. */
const asker = (userId: string, address: string | null = null) => ({ userId, address });

async function oneStop() {
  const user = await createTestUser();
  const trip = await createTrip(user.id, sampleTripInput);
  const stop = (await addStop(user.id, trip.id, { name: "a", lat: 37, lng: -119.5, source: "manual" }))!;
  return { user, stop };
}

describe("resolveStopAccess", () => {
  beforeEach(async () => {
    await resetDb();
    vi.mocked(lookupHikeStatus).mockReset();
    vi.mocked(lookupRoadEnd).mockReset();
    vi.mocked(getWalkingTrail).mockReset();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: null, failed: false });
    vi.mocked(lookupRoadEnd).mockResolvedValue({ result: { kind: "none" }, failed: false });
  });

  it("answers an editor without the owner's photo URL (SEC2-B1)", async () => {
    const { user, stop } = await oneStop();
    await prisma.stop.update({ where: { id: stop.id }, data: { photoUrl: "/api/uploads/o.png" } });
    const editor = await createTestUser();
    await prisma.tripMember.create({ data: { tripId: stop.tripId, userId: editor.id, role: "editor", invitedById: user.id } });
    expect((await resolveStopAccess(asker(editor.id), stop.id))!.photoUrl).toBeNull();
    expect((await resolveStopAccess(asker(user.id), stop.id))!.photoUrl).toBe("/api/uploads/o.png");
  });

  it("charges the walking path to the account and the address that asked (A98)", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupRoadEnd).mockResolvedValue({ result: { kind: "road-end", point: [-119.5, 37.0097], trail: null, walkMeters: 1070 }, failed: false } as never);
    vi.mocked(getWalkingTrail).mockResolvedValue(null);
    await resolveStopAccess(asker(user.id, "203.0.113.7"), stop.id);
    expect(vi.mocked(getWalkingTrail).mock.calls[0]![3]).toEqual({ payer: { userId: user.id, address: "203.0.113.7" } });
  });

  it("saves the lot and marks the lookup finished", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "North lot" }), failed: false });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out?.access).toEqual({ lat: 37.01, lng: -119.51, name: "North lot", walkMeters: 1235, kind: "lot", trail: null }); // the hike's walk length, rounded
    expect(out?.accessResolvedAt).not.toBeNull();
  });

  it("marks finished with no lot when the hike has none", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike(null), failed: false });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out?.access).toBeNull();
    expect(out?.accessResolvedAt).not.toBeNull();
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessWalkMeters).toBeNull();
  });

  it("marks finished when there is no hike at all", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: null, failed: false });
    expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).not.toBeNull();
  });

  it("gives up at its own deadline (before the client's timeout) and still saves the answer when it arrives later (T20.02-6)", async () => {
    expect(ACCESS_DEADLINE_MS).toBeLessThan(DEFAULT_TIMEOUT_MS);
    const { user, stop } = await oneStop();
    let answer!: (v: Awaited<ReturnType<typeof lookupHikeStatus>>) => void;
    vi.mocked(lookupHikeStatus).mockReturnValue(new Promise((r) => { answer = r; }));
    const out = await resolveStopAccess(asker(user.id), stop.id, 30);
    expect(out).toMatchObject({ id: stop.id, access: null, accessResolvedAt: null });
    answer({ hike: hike({ lat: 37.01, lng: -119.51, name: "Late lot" }), failed: false });
    await vi.waitFor(async () => expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessName).toBe("Late lot"));
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessResolvedAt).not.toBeNull();
  });

  it("hands the running lookup to `defer`, so the server stays up until it is saved (T20.02-6)", async () => {
    const { user, stop } = await oneStop();
    let answer!: (v: Awaited<ReturnType<typeof lookupHikeStatus>>) => void;
    vi.mocked(lookupHikeStatus).mockReturnValue(new Promise((r) => { answer = r; }));
    const deferred: Promise<unknown>[] = [];
    await resolveStopAccess(asker(user.id), stop.id, 20, (work) => { deferred.push(work); });
    expect(deferred).toHaveLength(1);
    answer({ hike: hike({ lat: 37.01, lng: -119.51, name: "Late lot" }), failed: false });
    await deferred[0];
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessName).toBe("Late lot");
  });

  it("hands `defer` a promise that never rejects, even on a refusal", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupRoadEnd).mockRejectedValue(new HttpError(429, "Not now", 30));
    const deferred: Promise<unknown>[] = [];
    await expect(resolveStopAccess(asker(user.id), stop.id, 500, (work) => { deferred.push(work); })).rejects.toMatchObject({ status: 429 });
    await expect(deferred[0]).resolves.toBeUndefined();
  });

  it("does not save a late answer over a stop that has moved (T20.02-6)", async () => {
    const { user, stop } = await oneStop();
    let answer!: (v: Awaited<ReturnType<typeof lookupHikeStatus>>) => void;
    vi.mocked(lookupHikeStatus).mockReturnValue(new Promise((r) => { answer = r; }));
    const deferred: Promise<unknown>[] = [];
    await resolveStopAccess(asker(user.id), stop.id, 20, (work) => { deferred.push(work); });
    await prisma.stop.update({ where: { id: stop.id }, data: { lat: 38 } });
    answer({ hike: hike({ lat: 37.01, lng: -119.51, name: "Old lot" }), failed: false });
    await deferred[0];
    expect(await prisma.stop.findUnique({ where: { id: stop.id } })).toMatchObject({ lat: 38, accessName: null, accessResolvedAt: null });
  });

  it("never logs query text from a database error (F20-09)", async () => {
    const { user, stop } = await oneStop();
    const err = Object.assign(new Error("Invalid `prisma.stop.findFirst()` invocation:\nSELECT secret FROM User WHERE email = 'a@b.c'"), { name: "PrismaClientKnownRequestError" });
    vi.mocked(lookupHikeStatus).mockRejectedValue(err);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).toBeNull();
      const logged = spy.mock.calls.flat().map(String).join("\n");
      expect(logged).toContain("PrismaClientKnownRequestError");
      expect(logged).not.toContain("SELECT secret");
      expect(logged).not.toContain("a@b.c");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not look up again, or spend, for a stop whose lookup already finished (F20-07)", async () => {
    const { user, stop } = await oneStop();
    await prisma.stop.update({ where: { id: stop.id }, data: { accessResolvedAt: new Date() } });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out).toMatchObject({ id: stop.id, accessResolvedAt: expect.anything() });
    expect(lookupHikeStatus).not.toHaveBeenCalled();
    expect(lookupRoadEnd).not.toHaveBeenCalled();
    expect(getWalkingTrail).not.toHaveBeenCalled();
  });

  it("runs the lookup once even when the first caller gave up at its deadline and a retry follows (F20-08)", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockImplementation(
      () => new Promise((r) => setTimeout(() => r({ hike: hike({ lat: 37.01, lng: -119.51, name: "Slow lot" }), failed: false }), 80)),
    );
    const first = await resolveStopAccess(asker(user.id), stop.id, 10);
    expect(first).toMatchObject({ access: null, accessResolvedAt: null }); // gave up, nothing saved yet
    const retry = await resolveStopAccess(asker(user.id), stop.id, 2000); // joins the lookup that is still running
    expect(lookupHikeStatus).toHaveBeenCalledTimes(1);
    expect(retry?.access?.name).toBe("Slow lot");
  });

  it("leaves everything null when the service failed", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: null, failed: true });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out).toMatchObject({ id: stop.id, access: null, accessResolvedAt: null });
  });

  it("leaves accessResolvedAt null when the hike came back but the lookup failed (OSM down, NPS answered)", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike(null), failed: true });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out).toMatchObject({ access: null, accessResolvedAt: null });
  });

  it("returns null and writes nothing for another user's stop", async () => {
    const { stop } = await oneStop();
    const other = await createTestUser();
    expect(await resolveStopAccess(asker(other.id), stop.id)).toBeNull();
    expect(lookupHikeStatus).not.toHaveBeenCalled();
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessResolvedAt).toBeNull();
  });

  it("does not overwrite when the stop moved during the lookup", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockImplementation(async () => {
      await prisma.stop.update({ where: { id: stop.id }, data: { lat: 38 } });
      return { hike: hike({ lat: 37.01, lng: -119.51, name: "Old lot" }), failed: false };
    });
    const out = await resolveStopAccess(asker(user.id), stop.id);
    expect(out).toMatchObject({ lat: 38, access: null, accessResolvedAt: null });
  });

  it("trims the name to 120 characters and stores blank as null", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: `  ${"x".repeat(200)}  ` }), failed: false });
    expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.name).toBe("x".repeat(120));
    await prisma.stop.update({ where: { id: stop.id }, data: { accessResolvedAt: null } }); // as a move of the stop does
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "   " }), failed: false });
    expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.name).toBeNull();
  });

  it("stores null for a lot name made only of zero-width characters", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "\u200B\u200D" }), failed: false });
    await resolveStopAccess(asker(user.id), stop.id);
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessName).toBeNull();
  });

  it("saves a cleaned name: no control or bidi characters, and an emoji is never split at 120", async () => {
    const { user, stop } = await oneStop();
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "No\u0000rth\u202E lot" }), failed: false });
    await resolveStopAccess(asker(user.id), stop.id);
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessName).toBe("North lot");
    await prisma.stop.update({ where: { id: stop.id }, data: { accessResolvedAt: null } }); // as a move of the stop does
    vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "x".repeat(119) + "\u{1F600}" }), failed: false });
    await resolveStopAccess(asker(user.id), stop.id);
    expect((await prisma.stop.findUnique({ where: { id: stop.id } }))?.accessName).toBe("x".repeat(119));
  });
  describe("road end (no lot)", () => {
    const trail: [number, number][] = [[-119.5, 37.0097], [-119.5, 37.005], [-119.5, 37]];
    const roadEnd = (t: [number, number][] | null) => ({ result: { kind: "road-end" as const, point: [-119.5, 37.0097] as [number, number], trail: t, walkMeters: 1071 }, failed: false });
    const savedRow = (id: string) => prisma.stop.findUnique({ where: { id } });

    it("saves a road end with its trail and does not call Mapbox", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(trail));
      const out = await resolveStopAccess(asker(user.id), stop.id);
      const row = await savedRow(stop.id);
      expect(row).toMatchObject({ accessKind: "road-end", accessName: "Road end", accessLat: 37.0097, accessLng: -119.5, accessWalkMeters: 1070 });
      expect(row?.accessResolvedAt).not.toBeNull();
      expect(parseAccessTrail(row?.accessTrail)).toEqual(trail);
      expect(out?.access?.kind).toBe("road-end");
      expect(out?.access?.trail).toEqual(trail);
      expect(getWalkingTrail).not.toHaveBeenCalled();
    });

    it("near-road saves only accessResolvedAt", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue({ result: { kind: "near-road" }, failed: false });
      const out = await resolveStopAccess(asker(user.id), stop.id);
      const row = await savedRow(stop.id);
      expect(row?.accessResolvedAt).not.toBeNull();
      expect(row).toMatchObject({ accessKind: null, accessName: null, accessLat: null, accessLng: null, accessWalkMeters: null, accessTrail: null });
      expect(out?.access).toBeNull();
    });

    it("no trail and no Mapbox path: saves the road end with the straight distance, asking once on the user's share", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockResolvedValue(null);
      await resolveStopAccess(asker(user.id), stop.id);
      const row = await savedRow(stop.id);
      expect(row).toMatchObject({ accessKind: "road-end", accessName: "Nearest road", accessWalkMeters: 1070, accessTrail: null });
      expect(getWalkingTrail).toHaveBeenCalledTimes(1);
      expect(getWalkingTrail).toHaveBeenCalledWith([-119.5, 37.0097], [-119.5, 37], undefined, { payer: { userId: user.id, address: null } });
    });

    it("no trail, Mapbox returns a 700 m path: saves that trail (<= 120 points) and walk", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      const geometry = Array.from({ length: 400 }, (_, i) => [-119.5 + Math.sin(i / 20) * 0.0004, 37.0097 - (i / 399) * 0.0097] as [number, number]);
      vi.mocked(getWalkingTrail).mockResolvedValue({ geometry, distanceMeters: 700 });
      await resolveStopAccess(asker(user.id), stop.id);
      const row = await savedRow(stop.id);
      const saved = parseAccessTrail(row?.accessTrail);
      expect(saved).not.toBeNull();
      expect(saved!.length).toBeLessThanOrEqual(120);
      expect(row?.accessWalkMeters).toBe(700);
    });

    it("no walk the service knows of: saves the road point with no walk length and no line, as finished (T20.02-2)", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockResolvedValue({ noRoute: true });
      const out = await resolveStopAccess(asker(user.id), stop.id);
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: "road-end", accessName: "Nearest road", accessLat: 37.0097, accessLng: -119.5, accessWalkMeters: null, accessTrail: null });
      expect(out?.accessResolvedAt).not.toBeNull();
      expect(out?.access).toEqual({ lat: 37.0097, lng: -119.5, name: "Nearest road", walkMeters: null, kind: "road-end", trail: null });
    });

    it("a Mapbox walk keeps the 'Nearest road' label: the point is not where OpenStreetMap's trail starts", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockResolvedValue({ geometry: trail, distanceMeters: 1200 });
      await resolveStopAccess(asker(user.id), stop.id);
      expect(await savedRow(stop.id)).toMatchObject({ accessName: "Nearest road", accessWalkMeters: 1200 });
    });

    it.each(["NoSegment", "InvalidInput", "NoRoute"])("a %s answer from Mapbox finishes the stop: one call and one share unit, however often the trip is opened (T20.02-1)", async (code) => {
      const actual = await vi.importActual<typeof import("@/server/external/mapbox")>("@/server/external/mapbox");
      actual.clearMapboxCaches();
      vi.stubEnv("MAPBOX_TOKEN", "test-token");
      vi.stubEnv("EXTERNAL_APIS_FAKE", "");
      try {
        const { user, stop } = await oneStop();
        vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code, routes: [] }), { status: 422 }));
        vi.mocked(getWalkingTrail).mockImplementation((...[from, to, , opts]) => actual.getWalkingTrail(from, to, fetchImpl, opts));
        for (let i = 0; i < 4; i++) {
          expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).not.toBeNull();
          actual.clearMapboxCaches(); // minutes later: nothing is remembered in memory
        }
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const share = await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "budget-user:mapbox-directions:" } } });
        expect(share.map((r) => r.count)).toEqual([1]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("a walking answer that arrives after the deadline is saved, not paid for again (T20.02-6)", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockImplementation(() => new Promise((r) => setTimeout(() => r({ geometry: trail, distanceMeters: 1200 }), 60)));
      expect((await resolveStopAccess(asker(user.id), stop.id, 10))?.accessResolvedAt).toBeNull();
      await vi.waitFor(async () => expect((await savedRow(stop.id))?.accessWalkMeters).toBe(1200));
      await resolveStopAccess(asker(user.id), stop.id);
      expect(getWalkingTrail).toHaveBeenCalledTimes(1);
    });

    it("saves an answer that arrives even after the overall limit freed the slot", async () => {
      const { user, stop } = await oneStop();
      let answer!: (v: ReturnType<typeof roadEnd>) => void;
      let asked!: () => void;
      const started = new Promise<void>((r) => { asked = r; });
      vi.mocked(lookupRoadEnd).mockImplementationOnce(() => {
        asked();
        return new Promise((r) => { answer = r; });
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = resolveStopAccess(asker(user.id), stop.id);
        await started;
        await vi.advanceTimersByTimeAsync(ACCESS_MAX_MS);
        expect(await first).toMatchObject({ accessResolvedAt: null });
      } finally {
        vi.useRealTimers();
      }
      answer(roadEnd(trail));
      await vi.waitFor(async () => expect((await savedRow(stop.id))?.accessName).toBe("Road end"));
    });

    it("a failed road lookup saves nothing and a retry then saves it", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue({ result: null, failed: true });
      const first = await resolveStopAccess(asker(user.id), stop.id);
      expect(first?.accessResolvedAt).toBeNull();
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: null, accessLat: null, accessResolvedAt: null });
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(trail));
      const second = await resolveStopAccess(asker(user.id), stop.id);
      expect(second?.access?.kind).toBe("road-end");
    });

    it("a failed hike lookup with no lot never calls the road lookup", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: null, failed: true });
      await resolveStopAccess(asker(user.id), stop.id);
      expect(lookupRoadEnd).not.toHaveBeenCalled();
      expect((await savedRow(stop.id))?.accessResolvedAt).toBeNull();
    });

    it("a resolved lot wins over a road end", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupHikeStatus).mockResolvedValue({ hike: hike({ lat: 37.01, lng: -119.51, name: "North lot" }), failed: false });
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(trail));
      await resolveStopAccess(asker(user.id), stop.id);
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: null, accessTrail: null, accessName: "North lot" });
      expect(lookupRoadEnd).not.toHaveBeenCalled();
    });

    it("a failed Mapbox walking call saves nothing", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockRejectedValue(new ExternalServiceError("down"));
      const out = await resolveStopAccess(asker(user.id), stop.id);
      expect(out).toMatchObject({ access: null, accessResolvedAt: null });
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: null, accessResolvedAt: null });
    });

    it.each([429, 503])("passes a %i refusal on with its Retry-After, saves nothing and stays retryable (F21-20)", async (status) => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockRejectedValueOnce(new HttpError(status, "Not now", 30));
      await expect(resolveStopAccess(asker(user.id), stop.id)).rejects.toMatchObject({ status, message: "Not now", retryAfter: 30 });
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: null, accessResolvedAt: null });
      vi.mocked(getWalkingTrail).mockResolvedValueOnce(null);
      expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.kind).toBe("road-end");
    });

    it("frees the slot of a lookup that never settles after the overall limit (F21-18)", async () => {
      const { user, stop } = await oneStop();
      expect(ACCESS_MAX_MS).toBeGreaterThan(ACCESS_DEADLINE_MS);
      let asked!: () => void;
      const started = new Promise<void>((r) => { asked = r; });
      vi.mocked(lookupHikeStatus).mockImplementationOnce(() => {
        asked();
        return new Promise(() => {});
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = resolveStopAccess(asker(user.id), stop.id);
        await started;
        await vi.advanceTimersByTimeAsync(ACCESS_MAX_MS);
        expect(await first).toMatchObject({ accessResolvedAt: null });
      } finally {
        vi.useRealTimers();
      }
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(trail));
      expect((await resolveStopAccess(asker(user.id), stop.id, 500))?.access?.kind).toBe("road-end");
      expect(lookupHikeStatus).toHaveBeenCalledTimes(2);
    });

    it("concurrent resolves of the same stop share one spend and one walking call; a later call after a failure runs again", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      let finish!: (v: null) => void;
      vi.mocked(getWalkingTrail).mockReturnValueOnce(new Promise((r) => { finish = r; }));
      const a = resolveStopAccess(asker(user.id), stop.id);
      const b = resolveStopAccess(asker(user.id), stop.id);
      await new Promise((r) => setTimeout(r, 50));
      finish(null);
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra?.access?.kind).toBe("road-end");
      expect(rb?.access?.kind).toBe("road-end");
      expect(getWalkingTrail).toHaveBeenCalledTimes(1);

      await prisma.stop.update({ where: { id: stop.id }, data: { accessResolvedAt: null, accessKind: null, accessLat: null, accessLng: null, accessName: null, accessWalkMeters: null } });
      vi.mocked(getWalkingTrail).mockRejectedValueOnce(new ExternalServiceError("down"));
      expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).toBeNull();
      vi.mocked(getWalkingTrail).mockResolvedValueOnce(null);
      expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.kind).toBe("road-end");
      expect(getWalkingTrail).toHaveBeenCalledTimes(3);
    });

    it("a retry after a caller's deadline joins the lookup that is still running instead of starting (and paying for) a second one (F20-08)", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockImplementation(() => new Promise((r) => setTimeout(() => r(roadEnd(trail)), 80)));
      expect((await resolveStopAccess(asker(user.id), stop.id, 20))?.accessResolvedAt).toBeNull();
      expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.kind).toBe("road-end");
      expect(lookupRoadEnd).toHaveBeenCalledTimes(1);
    });

    it("frees the slot once the lookup settles, so a later failure can be retried", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockRejectedValueOnce(new Error("down"));
      expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).toBeNull();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(trail));
      expect((await resolveStopAccess(asker(user.id), stop.id))?.access?.kind).toBe("road-end");
      expect(lookupRoadEnd).toHaveBeenCalledTimes(2);
    });

    it("a Mapbox trail that is over the character cap at 120 points is re-simplified to 60 and saved", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      const geometry = Array.from({ length: 400 }, (_, i) => [-119.5 + Math.sin(i / 20) * 0.0004, 37.0097 - (i / 399) * 0.0097] as [number, number]);
      vi.mocked(getWalkingTrail).mockResolvedValue({ geometry, distanceMeters: 700 });
      const real = vi.mocked(serializeAccessTrail).getMockImplementation()!;
      vi.mocked(serializeAccessTrail).mockImplementation((t) => (t && t.length > 60 ? null : real(t)));
      try {
        await resolveStopAccess(asker(user.id), stop.id);
      } finally {
        vi.mocked(serializeAccessTrail).mockImplementation(real);
      }
      const row = await savedRow(stop.id);
      const saved = parseAccessTrail(row?.accessTrail);
      expect(saved).not.toBeNull();
      expect(saved!.length).toBeLessThanOrEqual(60);
      expect(row!.accessTrail!.length).toBeLessThanOrEqual(4000);
    });

    it("logs a non-HttpError (message only) and still reports failed", async () => {
      const { user, stop } = await oneStop();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(lookupRoadEnd).mockRejectedValue(new TypeError("boom https://x.test/?access_token=SECRET"));
      expect((await resolveStopAccess(asker(user.id), stop.id))?.accessResolvedAt).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      vi.mocked(lookupRoadEnd).mockResolvedValue(roadEnd(null));
      vi.mocked(getWalkingTrail).mockRejectedValue(new HttpError(503, "Off"));
      await expect(resolveStopAccess(asker(user.id), stop.id)).rejects.toMatchObject({ status: 503 });
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it("drops the answer when the stop moved during the road lookup", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockImplementation(async () => {
        await prisma.stop.update({ where: { id: stop.id }, data: { lat: 38 } });
        return roadEnd(trail);
      });
      const out = await resolveStopAccess(asker(user.id), stop.id);
      expect(out).toMatchObject({ lat: 38, access: null, accessResolvedAt: null });
    });

    it("a road lookup that never resolves hits the deadline and saves nothing", async () => {
      const { user, stop } = await oneStop();
      vi.mocked(lookupRoadEnd).mockReturnValue(new Promise(() => {}));
      const out = await resolveStopAccess(asker(user.id), stop.id, 20);
      expect(out).toMatchObject({ id: stop.id, access: null, accessResolvedAt: null });
      expect(await savedRow(stop.id)).toMatchObject({ accessKind: null, accessResolvedAt: null });
    });
  });
});
