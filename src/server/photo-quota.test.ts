import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));
// Pass-through, so a test can hold or fail a save, or make the storage unreachable.
vi.mock("@/server/photos", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/photos")>();
  return { ...actual, savePhoto: vi.fn(actual.savePhoto), storedPhotoSize: vi.fn(actual.storedPhotoSize) };
});
import { DELETE as photoDELETE, POST as photoPOST } from "@/app/api/stops/[id]/photo/route";
import { DELETE as stopDELETE, PATCH as stopPATCH } from "@/app/api/stops/[id]/route";
import { DELETE as tripDELETE } from "@/app/api/trips/[id]/route";
import { GET as cronGET } from "@/app/api/cron/photo-cleanup/route";
import { ACCOUNT_PHOTO_LIMIT_BYTES, LEGACY_MAX_PHOTO_BYTES } from "@/lib/photo-rules";
import { prisma } from "@/server/db";
import { MEASURE_BATCH, PENDING_UPLOAD_MS, reservePhotoSpace } from "@/server/photo-quota";
import { deletePhotoFile, newPhotoUrl, savePhoto, storedPhotoSize } from "@/server/photos";
import { clearAllLimits } from "@/server/rate-limit";
import { addStop } from "@/server/stops";
import { createTrip } from "@/server/trips";
import { deleteAccount } from "@/server/users";
import { tinyPng } from "../../tests/helpers/images";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";
import { signInAs } from "../../tests/helpers/session";
import { idParams } from "../../tests/helpers/requests";

const PNG = tinyPng();
const SIZE = PNG.length; // nothing in the tiny PNG is metadata, so it is stored at this size
const LIMIT = ACCOUNT_PHOTO_LIMIT_BYTES;
const LIMIT_MESSAGE = "You have reached your 2 GB photo storage limit. Remove a photo to make room.";

let userId: string;
let tripId: string;

const newStop = async (trip = tripId) => (await addStop(userId, trip, { name: "a", lat: 37, lng: -119, source: "manual" }))!.id;
const upload = (stopId: string, bytes: Uint8Array = PNG) => {
  const form = new FormData();
  form.append("photo", new File([bytes as BlobPart], "a.png", { type: "image/png" }));
  return photoPOST(new Request(`http://localhost/api/stops/${stopId}/photo`, { method: "POST", body: form }), idParams(stopId));
};
const photoUrlOf = async (stopId: string) => (await prisma.stop.findUniqueOrThrow({ where: { id: stopId } })).photoUrl;
const rows = () => prisma.photoFile.findMany({ orderBy: { photoUrl: "asc" } });
const filesStored = () => (existsSync(process.env.UPLOAD_DIR!) ? readdirSync(process.env.UPLOAD_DIR!) : []);

/** A stop whose photo is recorded as `bytes` big (no file needed: the record is what counts). */
async function recordedPhoto(bytes: number) {
  const stopId = await newStop();
  const photoUrl = newPhotoUrl("image/png");
  await prisma.stop.update({ where: { id: stopId }, data: { photoUrl } });
  await prisma.photoFile.create({ data: { photoUrl, userId, bytes } });
  return { stopId, photoUrl };
}

/** Fills the account so that exactly `free` bytes are left (two rows: one row's size column cannot hold the whole limit). */
async function fillLeaving(free: number) {
  const first = await recordedPhoto(1_000_000_000);
  const second = await recordedPhoto(LIMIT - 1_000_000_000 - free);
  return [first, second] as const;
}

/** A photo from before sizes were recorded: a stop pointing at a file, and no record. */
async function legacyPhoto(bytes: number | null) {
  const stopId = await newStop();
  const photoUrl = `/api/uploads/${randomUUID()}.png`;
  await prisma.stop.update({ where: { id: stopId }, data: { photoUrl } });
  if (bytes !== null) {
    mkdirSync(process.env.UPLOAD_DIR!, { recursive: true });
    writeFileSync(path.join(process.env.UPLOAD_DIR!, path.basename(photoUrl)), new Uint8Array(bytes));
  }
  return { stopId, photoUrl };
}

