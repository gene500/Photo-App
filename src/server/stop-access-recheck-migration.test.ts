// F22-E: the data migration that has stops with possibly wrong off-road access answers looked up again.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/hike/service", () => ({ lookupHikeStatus: vi.fn() }));
vi.mock("@/server/hike/road-end-lookup", async (orig) => ({ ...(await orig<typeof import("@/server/hike/road-end-lookup")>()), lookupRoadEnd: vi.fn() }));
vi.mock("@/server/external/mapbox", async (orig) => ({ ...(await orig<typeof import("@/server/external/mapbox")>()), getWalkingTrail: vi.fn() }));
import { lookupHikeStatus } from "@/server/hike/service";
import { lookupRoadEnd } from "@/server/hike/road-end-lookup";
import { prisma } from "./db";
import { toStopDto } from "./mappers";
import { resolveStopAccess } from "./stop-access";
import { addStop } from "./stops";
import { createTrip } from "./trips";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

const NAME = "20261203120000_stop_access_recheck";
const sqlFile = path.resolve("prisma/migrations", NAME, "migration.sql");
const statements = () =>
  readFileSync(sqlFile, "utf8").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
const migrate = async () => {
  for (const s of statements()) await prisma.$executeRawUnsafe(s);
};

const DONE = new Date("2026-12-01T10:00:00.000Z");
const none = { accessKind: null, accessLat: null, accessLng: null, accessName: null, accessWalkMeters: null, accessTrail: null };
const trail = JSON.stringify([[-119.5, 37.0097], [-119.5, 37]]);

/** Every shape of saved access answer; `recheck` says whether the migration must have it looked up again. */
const ROWS = {
  roadEndTrail: { recheck: true, data: { accessKind: "road-end", accessLat: 37.0097, accessLng: -119.5, accessName: "Road end", accessWalkMeters: 1100, accessTrail: trail, accessResolvedAt: DONE } },
  roadEndStraight: { recheck: true, data: { accessKind: "road-end", accessLat: 37.08, accessLng: -119.5, accessName: "Road end", accessWalkMeters: 8900, accessTrail: null, accessResolvedAt: DONE } },
  roadEndNoWalk: { recheck: true, data: { accessKind: "road-end", accessLat: 37.08, accessLng: -119.5, accessName: "Nearest road", accessWalkMeters: null, accessTrail: null, accessResolvedAt: DONE } },
  noAccess: { recheck: true, data: { ...none, accessResolvedAt: DONE } },
  lot: { recheck: false, data: { ...none, accessLat: 37.01, accessLng: -119.51, accessName: "North lot", accessWalkMeters: 1235, accessResolvedAt: DONE } },
  lotKind: { recheck: false, data: { ...none, accessKind: "lot", accessLat: 37.01, accessLng: -119.51, accessWalkMeters: 400, accessResolvedAt: DONE } },
  unresolved: { recheck: false, data: { ...none, accessResolvedAt: null } },
} as const;

async function seed() {
  const user = await createTestUser();
  const trip = await createTrip(user.id, sampleTripInput);
  const ids = {} as Record<keyof typeof ROWS, string>;
  for (const key of Object.keys(ROWS) as (keyof typeof ROWS)[]) {
    const stop = (await addStop(user.id, trip.id, { name: key, lat: 37, lng: -119.5, source: "manual", notes: "keep me" }))!;
    await prisma.stop.update({ where: { id: stop.id }, data: ROWS[key].data });
    ids[key] = stop.id;
  }
  return { user, ids };
}

const row = (id: string) => prisma.stop.findUniqueOrThrow({ where: { id } });

