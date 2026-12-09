import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/photos", async (orig) => ({ ...(await orig<typeof import("@/server/photos")>()), readPhoto: vi.fn() }));
import { prisma } from "@/server/db";
import { PhotoStorageError, readPhoto } from "@/server/photos";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { getCurrentUserId } from "@/server/session";
import { createTestUser, resetDb } from "../../../../../tests/helpers/db";
import { GET, HEAD } from "./route";

const NAME = "0a1b2c3d-0000-4000-8000-0123456789ab.jpg";
const get = () => GET(new Request(`http://localhost/api/uploads/${NAME}`), { params: Promise.resolve({ name: NAME }) });
const seed = (key: string, count: number) => prisma.rateLimitCounter.upsert({ where: { key }, create: { key, count, resetAt: Date.now() + 60_000 }, update: { count, resetAt: Date.now() + 60_000 } });

describe("GET /api/uploads/[name] (R3-I1)", () => {
  let userId: string;
  beforeEach(async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    await resetDb();
    userId = (await createTestUser()).id;
    vi.mocked(getCurrentUserId).mockResolvedValue(userId);
    const trip = await prisma.trip.create({ data: { userId, name: "t", plannedDate: new Date("2026-07-01") } });
    await prisma.stop.create({ data: { tripId: trip.id, order: 0, name: "s", lat: 1, lng: 1, source: "manual", photoUrl: `/api/uploads/${NAME}` } });
    await prisma.photoFile.create({ data: { photoUrl: `/api/uploads/${NAME}`, userId, bytes: 1_000_000 } });
    vi.mocked(readPhoto).mockImplementation(async () => ({ body: new Uint8Array(10), contentType: "image/jpeg" }));
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.clearAllMocks();
  });

  it("is revalidated on every use: no-cache with an ETag from the photo name", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(res.headers.get("ETag")).toBeTruthy();
  });

  it("HEAD answers with the headers after the access check, reads no file and charges no bytes (N11-2)", async () => {
    const res = await HEAD(new Request(`http://localhost/api/uploads/${NAME}`, { method: "HEAD" }), { params: Promise.resolve({ name: NAME }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(res.headers.get("ETag")).toBe(`"${NAME}"`);
    expect(readPhoto).not.toHaveBeenCalled();
    expect(await prisma.rateLimitCounter.findMany({ where: { key: { startsWith: "photo-read-bytes:" } } })).toEqual([]);
    const stranger = await createTestUser();
    vi.mocked(getCurrentUserId).mockResolvedValue(stranger.id);
    expect((await HEAD(new Request(`http://localhost/api/uploads/${NAME}`, { method: "HEAD" }), { params: Promise.resolve({ name: NAME }) })).status).toBe(404);
  });

  it("answers a matching If-None-Match with 304 after the access check, without reading the file or charging bytes", async () => {
    const etag = (await get()).headers.get("ETag")!;
    vi.mocked(readPhoto).mockClear();
    await prisma.rateLimitCounter.delete({ where: { key: `photo-read-bytes:${userId}` } });
    const res = await GET(new Request(`http://localhost/api/uploads/${NAME}`, { headers: { "If-None-Match": etag } }), { params: Promise.resolve({ name: NAME }) });
    expect(res.status).toBe(304);
    expect(readPhoto).not.toHaveBeenCalled();
    expect(await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } })).toBeNull();
  });

  it("answers 404 to a stranger who sends the ETag", async () => {
    const etag = (await get()).headers.get("ETag")!;
    vi.mocked(getCurrentUserId).mockResolvedValue((await createTestUser()).id);
    const res = await GET(new Request(`http://localhost/api/uploads/${NAME}`, { headers: { "If-None-Match": etag } }), { params: Promise.resolve({ name: NAME }) });
    expect(res.status).toBe(404);
  });

  it("charges 1 unit per 100 KB for a photo with no stored size, not the 4 MB cap", async () => {
    await prisma.photoFile.deleteMany({});
    vi.mocked(readPhoto).mockImplementation(async () => ({ body: new Uint8Array(200_000), contentType: "image/jpeg" }));
    await get();
    const row = await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } });
    expect(row?.count).toBe(1);
  });

  it("refuses with 429 from the shared per-minute counter when this instance's memory is empty", async () => {
    await seed(`photo-read-shared:${userId}`, POLICIES["photo-read-shared"].limit);
    expect((await get()).status).toBe(429);
  });

  it("refuses with 429 once the account's shared daily photo budget is spent", async () => {
    await seed(`photo-read-bytes:${userId}`, POLICIES["photo-read-bytes"].limit);
    expect((await get()).status).toBe(429);
  });

  it("charges the photo's size against the daily byte budget", async () => {
    await get();
    const row = await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } });
    expect(row?.count).toBe(10); // 1,000,000 bytes in units of 100 KB
  });

  const getWith = (inm: string) => GET(new Request(`http://localhost/api/uploads/${NAME}`, { headers: { "If-None-Match": inm } }), { params: Promise.resolve({ name: NAME }) });

  it.each([[`W/"${NAME}"`], ["*"], [`"other", "${NAME}"`], [`"other", W/"${NAME}"`]])("answers If-None-Match %s with 304 and no read", async (inm) => {
    const res = await getWith(inm);
    expect(res.status).toBe(304);
    expect(readPhoto).not.toHaveBeenCalled();
  });

  it("does not answer 304 to a different validator", async () => {
    expect((await getWith(`"other"`)).status).toBe(200);
  });

  it("a 304 still counts toward the per-minute limit and charges no bytes", async () => {
    const etag = `"${NAME}"`;
    const limit = POLICIES["photo-read-shared"].limit;
    for (let i = 0; i < limit; i++) expect((await getWith(etag)).status).toBe(304);
    expect((await getWith(etag)).status).toBe(429);
    expect((await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-shared:${userId}` } }))?.count).toBeGreaterThanOrEqual(limit);
    expect(await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } })).toBeNull();
  });

  it("R6S-1: with room for exactly one 10-unit photo, parallel reads give one 200 and the rest 429, and the file is read once", async () => {
    await seed(`photo-read-bytes:${userId}`, POLICIES["photo-read-bytes"].limit - 10);
    const results = await Promise.all(Array.from({ length: 8 }, () => get()));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 429)).toHaveLength(7);
    expect(readPhoto).toHaveBeenCalledTimes(1);
    const row = await prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } });
    expect(row?.count).toBe(POLICIES["photo-read-bytes"].limit);
  });

  it("R6S-1: a refused read does not read the file", async () => {
    await seed(`photo-read-bytes:${userId}`, POLICIES["photo-read-bytes"].limit - 9);
    expect((await get()).status).toBe(429);
    expect(readPhoto).not.toHaveBeenCalled();
  });

  const bytesRow = () => prisma.rateLimitCounter.findUnique({ where: { key: `photo-read-bytes:${userId}` } });

  it("R7B-1: a missing file answers 404 and gives the reserved units back", async () => {
    await seed(`photo-read-bytes:${userId}`, 100);
    vi.mocked(readPhoto).mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    expect((await bytesRow())?.count).toBe(100);
  });

  it("R7B-1: a storage error answers 503 with Retry-After and gives the reserved units back", async () => {
    vi.mocked(readPhoto).mockRejectedValue(new PhotoStorageError(new Error("down")));
    const res = await get();
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await bytesRow())?.count ?? 0).toBe(0);
  });

  it("R8: an unexpected (non-storage) readPhoto error is not turned into a 503 and is not refunded", async () => {
    await seed(`photo-read-bytes:${userId}`, 100);
    vi.mocked(readPhoto).mockRejectedValue(new TypeError("bug"));
    expect((await get()).status).toBe(500);
    expect((await bytesRow())?.count ?? 0).toBeGreaterThan(100);
  });

  it("R7B-1: repeated failed reads never use up the daily budget", async () => {
    vi.mocked(readPhoto).mockRejectedValue(new PhotoStorageError(new Error("down")));
    for (let i = 0; i < 5; i++) expect((await get()).status).toBe(503);
    expect((await bytesRow())?.count ?? 0).toBe(0);
  });

  it("R7B-2: when the database cannot count the bytes it answers 503, not the 429 daily message (only a 429 is counted toward rate_limit_burst)", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw");
    // 1st call: the per-minute shared counter (fails open). 2nd: the byte reservation (fails closed).
    spy.mockImplementationOnce((async () => [{ count: 1, resetAt: Date.now() + 60_000 }]) as never).mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    const res = await get();
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/viewed a lot/);
    expect(readPhoto).not.toHaveBeenCalled();
  });
});