describe("photo storage limit per account", () => {
  beforeEach(async () => {
    await resetDb();
    userId = (await createTestUser()).id;
    tripId = (await createTrip(userId, sampleTripInput)).id;
    signInAs(userId);
  });
  afterEach(async () => {
    const actual = await vi.importActual<typeof import("@/server/photos")>("@/server/photos");
    vi.mocked(savePhoto).mockReset().mockImplementation(actual.savePhoto);
    vi.mocked(storedPhotoSize).mockReset().mockImplementation(actual.storedPhotoSize);
    vi.useRealTimers();
    rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true });
  });

  it("is 2 GB", () => {
    expect(LIMIT).toBe(2 * 1024 * 1024 * 1024);
  });

  it("records the stored size of an upload", async () => {
    const stopId = await newStop();
    expect((await upload(stopId)).status).toBe(200);
    expect(await rows()).toEqual([expect.objectContaining({ photoUrl: await photoUrlOf(stopId), userId, bytes: SIZE })]);
  });

  it("accepts a photo that fills the account exactly", async () => {
    await fillLeaving(SIZE);
    expect((await upload(await newStop())).status).toBe(200);
  });

  it("refuses a photo one byte over, before storing anything, and says how to make room", async () => {
    await fillLeaving(SIZE - 1);
    const stopId = await newStop();
    const res = await upload(stopId);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: LIMIT_MESSAGE });
    expect(savePhoto).not.toHaveBeenCalled();
    expect(filesStored()).toEqual([]);
    expect(await photoUrlOf(stopId)).toBeNull();
    expect(await rows()).toHaveLength(2);
  });

  it("counts each account on its own", async () => {
    await fillLeaving(0);
    userId = (await createTestUser()).id;
    tripId = (await createTrip(userId, sampleTripInput)).id;
    signInAs(userId);
    expect((await upload(await newStop())).status).toBe(200);
  });

  it("counts a replacement as the new size minus the old one", async () => {
    const stopId = await newStop();
    expect((await upload(stopId)).status).toBe(200);
    await fillLeaving(0); // the account is now exactly full, this stop's photo included
    await prisma.photoFile.updateMany({ where: { bytes: 1_000_000_000 }, data: { bytes: 1_000_000_000 - SIZE } });
    const first = await photoUrlOf(stopId);
    expect((await upload(stopId)).status).toBe(200);
    const second = await photoUrlOf(stopId);
    expect(second).not.toBe(first);
    // The replaced photo's record is gone with its file.
    expect(await prisma.photoFile.count({ where: { photoUrl: first! } })).toBe(0);
    expect(await prisma.photoFile.count({ where: { photoUrl: second! } })).toBe(1);
  });

  it("refuses a replacement that grows past the limit and keeps the old photo", async () => {
    const [first] = await fillLeaving(0);
    await prisma.photoFile.update({ where: { photoUrl: first.photoUrl }, data: { bytes: SIZE - 1 } });
    await recordedPhoto(1_000_000_000 - (SIZE - 1));
    const res = await upload(first.stopId);
    expect(res.status).toBe(413);
    expect(await photoUrlOf(first.stopId)).toBe(first.photoUrl);
    expect(savePhoto).not.toHaveBeenCalled();
  });

  it("lets an account already over the limit swap a photo for one no bigger", async () => {
    await fillLeaving(0);
    const extra = await recordedPhoto(5_000_000);
    expect((await upload(extra.stopId)).status).toBe(200); // still over the limit afterwards
    expect((await upload(await newStop())).status).toBe(413);
  });

  it.each([
    ["removing the photo", (id: string) => photoDELETE(new Request("http://localhost", { method: "DELETE" }), idParams(id))],
    ["clearing it with an edit", (id: string) => stopPATCH(new Request("http://localhost", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ photoUrl: null }) }), idParams(id))],
    ["deleting the stop", (id: string) => stopDELETE(new Request("http://localhost", { method: "DELETE" }), idParams(id))],
  ])("%s makes room again", async (_name, free) => {
    const [first] = await fillLeaving(0);
    const target = await newStop();
    expect((await upload(target)).status).toBe(413);
    expect((await free(first.stopId)).status).toBeLessThan(300);
    expect((await upload(target)).status).toBe(200);
    expect(await prisma.photoFile.count({ where: { photoUrl: first.photoUrl } })).toBe(0);
  });

  it("deleting a trip makes room again and drops the records", async () => {
    await fillLeaving(0);
    const other = (await createTrip(userId, sampleTripInput)).id;
    const target = await newStop(other);
    expect((await upload(target)).status).toBe(413);
    expect((await tripDELETE(new Request("http://localhost", { method: "DELETE" }), idParams(tripId))).status).toBe(204);
    expect(await rows()).toEqual([]);
    expect((await upload(target)).status).toBe(200);
  });

  it("deleting the account removes its size records", async () => {
    await upload(await newStop());
    await prisma.user.update({ where: { id: userId }, data: { passwordSet: false } });
    const email = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email;
    await deleteAccount(userId, { confirmEmail: email, authTime: Date.now() });
    expect(await rows()).toEqual([]);
  });

  it("lets only one of two uploads at once take the last space", async () => {
    await fillLeaving(SIZE);
    const [a, b] = [await newStop(), await newStop()];
    const results = await Promise.all([upload(a), upload(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 413]);
    expect(filesStored()).toHaveLength(1);
  });

  it("counts an upload that is still being saved", async () => {
    await fillLeaving(SIZE);
    const [a, b] = [await newStop(), await newStop()];
    const actual = await vi.importActual<typeof import("@/server/photos")>("@/server/photos");
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const saving = new Promise<void>((r) => (started = r));
    vi.mocked(savePhoto).mockImplementationOnce(async (...args) => {
      started();
      await gate;
      return actual.savePhoto(...args);
    });
    const first = upload(a);
    await saving;
    expect((await upload(b)).status).toBe(413);
    release();
    expect((await first).status).toBe(200);
  });

  it("gives the space back when saving the file fails", async () => {
    await fillLeaving(SIZE);
    const stopId = await newStop();
    vi.mocked(savePhoto).mockRejectedValueOnce(new Error("storage down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await upload(stopId)).status).toBe(500);
    log.mockRestore();
    expect(await rows()).toHaveLength(2);
    expect((await upload(stopId)).status).toBe(200);
  });

  it("stops counting an unfinished upload after a while", async () => {
    await fillLeaving(SIZE);
    const now = Date.now();
    await reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null, now - PENDING_UPLOAD_MS - 1);
    await expect(reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null, now)).resolves.toBeUndefined();
    await expect(reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null, now)).rejects.toMatchObject({ status: 413 });
  });

  it("forgets the record when a stored photo is removed, even if the file could not be removed yet", async () => {
    const name = "11111111-1111-4111-8111-111111111111.jpg";
    const photoUrl = `/api/uploads/${name}`;
    mkdirSync(path.join(process.env.UPLOAD_DIR!, name), { recursive: true }); // a directory, so unlink fails
    await prisma.photoFile.create({ data: { photoUrl, userId, bytes: 10 } });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await deletePhotoFile(photoUrl)).toBe(false);
    log.mockRestore();
    expect(await rows()).toEqual([]);
    expect(await prisma.pendingPhotoDeletion.count()).toBe(1);
  });

  it("refuses with 'signed out' when the account is gone", async () => {
    await expect(reservePhotoSpace("nobody", newPhotoUrl("image/png"), SIZE, null)).rejects.toMatchObject({ status: 401 });
  });

  describe("photos from before sizes were recorded", () => {
    it("asks the storage for their size once, saves it and counts it", async () => {
      const old = await legacyPhoto(1234);
      expect((await upload(await newStop())).status).toBe(200);
      expect(await prisma.photoFile.findUnique({ where: { photoUrl: old.photoUrl } })).toMatchObject({ userId, bytes: 1234, pendingUntil: null });
      expect((await upload(await newStop())).status).toBe(200);
      expect(storedPhotoSize).toHaveBeenCalledTimes(1);
    });

    it("applies the limit to their real size", async () => {
      await legacyPhoto(1000);
      await fillLeaving(999 + SIZE);
      const res = await upload(await newStop());
      expect(res.status).toBe(413);
      expect((await res.json()).error).toBe(LIMIT_MESSAGE);
    });

    it("counts a file that is no longer in storage as empty", async () => {
      const old = await legacyPhoto(null);
      await fillLeaving(SIZE);
      expect((await upload(await newStop())).status).toBe(200);
      expect(await prisma.photoFile.findUnique({ where: { photoUrl: old.photoUrl } })).toMatchObject({ bytes: 0 });
    });

    it("does not block an account with plenty of room when the storage cannot be asked", async () => {
      const old = await legacyPhoto(1000);
      vi.mocked(storedPhotoSize).mockResolvedValue(null);
      expect((await upload(await newStop())).status).toBe(200);
      expect(await prisma.photoFile.count({ where: { photoUrl: old.photoUrl } })).toBe(0); // asked again next time
    });

    it("counts an unknown size as the largest it can be, and says why the upload was refused", async () => {
      await legacyPhoto(1000);
      vi.mocked(storedPhotoSize).mockResolvedValue(null);
      await fillLeaving(LEGACY_MAX_PHOTO_BYTES + SIZE - 1);
      const stopId = await newStop();
      const res = await upload(stopId);
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect((await res.json()).error).toBe(
        "The photo was not uploaded: photo storage could not be reached to check how much of your 2 GB limit is used. Try again in a few minutes.",
      );
      expect(filesStored()).toHaveLength(1); // only the old photo
      vi.mocked(storedPhotoSize).mockResolvedValue(1000);
      expect((await upload(stopId)).status).toBe(200);
    });

    it("says the limit is reached when the known sizes alone are over it", async () => {
      await legacyPhoto(1000);
      vi.mocked(storedPhotoSize).mockResolvedValue(null);
      await fillLeaving(SIZE - 1);
      expect((await upload(await newStop())).status).toBe(413);
    });

    it("lets an unmeasured photo be replaced without counting it", async () => {
      const old = await legacyPhoto(1000);
      vi.mocked(storedPhotoSize).mockResolvedValue(null);
      await fillLeaving(SIZE);
      expect((await upload(old.stopId)).status).toBe(200);
    });

    it("measures a limited number per request and finishes on later ones", async () => {
      const total = MEASURE_BATCH + 3;
      for (let t = 0; t < Math.ceil(total / 100); t++) {
        const trip = await prisma.trip.create({ data: { userId, name: `t${t}`, plannedDate: new Date("2026-07-01") } });
        await prisma.stop.createMany({
          data: Array.from({ length: Math.min(100, total - t * 100) }, (_, order) => ({
            tripId: trip.id, order, name: "old", lat: 1, lng: 1, source: "manual", photoUrl: `/api/uploads/${randomUUID()}.png`,
          })),
        });
      }
      vi.mocked(storedPhotoSize).mockResolvedValue(10);
      await reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null);
      expect(storedPhotoSize).toHaveBeenCalledTimes(MEASURE_BATCH);
      await reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null);
      expect(storedPhotoSize).toHaveBeenCalledTimes(total);
    });

    it("says it is still adding up when there are more old photos than one request measures and little room", async () => {
      const total = MEASURE_BATCH + 3;
      const trip = await prisma.trip.create({ data: { userId, name: "old", plannedDate: new Date("2026-07-01") } });
      await prisma.stop.createMany({
        data: Array.from({ length: total }, (_, order) => ({
          tripId: trip.id, order, name: "old", lat: 1, lng: 1, source: "manual", photoUrl: `/api/uploads/${randomUUID()}.png`,
        })),
      });
      vi.mocked(storedPhotoSize).mockResolvedValue(10);
      await fillLeaving(MEASURE_BATCH * 10 + SIZE + 100);
      await expect(reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null)).rejects.toMatchObject({
        status: 503,
        message: "The photo was not uploaded: your older photos are still being added up against the 2 GB limit. Try again in a moment.",
      });
      await expect(reservePhotoSpace(userId, newPhotoUrl("image/png"), SIZE, null)).resolves.toBeUndefined();
    });
  });
});