describe("stop access re-check migration (F22-E)", () => {
  beforeEach(async () => {
    await resetDb();
    vi.mocked(lookupHikeStatus).mockReset().mockResolvedValue({ hike: null, failed: false });
    vi.mocked(lookupRoadEnd).mockReset().mockResolvedValue({ result: { kind: "none" }, failed: false });
  });

  it("clears only the finished mark, and only on road-end and finished no-access stops", async () => {
    const { ids } = await seed();
    const before = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([k, id]) => [k, await row(id)] as const)));
    await migrate();
    for (const key of Object.keys(ROWS) as (keyof typeof ROWS)[]) {
      const expected = ROWS[key].recheck ? { ...before[key], accessResolvedAt: null } : before[key];
      expect(await row(ids[key]), key).toEqual(expected);
    }
  });

  it("keeps the old road end showing until a new answer arrives, then replaces it", async () => {
    const { user, ids } = await seed();
    const shown = toStopDto(await row(ids.roadEndTrail)).access;
    await migrate();
    expect(toStopDto(await row(ids.roadEndTrail)).access).toEqual(shown);

    const asker = { userId: user.id, address: null };
    vi.mocked(lookupRoadEnd).mockResolvedValue({ result: null, failed: true });
    const failed = await resolveStopAccess(asker, ids.roadEndTrail);
    expect(failed).toMatchObject({ access: shown, accessResolvedAt: null }); // retried on a later open

    vi.mocked(lookupRoadEnd).mockResolvedValue({ result: { kind: "none" }, failed: false });
    const fresh = await resolveStopAccess(asker, ids.roadEndTrail);
    expect(fresh?.access).toBeNull();
    expect(fresh?.accessResolvedAt).not.toBeNull();
  });

  it("has a finished no-access stop looked up again, and leaves a lot stop final", async () => {
    const { user, ids } = await seed();
    const asker = { userId: user.id, address: null };
    await resolveStopAccess(asker, ids.noAccess);
    expect(lookupRoadEnd).not.toHaveBeenCalled(); // finished answers are final before the migration

    await migrate();
    await resolveStopAccess(asker, ids.lot);
    expect(lookupHikeStatus).not.toHaveBeenCalled();
    await resolveStopAccess(asker, ids.noAccess);
    expect(lookupRoadEnd).toHaveBeenCalledTimes(1);
    expect((await row(ids.noAccess)).accessResolvedAt).not.toBeNull();
  });

  it("is applied once by the Turso migration script (against a local file)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "recheck-"));
    const url = `file:${path.join(dir, "turso.db")}`;
    let db: Client | undefined;
    try {
      db = createClient({ url });
      const run = () => execFileSync(process.execPath, ["scripts/migrate-turso.mjs"], { env: { ...process.env, TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: "", VERCEL_ENV: "" }, encoding: "utf8" });
      // First everything but this migration, so there are old rows for it to meet.
      await db.execute("CREATE TABLE _applied_migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL)");
      await db.execute({ sql: "INSERT INTO _applied_migrations VALUES (?, ?)", args: [NAME, "held back"] });
      run();
      await db.execute("INSERT INTO User (id, email, passwordHash) VALUES ('u', 'u@example.com', 'x')");
      await db.execute("INSERT INTO Trip (id, userId, name, plannedDate, updatedAt) VALUES ('t', 'u', 'n', '2026-07-01', '2026-07-01')");
      const insert = (id: string, kind: string | null, lat: number | null) =>
        db!.execute({ sql: `INSERT INTO Stop (id, tripId, "order", name, lat, lng, source, accessKind, accessLat, accessLng, accessResolvedAt, updatedAt) VALUES (?, 't', 0, 'n', 37, -119.5, 'manual', ?, ?, ?, '2026-12-01', '2026-12-01')`, args: [id, kind, lat, lat === null ? null : -119.5] });
      await insert("road", "road-end", 37.01);
      await insert("none", null, null);
      await insert("lot", null, 37.01);
      const finished = async () => (await db!.execute("SELECT id FROM Stop WHERE accessResolvedAt IS NOT NULL ORDER BY id")).rows.map((r) => r.id);

      await db.execute({ sql: "DELETE FROM _applied_migrations WHERE name = ?", args: [NAME] });
      expect(run()).toContain(`Applied migration ${NAME}`);
      expect(await finished()).toEqual(["lot"]);

      await db.execute("UPDATE Stop SET accessResolvedAt = '2026-12-04'");
      expect(run()).not.toContain(NAME);
      expect(await finished()).toEqual(["lot", "none", "road"]);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
