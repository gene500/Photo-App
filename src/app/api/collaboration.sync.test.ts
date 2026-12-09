import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/hike/service", () => ({ lookupHikeStatus: vi.fn(async () => ({ hike: null, failed: false })) }));
vi.mock("@/server/hike/road-end-lookup", () => ({ lookupRoadEnd: vi.fn(async () => ({ failed: false, result: { kind: "none" } })), capTrail: vi.fn() }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { getCurrentUserId } from "@/server/session";
import { prisma } from "@/server/db";
import { createTrip } from "@/server/trips";
import { addStop } from "@/server/stops";
import { acceptInvite, createInvite } from "@/server/invites";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { createTestUser, resetDb, sampleTripInput } from "../../../tests/helpers/db";
import * as trip from "./trips/[id]/route";
import * as stopsRoute from "./trips/[id]/stops/route";
import * as order from "./trips/[id]/stops/order/route";
import * as stop from "./stops/[id]/route";
import * as access from "./stops/[id]/access/route";
import * as version from "./trips/[id]/version/route";
import * as activity from "./trips/[id]/activity/route";

const pin = { name: "Tunnel View", lat: 37, lng: -119.5, source: "manual" as const };
const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);

function call(handler: (...a: never[]) => Promise<Response>, method: string, params: Record<string, string> = {}, body?: unknown) {
  const req = new Request("http://localhost/x", {
    method,
    headers: { Origin: "http://localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (handler as (r: Request, c: unknown) => Promise<Response>)(req, { params: Promise.resolve(params) });
}

/** Rows differ in updatedAt by at least a millisecond. */
const tick = () => new Promise((r) => setTimeout(r, 5));

async function world(shared = true) {
  const owner = await createTestUser();
  const editor = await createTestUser();
  const stranger = await createTestUser();
  const t = await createTrip(owner.id, sampleTripInput);
  const s1 = (await addStop(owner.id, t.id, pin))!;
  const s2 = (await addStop(owner.id, t.id, { ...pin, name: "Olmsted Point" }))!;
  if (shared) await acceptInvite(editor.id, { token: (await createInvite(owner.id, t.id, {}))!.token });
  return { owner, editor, stranger, t, s1, s2 };
}

const versionOf = async (id: string) => (await (await call(version.GET, "GET", { id })).json()).version as string;
const activityOf = async (id: string) => (await (await call(activity.GET, "GET", { id })).json()).activity as { kind: string; userName: string; stopName: string | null }[];

describe("stale stop saves", () => {
  beforeEach(async () => {
    await resetDb();
    clearAllLimits();
    vi.clearAllMocks();
  });

  it("answers 409 with the current stop when the stop changed since expectedUpdatedAt", async () => {
    const w = await world();
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[0] as { id: string; updatedAt: string };
    await tick();
    as(w.editor.id);
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "editor note", expectedUpdatedAt: seen.updatedAt })).status).toBe(200);
    await tick();
    as(w.owner.id);
    const res = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "owner note", expectedUpdatedAt: seen.updatedAt });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("Someone else changed this stop. Reload to see it");
    expect(body.stop).toMatchObject({ id: seen.id, notes: "editor note" });
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: seen.id } })).notes).toBe("editor note");
  });

  it("saves when the stop is unchanged, and without expectedUpdatedAt as before", async () => {
    const w = await world();
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[0] as { id: string; updatedAt: string };
    const ok = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "a", expectedUpdatedAt: seen.updatedAt });
    expect(ok.status).toBe(200);
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "b" })).status).toBe(200);
  });

  it("does not count the same person's earlier save as someone else's (rapid saves from one tab)", async () => {
    const w = await world();
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[0] as { id: string; updatedAt: string };
    await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "first", expectedUpdatedAt: seen.updatedAt });
    await tick();
    const second = await call(stop.PATCH, "PATCH", { id: seen.id }, { dwellMinutes: 45, expectedUpdatedAt: seen.updatedAt });
    expect(second.status).toBe(200);
  });

  it("R6C-1: a field-level base refuses an overwrite even when the caller became the last writer through a visited cascade", async () => {
    const w = await world();
    const s3 = (await addStop(w.owner.id, w.t.id, { ...pin, name: "Third" }))!;
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[1] as { id: string; updatedAt: string; notes: string | null };
    await tick();
    as(w.editor.id);
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "editor note" })).status).toBe(200);
    await tick();
    as(w.owner.id);
    // The owner ticks the third stop in the list: the cascade makes the owner the last writer of the second stop.
    expect((await call(stop.PATCH, "PATCH", { id: s3.id }, { visited: true })).status).toBe(200);
    const res = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "owner note", expectedUpdatedAt: seen.updatedAt, base: { notes: null } });
    expect(res.status).toBe(409);
    expect((await res.json()).stop).toMatchObject({ id: seen.id, notes: "editor note" });
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: seen.id } })).notes).toBe("editor note");
  });

  it("R6C-1: a field-level base refuses an overwrite after the caller's own tick of the stop; untouched fields and equal values still save", async () => {
    const w = await world();
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[0] as { id: string; updatedAt: string; dwellMinutes: number };
    await tick();
    as(w.editor.id);
    await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "editor note" });
    await tick();
    as(w.owner.id);
    await call(stop.PATCH, "PATCH", { id: seen.id }, { visited: true });
    const bad = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "mine", expectedUpdatedAt: seen.updatedAt, base: { notes: null } });
    expect(bad.status).toBe(409);
    // A field the editor did not change saves; so does a notes value that already is what is stored.
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { dwellMinutes: 45, base: { dwellMinutes: seen.dwellMinutes } })).status).toBe(200);
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "editor note", base: { notes: null } })).status).toBe(200);
    // Re-based on the current value, the same save goes through.
    expect((await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "mine", base: { notes: "editor note" } })).status).toBe(200);
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: seen.id } })).notes).toBe("mine");
  });

  it("R7A-1: a row holding characters the DTO strips (or an unknown lightPref) can still be saved and cleared from the base the client received", async () => {
    const w = await world();
    const dirty = "a\u00ADb\u200B\uFEFF\u{E0041}c";
    await prisma.stop.update({ where: { id: w.s1.id }, data: { notes: dirty, shotNotes: `x${dirty}`, lightPref: "legacy-value" } });
    as(w.owner.id);
    const seen = (await (await call(trip.GET, "GET", { id: w.t.id })).json()).trip.stops[0] as { id: string; updatedAt: string; notes: string; shotNotes: string; lightPref: string };
    expect(seen.notes).toBe("abc");
    expect(seen.lightPref).toBe("any");
    const res = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: "fresh", shotNotes: "s2", lightPref: "golden", expectedUpdatedAt: seen.updatedAt, base: { notes: seen.notes, shotNotes: seen.shotNotes, lightPref: seen.lightPref } });
    expect(res.status).toBe(200);
    // Clearing a field works too.
    await prisma.stop.update({ where: { id: w.s1.id }, data: { notes: dirty } });
    const clear = await call(stop.PATCH, "PATCH", { id: seen.id }, { notes: null, base: { notes: "abc" } });
    expect(clear.status).toBe(200);
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: seen.id } })).notes).toBeNull();
  });

  it("a parking-lot lookup does not make the stop look changed by someone else", async () => {
    const w = await world();
    const before = await prisma.stop.findUniqueOrThrow({ where: { id: w.s1.id } });
    await tick();
    as(w.owner.id);
    expect((await call(access.POST, "POST", { id: w.s1.id })).status).toBe(200);
    const after = await prisma.stop.findUniqueOrThrow({ where: { id: w.s1.id } });
    expect(after.accessResolvedAt).not.toBeNull();
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("deleting a stop that is already gone is a clear 404, never a 500", async () => {
    const w = await world();
    as(w.owner.id);
    expect((await call(stop.DELETE, "DELETE", { id: w.s1.id })).status).toBe(204);
    as(w.editor.id);
    const again = await call(stop.DELETE, "DELETE", { id: w.s1.id });
    expect(again.status).toBe(404);
  });

  it("reordering after someone added a stop answers 409", async () => {
    const w = await world();
    as(w.editor.id);
    await call(stopsRoute.POST, "POST", { id: w.t.id }, pin);
    as(w.owner.id);
    const res = await call(order.PUT, "PUT", { id: w.t.id }, { stopIds: [w.s2.id, w.s1.id] });
    expect(res.status).toBe(409);
  });
});