describe("photo storage ceiling for all accounts together (SEC-B-03)", () => {
  const GB = 1024 ** 3;
  const FULL = "Photo uploads are paused because the app's photo storage is full. Your photo was not uploaded.";

  beforeEach(async () => {
    await resetDb();
    userId = (await createTestUser()).id;
    tripId = (await createTrip(userId, sampleTripInput)).id;
    signInAs(userId);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(savePhoto).mockClear();
    process.env.RATE_LIMIT_DISABLED = "1";
    clearAllLimits();
    rmSync(process.env.UPLOAD_DIR!, { recursive: true, force: true });
  });

  /** Other accounts' recorded photos adding up to `total` bytes. */
  async function othersUse(total: number) {
    const other = (await createTestUser()).id;
    for (let left = total; left > 0; left -= 1_000_000_000) {
      await prisma.photoFile.create({ data: { photoUrl: newPhotoUrl("image/png"), userId: other, bytes: Math.min(left, 1_000_000_000) } });
    }
  }

  it("refuses with 507, storing nothing and telling the owner in the log, once all accounts together reach it", async () => {
    vi.stubEnv("APP_PHOTO_LIMIT_GB", "1");
    await othersUse(GB - SIZE);
    expect((await upload(await newStop())).status).toBe(200);
    vi.mocked(savePhoto).mockClear();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const stopId = await newStop();
    const res = await upload(stopId);
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: FULL });
    expect(savePhoto).not.toHaveBeenCalled();
    expect(await photoUrlOf(stopId)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("APP_PHOTO_LIMIT_GB"));
    expect(String(log.mock.calls[0]![0])).not.toContain(userId);
  });

  it("does not hold the owner to it, and still holds them to their own account's limit", async () => {
    vi.stubEnv("OWNER_USER_ID", userId);
    vi.stubEnv("APP_PHOTO_LIMIT_GB", "1");
    await othersUse(3 * GB);
    expect((await upload(await newStop())).status).toBe(200);
    const stopId = await newStop();
    await prisma.stop.update({ where: { id: stopId }, data: { photoUrl: "/api/photos/big.png" } });
    await prisma.photoFile.create({ data: { photoUrl: "/api/photos/big.png", userId, bytes: LIMIT - SIZE } });
    const res = await upload(await newStop());
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: LIMIT_MESSAGE });
  });

  it("is 5 GB unless set, and a value that is not a number leaves it at that", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await othersUse(5 * GB - SIZE + 1);
    for (const value of ["", "lots", "-3"]) {
      vi.stubEnv("APP_PHOTO_LIMIT_GB", value);
      expect((await upload(await newStop())).status, value).toBe(507);
    }
    vi.stubEnv("APP_PHOTO_LIMIT_GB", "6");
    expect((await upload(await newStop())).status).toBe(200);
  });

  it("still allows replacing a photo with one no bigger when full", async () => {
    const stopId = await newStop();
    expect((await upload(stopId)).status).toBe(200);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await othersUse(5 * GB);
    expect((await upload(stopId)).status).toBe(200);
    expect((await upload(await newStop())).status).toBe(507);
  });

  it("gets back the space of records and files nothing uses any more, in the daily clean-up", async () => {
    const kept = await newStop();
    expect((await upload(kept)).status).toBe(200);
    const [keptRow] = await rows();
    // Left behind by a request that died: one with its file still stored, one without, and one upload still under way.
    mkdirSync(process.env.UPLOAD_DIR!, { recursive: true });
    const [stored, gone, saving] = [newPhotoUrl("image/png"), newPhotoUrl("image/png"), newPhotoUrl("image/png")];
    writeFileSync(path.join(process.env.UPLOAD_DIR!, path.basename(stored)), new Uint8Array(10));
    await prisma.photoFile.createMany({
      data: [
        { photoUrl: stored, userId, bytes: 10, pendingUntil: Date.now() - 1 },
        { photoUrl: gone, userId, bytes: 10 },
        { photoUrl: saving, userId, bytes: 10, pendingUntil: Date.now() + PENDING_UPLOAD_MS },
      ],
    });
    vi.stubEnv("CRON_SECRET", "s3cret");
    const res = await cronGET(new Request("http://localhost/api/cron/photo-cleanup", { headers: { authorization: "Bearer s3cret" } }));
    expect(await res.json()).toMatchObject({ unused: 2 });
    expect((await rows()).map((r) => r.photoUrl).sort()).toEqual([keptRow!.photoUrl, saving].sort());
    expect(filesStored()).toEqual([path.basename(keptRow!.photoUrl)]);
  });

  it("does not blame the app's ceiling when there is room again by the time the reason is looked up", async () => {
    vi.stubEnv("APP_PHOTO_LIMIT_GB", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await othersUse(GB);
    const real = prisma.$executeRaw.bind(prisma);
    vi.spyOn(prisma, "$executeRaw").mockImplementationOnce((async (...args: Parameters<typeof real>) => {
      const taken = await real(...args);
      await prisma.photoFile.deleteMany({}); // space is freed between the refusal and the question why
      return taken;
    }) as never);
    expect((await upload(await newStop())).status).toBe(200);
    expect(log).not.toHaveBeenCalled();
  });

  it("cannot be passed by two uploads at once", async () => {
    vi.stubEnv("APP_PHOTO_LIMIT_GB", "1");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await othersUse(GB - SIZE);
    const stops = [await newStop(), await newStop()];
    expect((await Promise.all(stops.map((s) => upload(s)))).map((r) => r.status).sort()).toEqual([200, 507]);
  });

  it("counts uploads per account in the shared database, so the limit holds across server instances", async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    const stopId = await newStop();
    expect((await upload(stopId)).status).toBe(200);
    expect((await prisma.rateLimitCounter.findUnique({ where: { key: `photo-upload:${userId}` } }))?.count).toBe(1);
    // What other instances counted, with nothing in this one's memory.
    clearAllLimits();
    await prisma.rateLimitCounter.update({ where: { key: `photo-upload:${userId}` }, data: { count: 20 } });
    const res = await upload(stopId);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
