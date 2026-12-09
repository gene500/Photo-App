import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
import { prisma } from "@/server/db";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { getCurrentUserId } from "@/server/session";
import { createTestUser, resetDb } from "../../../../../tests/helpers/db";
import { PATCH } from "./route";
import { POST as addStopRoute } from "../../trips/[id]/stops/route";

describe("PATCH /api/stops/[id] stop moves (R3-J1)", () => {
  let stopId: string;
  let tripId: string;
  beforeEach(async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    await resetDb();
    const u = await createTestUser();
    vi.mocked(getCurrentUserId).mockResolvedValue(u.id);
    const trip = await prisma.trip.create({ data: { userId: u.id, name: "t", plannedDate: new Date("2026-07-01") } });
    tripId = trip.id;
    stopId = (await prisma.stop.create({ data: { tripId: trip.id, order: 0, name: "s", lat: 1, lng: 1, source: "manual" } })).id;
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.clearAllMocks();
  });

  const patch = (body: unknown) =>
    PATCH(new Request(`http://localhost/api/stops/${stopId}`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: stopId }) });

  it("allows 20 moves a minute per user per trip, then a generic 429; other edits are not counted", async () => {
    const limit = POLICIES["stop-move"].limit;
    expect(limit).toBe(20);
    for (let i = 0; i < limit; i++) expect((await patch({ lat: 10 + i / 100, lng: 20 })).status).toBe(200);
    const res = await patch({ lat: 11, lng: 21 });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect((await patch({ name: "renamed" })).status).toBe(200);
  });

  it("counts moves in the database, so another instance's empty memory gives no new allowance (R5S-3)", async () => {
    for (let i = 0; i < 20; i++) expect((await patch({ lat: 10 + i / 100, lng: 20 })).status).toBe(200);
    clearAllLimits();
    expect((await patch({ lat: 12, lng: 22 })).status).toBe(429);
  });

  it("counts stop creation toward the same per-trip lookup limit (R5S-3)", async () => {
    const add = (i: number) =>
      addStopRoute(
        new Request(`http://localhost/api/trips/${tripId}/stops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ name: `n${i}`, lat: 5 + i / 100, lng: 6, source: "manual" }) }),
        { params: Promise.resolve({ id: tripId }) },
      );
    for (let i = 0; i < 20; i++) expect((await add(i)).status).toBe(201);
    const res = await add(21);
    expect(res.status).toBe(429);
    expect((await patch({ lat: 13, lng: 23 })).status).toBe(429);
  });

  it("POST /api/trips/[id]/stops by a stranger gets 404 every time and leaves no stop-move row", async () => {
    const stranger = await createTestUser();
    vi.mocked(getCurrentUserId).mockResolvedValue(stranger.id);
    const post = () =>
      addStopRoute(new Request(`http://localhost/api/trips/${tripId}/stops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ name: "x", lat: 1, lng: 2, source: "manual" }) }), { params: Promise.resolve({ id: tripId }) });
    for (let i = 0; i < POLICIES["stop-move"].limit + 5; i++) expect((await post()).status).toBe(404);
    expect(await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "stop-move:" } } })).toEqual([]);
  });

  const slots = async () => (await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "stop-move:" } } })).reduce((n, r) => n + r.count, 0);

  it("a same-value lat/lng PATCH does not spend a stop-move slot (N14-1)", async () => {
    for (let i = 0; i < 25; i++) expect((await patch({ lat: 1, lng: 1 })).status).toBe(200);
    expect(await slots()).toBe(0);
    expect((await patch({ lat: 2 })).status).toBe(200);
    expect(await slots()).toBe(1);
  });

  it("a 409 conflict PATCH gives its stop-move slot back (N14-2)", async () => {
    const other = await createTestUser();
    await prisma.stop.update({ where: { id: stopId }, data: { updatedById: other.id, name: "changed" } });
    for (let i = 0; i < 25; i++) {
      expect((await patch({ lat: 5 + i, expectedUpdatedAt: "2000-01-01T00:00:00.000Z" })).status).toBe(409);
    }
    expect(await slots()).toBe(0);
  });

  it("a POST refused at the 25-stop cap gives its slot back (N14-3)", async () => {
    const add = (i: number) =>
      addStopRoute(
        new Request(`http://localhost/api/trips/${tripId}/stops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ name: `n${i}`, lat: 5 + i / 100, lng: 6, source: "manual" }) }),
        { params: Promise.resolve({ id: tripId }) },
      );
    await prisma.stop.createMany({ data: Array.from({ length: 24 }, (_, i) => ({ tripId, order: i + 1, name: `f${i}`, lat: 3, lng: 3, source: "manual" })) });
    for (let i = 0; i < 10; i++) expect((await add(i)).status).toBe(400);
    expect(await slots()).toBe(0);
  });

  it("30 parallel real moves still give exactly 20 successes", async () => {
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => patch({ lat: 30 + i / 10 })));
    expect(res.filter((r) => r.status === 200)).toHaveLength(20);
    expect(res.filter((r) => r.status === 429)).toHaveLength(10);
  });
});