describe("version route", () => {
  beforeEach(async () => {
    await resetDb();
    clearAllLimits();
    vi.clearAllMocks();
  });

  it("returns a short string that changes with each kind of edit and stays put otherwise", async () => {
    const w = await world();
    as(w.owner.id);
    const v0 = await versionOf(w.t.id);
    expect(v0).toMatch(/^[0-9a-z]{6,16}$/);
    expect(await versionOf(w.t.id)).toBe(v0);
    const seen: string[] = [v0];
    const step = async (label: string, run: () => Promise<Response>) => {
      await tick();
      const res = await run();
      expect(res.status, label).toBeLessThan(300);
      await tick();
      const v = await versionOf(w.t.id);
      expect(seen, label).not.toContain(v);
      seen.push(v);
    };
    as(w.editor.id);
    await step("trip rename", () => call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "Renamed" }));
    await step("stop edit", () => call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "n" }));
    await step("stop added", () => call(stopsRoute.POST, "POST", { id: w.t.id }, pin));
    const added = await prisma.stop.findFirstOrThrow({ where: { tripId: w.t.id, id: { notIn: [w.s1.id, w.s2.id] } } });
    await step("reorder", () => call(order.PUT, "PUT", { id: w.t.id }, { stopIds: [added.id, w.s2.id, w.s1.id] }));
    await step("stop deleted", () => call(stop.DELETE, "DELETE", { id: w.s1.id }));
  });

  it("is 404 for a stranger, 401 signed out, 429 past 30 a minute", async () => {
    const w = await world();
    as(w.stranger.id);
    expect((await call(version.GET, "GET", { id: w.t.id })).status).toBe(404);
    as(null);
    expect((await call(version.GET, "GET", { id: w.t.id })).status).toBe(401);
    as(w.owner.id);
    expect(POLICIES["trip-version"].limit).toBe(30);
    const was = process.env.RATE_LIMIT_DISABLED;
    process.env.RATE_LIMIT_DISABLED = "0";
    try {
      for (let i = 0; i < 30; i++) expect((await call(version.GET, "GET", { id: w.t.id })).status).toBe(200);
      expect((await call(version.GET, "GET", { id: w.t.id })).status).toBe(429);
    } finally {
      process.env.RATE_LIMIT_DISABLED = was;
    }
  });
});

