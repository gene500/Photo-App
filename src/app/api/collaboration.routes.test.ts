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
import { createGoogleTestUser, createTestUser, resetDb, sampleTripInput } from "../../../tests/helpers/db";
import * as trip from "./trips/[id]/route";
import * as share from "./trips/[id]/share/route";
import * as stopsRoute from "./trips/[id]/stops/route";
import * as order from "./trips/[id]/stops/order/route";
import * as stop from "./stops/[id]/route";
import * as access from "./stops/[id]/access/route";
import * as invites from "./trips/[id]/invites/route";
import * as invite from "./trips/[id]/invites/[inviteId]/route";
import * as member from "./trips/[id]/members/[userId]/route";
import * as leave from "./trips/[id]/leave/route";
import * as mine from "./invites/route";
import * as accept from "./invites/accept/route";
import * as decline from "./invites/[id]/decline/route";
import * as version from "./trips/[id]/version/route";
import * as activity from "./trips/[id]/activity/route";
import * as tripsList from "./trips/route";

const pin = { name: "p", lat: 37, lng: -119.5, source: "manual" as const };
const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);

function call(handler: (...a: never[]) => Promise<Response>, method: string, params: Record<string, string> = {}, body?: unknown) {
  const req = new Request("http://localhost/x", {
    method,
    headers: { Origin: "http://localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (handler as (r: Request, c: unknown) => Promise<Response>)(req, { params: Promise.resolve(params) });
}

async function world() {
  const owner = await createTestUser();
  const editor = await createTestUser();
  const stranger = await createTestUser();
  const t = await createTrip(owner.id, sampleTripInput);
  const s1 = (await addStop(owner.id, t.id, pin))!;
  const s2 = (await addStop(owner.id, t.id, pin))!;
  await acceptInvite(editor.id, { token: (await createInvite(owner.id, t.id, {}))!.token });
  return { owner, editor, stranger, t, s1, s2 };
}

type W = Awaited<ReturnType<typeof world>>;
type Case = { name: string; run: (w: W) => Promise<Response>; ok: number; ownerOnly?: boolean };

const cases: Case[] = [
  { name: "GET trip", ok: 200, run: (w) => call(trip.GET, "GET", { id: w.t.id }) },
  { name: "GET trip version", ok: 200, run: (w) => call(version.GET, "GET", { id: w.t.id }) },
  { name: "GET trip activity", ok: 200, run: (w) => call(activity.GET, "GET", { id: w.t.id }) },
  { name: "PATCH trip", ok: 200, run: (w) => call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "New name" }) },
  { name: "POST stop", ok: 201, run: (w) => call(stopsRoute.POST, "POST", { id: w.t.id }, pin) },
  { name: "PUT order", ok: 200, run: (w) => call(order.PUT, "PUT", { id: w.t.id }, { stopIds: [w.s2.id, w.s1.id] }) },
  { name: "PATCH stop", ok: 200, run: (w) => call(stop.PATCH, "PATCH", { id: w.s1.id }, { notes: "hi", visited: true }) },
  { name: "POST stop access", ok: 200, run: (w) => call(access.POST, "POST", { id: w.s1.id }) },
  { name: "DELETE stop", ok: 204, run: (w) => call(stop.DELETE, "DELETE", { id: w.s1.id }) },
  { name: "DELETE trip", ok: 204, ownerOnly: true, run: (w) => call(trip.DELETE, "DELETE", { id: w.t.id }) },
  { name: "POST share", ok: 200, ownerOnly: true, run: (w) => call(share.POST, "POST", { id: w.t.id }) },
  { name: "GET share", ok: 200, ownerOnly: true, run: (w) => call(share.GET, "GET", { id: w.t.id }) },
  { name: "DELETE share", ok: 204, ownerOnly: true, run: (w) => call(share.DELETE, "DELETE", { id: w.t.id }) },
  { name: "POST invites", ok: 201, ownerOnly: true, run: (w) => call(invites.POST, "POST", { id: w.t.id }, {}) },
  { name: "GET invites", ok: 200, ownerOnly: true, run: (w) => call(invites.GET, "GET", { id: w.t.id }) },
  { name: "DELETE invite", ok: 404, ownerOnly: true, run: (w) => call(invite.DELETE, "DELETE", { id: w.t.id, inviteId: "nope" }) },
  { name: "DELETE member", ok: 404, ownerOnly: true, run: (w) => call(member.DELETE, "DELETE", { id: w.t.id, userId: "nobody" }) },
];

describe("collaborative trips: access matrix", () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  for (const c of cases) {
    describe(c.name, () => {
      it("owner is allowed", async () => {
        const w = await world();
        as(w.owner.id);
        expect((await c.run(w)).status).toBe(c.ok);
      });
      it(c.ownerOnly ? "editor is refused with 403" : "editor is allowed", async () => {
        const w = await world();
        as(w.editor.id);
        expect((await c.run(w)).status).toBe(c.ownerOnly ? 403 : c.ok);
      });
      it("stranger gets the same 404 as for a missing id", async () => {
        const w = await world();
        as(w.stranger.id);
        const res = await c.run(w);
        expect(res.status).toBe(404);
        const body = await res.text();
        const missing = await world(); // a second world: its ids do not exist for the first one's owner
        as(w.owner.id);
        const gone = { ...missing, t: { ...missing.t, id: "missing" }, s1: { ...missing.s1, id: "missing" }, s2: { ...missing.s2, id: "missing" } } as W;
        const res2 = await c.run(gone);
        expect(res2.status).toBe(404);
        // Same words, whatever the resource ("Trip not found" or "Stop not found"), never anything about ownership.
        expect(body).toBe(await res2.text());
      });
      it("signed out gets 401", async () => {
        const w = await world();
        as(null);
        expect((await c.run(w)).status).toBe(401);
      });
    });
  }

  it("the editor's trip payload has members but no share token, and a share link does not show members", async () => {
    const w = await world();
    as(w.owner.id);
    const link = (await (await call(share.POST, "POST", { id: w.t.id })).json()).shareToken as string;
    as(w.editor.id);
    const body = await (await call(trip.GET, "GET", { id: w.t.id })).json();
    expect(body.trip.shareToken).toBeNull();
    expect(body.trip.role).toBe("editor");
    expect(body.trip.members.map((m: { role: string }) => m.role)).toEqual(["owner", "editor"]);
    const { loadSharedTrip } = await import("@/server/share");
    expect(JSON.stringify((await loadSharedTrip(link))!.trip)).not.toMatch(/members|@example\.com/);
  });

  it("editor edits really land, including the visited cascade and the owner's limit staying owner-only", async () => {
    const w = await world();
    as(w.editor.id);
    await call(stop.PATCH, "PATCH", { id: w.s2.id }, { visited: true });
    expect((await prisma.stop.findMany({ orderBy: { order: "asc" } })).map((s) => s.visited)).toEqual([true, true]);
    await call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "Edited" });
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: w.t.id } })).name).toBe("Edited");
    const patched = await (await call(trip.PATCH, "PATCH", { id: w.t.id }, { name: "Again" })).json();
    expect(patched.trip.shareToken).toBeNull();
  });

  it("an editor cannot clear the owner's stop photo (the request changes nothing)", async () => {
    const w = await world();
    await prisma.stop.update({ where: { id: w.s1.id }, data: { photoUrl: "/api/uploads/x.jpg" } });
    as(w.editor.id);
    const res = await call(stop.PATCH, "PATCH", { id: w.s1.id }, { photoUrl: null });
    expect(res.status).toBe(200);
    expect((await prisma.stop.findUniqueOrThrow({ where: { id: w.s1.id } })).photoUrl).toBe("/api/uploads/x.jpg");
  });

  it("owned-trip limit counts owned trips only; lists carry a role", async () => {
    const w = await world();
    as(w.editor.id);
    for (let i = 0; i < 100; i++) await prisma.trip.create({ data: { userId: w.editor.id, name: "t", plannedDate: new Date() } });
    expect((await call(tripsList.POST, "POST", {}, sampleTripInput)).status).toBe(400);
    const { trips } = await (await call(tripsList.GET, "GET")).json();
    expect(trips.filter((t: { role: string }) => t.role === "editor")).toHaveLength(1);
    expect(trips).toHaveLength(101);
  });

  describe("invitation routes", () => {
    it("email invite: another account cannot accept it, the invited one can, and it shows under my invitations", async () => {
      const w = await world();
      const invited = await createGoogleTestUser("invited@example.com");
      as(w.owner.id);
      const made = await (await call(invites.POST, "POST", { id: w.t.id }, { email: "Invited@Example.com" })).json();
      expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const listed = JSON.stringify(await (await call(invites.GET, "GET", { id: w.t.id })).json());
      expect(listed).toContain("invited@example.com");
      expect(listed).not.toContain(made.token);
      as(w.stranger.id);
      expect((await call(accept.POST, "POST", {}, { token: made.token })).status).toBe(404);
      expect((await call(accept.POST, "POST", {}, { inviteId: made.invite.id })).status).toBe(404);
      as(invited.id);
      const inv = (await (await call(mine.GET, "GET")).json()).invitations;
      expect(inv).toHaveLength(1);
      const ok = await call(accept.POST, "POST", {}, { inviteId: inv[0].id });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ tripId: w.t.id, joined: true });
      expect((await call(trip.GET, "GET", { id: w.t.id })).status).toBe(200);
    });

    it("expired, revoked and used-up invites answer identically", async () => {
      const w = await world();
      as(w.owner.id);
      const mk = async (body: object = {}) => (await (await call(invites.POST, "POST", { id: w.t.id }, body)).json()) as { token: string; invite: { id: string } };
      const expired = await mk();
      await prisma.tripInvite.update({ where: { id: expired.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const revoked = await mk();
      expect((await call(invite.DELETE, "DELETE", { id: w.t.id, inviteId: revoked.invite.id })).status).toBe(204);
      const used = await mk({ maxUses: 1 });
      as((await createTestUser()).id);
      expect((await call(accept.POST, "POST", {}, { token: used.token })).status).toBe(200);
      as(w.stranger.id);
      const bodies = [];
      for (const t of [expired.token, revoked.token, used.token, "z".repeat(43)]) {
        const r = await call(accept.POST, "POST", {}, { token: t });
        expect(r.status).toBe(404);
        bodies.push(await r.text());
      }
      expect(new Set(bodies).size).toBe(1);
      expect((await call(accept.POST, "POST", {}, { nonsense: 1 })).status).toBe(400);
      as(null);
      expect((await call(accept.POST, "POST", {}, { token: used.token })).status).toBe(401);
    });

    it("rejects out-of-range invite settings and unknown fields", async () => {
      const w = await world();
      as(w.owner.id);
      for (const body of [{ maxUses: 31 }, { maxUses: 0 }, { expiresInDays: 31 }, { email: "not-an-email" }, { extra: 1 }]) {
        expect((await call(invites.POST, "POST", { id: w.t.id }, body)).status).toBe(400);
      }
      expect((await call(invites.POST, "POST", { id: w.t.id }, { maxUses: 30, expiresInDays: 30 })).status).toBe(201);
    });

    it("the owner removes a member, an editor leaves, a stranger leaving gets 404, and decline works", async () => {
      const w = await world();
      as(w.stranger.id);
      expect((await call(leave.POST, "POST", { id: w.t.id })).status).toBe(404);
      as(w.owner.id);
      expect((await call(leave.POST, "POST", { id: w.t.id })).status).toBe(400);
      const email = "dec@example.com";
      const dec = await createGoogleTestUser(email);
      const made = await (await call(invites.POST, "POST", { id: w.t.id }, { email })).json();
      as(dec.id);
      expect((await call(decline.POST, "POST", { id: made.invite.id })).status).toBe(204);
      expect((await call(decline.POST, "POST", { id: made.invite.id })).status).toBe(404);
      as(w.editor.id);
      expect((await call(member.DELETE, "DELETE", { id: w.t.id, userId: w.editor.id })).status).toBe(403);
      expect((await call(leave.POST, "POST", { id: w.t.id })).status).toBe(204);
      expect((await call(trip.GET, "GET", { id: w.t.id })).status).toBe(404);
      const again = await world();
      as(again.owner.id);
      expect((await call(member.DELETE, "DELETE", { id: again.t.id, userId: again.editor.id })).status).toBe(204);
      as(again.editor.id);
      expect((await call(trip.GET, "GET", { id: again.t.id })).status).toBe(404);
    });

    it("refuses a cross-site write", async () => {
      const w = await world();
      as(w.owner.id);
      const req = new Request("http://localhost/x", { method: "POST", headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" }, body: "{}" });
      const res = await (invites.POST as (r: Request, c: unknown) => Promise<Response>)(req, { params: Promise.resolve({ id: w.t.id }) });
      expect(res.status).toBe(403);
    });
  });
});