describe("activity", () => {
  beforeEach(async () => {
    await resetDb();
    clearAllLimits();
    vi.clearAllMocks();
  });

  it("is written for each kind of change on a shared trip, newest first, with the actor's name", async () => {
    const w = await world();
    await prisma.user.update({ where: { id: w.editor.id }, data: { name: "Edie" } });
    as(w.editor.id);
    const added = await (await call(stopsRoute.POST, "POST", { id: w.t.id }, { ...pin, name: "Glacier Point" })).json();
    await tick();
    await call(stop.PATCH, "PATCH", { id: added.stop.id }, { notes: "x" });
    await tick();
    const ids = (await prisma.stop.findMany({ where: { tripId: w.t.id }, orderBy: { order: "asc" } })).map((s) => s.id).reverse();
    await call(order.PUT, "PUT", { id: w.t.id }, { stopIds: ids });
    await tick();
    await call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "New name" });
    await tick();
    await call(stop.DELETE, "DELETE", { id: added.stop.id });
    as(w.owner.id);
    const list = await activityOf(w.t.id);
    expect(list.map((a) => a.kind)).toEqual(["stop_deleted", "trip_changed", "stops_reordered", "stop_changed", "stop_added", "member_joined"]);
    expect(list[0]).toMatchObject({ userName: "Edie", stopName: "Glacier Point" });
    expect(list.at(-2)).toMatchObject({ userName: "Edie", stopName: "Glacier Point" });
  });

  it("falls back to the part of the email before @ and never shows the full address", async () => {
    const w = await world();
    as(w.editor.id);
    await call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "x" });
    const rows = await prisma.tripActivity.findMany();
    const local = (await prisma.user.findUniqueOrThrow({ where: { id: w.editor.id } })).email.split("@")[0];
    expect(rows[0]!.userName).toBe(local);
    expect(JSON.stringify(rows)).not.toContain("@");
  });

  it("keeps only the newest 50 ordinary rows per trip", async () => {
    const w = await world();
    as(w.editor.id);
    for (let i = 0; i < 53; i++) await call(stop.PATCH, "PATCH", { id: w.s1.id }, { dwellMinutes: i % 400 });
    // 50 ordinary rows, plus the member_joined row kept in its own class (R5S-2).
    expect(await prisma.tripActivity.count({ where: { tripId: w.t.id, kind: "stop_changed" } })).toBe(50);
    expect((await activityOf(w.t.id)).length).toBe(51);
  });

  it("writes nothing for a solo trip", async () => {
    const w = await world(false);
    as(w.owner.id);
    await call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "x" });
    await call(stopsRoute.POST, "POST", { id: w.t.id }, pin);
    await call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "Solo" });
    expect(await prisma.tripActivity.count()).toBe(0);
  });

  it("is refused to strangers (404) and the signed-out (401), and rate limited", async () => {
    const w = await world();
    as(w.stranger.id);
    expect((await call(activity.GET, "GET", { id: w.t.id })).status).toBe(404);
    as(null);
    expect((await call(activity.GET, "GET", { id: w.t.id })).status).toBe(401);
    as(w.owner.id);
    expect(POLICIES["trip-activity"].limit).toBe(30);
  });

  it("is removed with the trip and keeps its name when the actor's account is deleted", async () => {
    const w = await world();
    as(w.editor.id);
    await call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "x" });
    await prisma.user.delete({ where: { id: w.editor.id } });
    const row = (await prisma.tripActivity.findMany())[0]!;
    expect(row.userId).toBeNull();
    expect(row.userName).toBeTruthy();
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: w.s1.id } })).updatedById).toBeNull();
    await prisma.trip.delete({ where: { id: w.t.id } });
    expect(await prisma.tripActivity.count()).toBe(0);
  });

  it("stops in the trip payload say who last changed them, for members only", async () => {
    const w = await world();
    as(w.editor.id);
    await call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "x" });
    as(w.owner.id);
    const body = await (await call(trip.GET, "GET", { id: w.t.id })).json();
    const local = (await prisma.user.findUniqueOrThrow({ where: { id: w.editor.id } })).email.split("@")[0];
    expect(body.trip.stops[0].updatedByName).toBe(local);
    const solo = await world(false);
    as(solo.owner.id);
    await call(stop.PATCH, "PATCH", { id: solo.s1.id }, { notes: "x" });
    const soloBody = await (await call(trip.GET, "GET", { id: solo.t.id })).json();
    expect(soloBody.trip.stops[0]).not.toHaveProperty("updatedByName");
  });
});
