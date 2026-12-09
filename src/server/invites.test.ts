import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import {
  acceptInvite, createInvite, declineInvite, leaveTrip, listInvites, listMyInvitations, MAX_MEMBERS, MAX_PENDING_INVITES, removeMember, revokeInvite,
} from "./invites";
import { createTrip, getTrip, listTrips } from "./trips";
import { createGoogleTestUser, createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

const DAY = 86_400_000;
const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { status?: number }).status ?? 500;
  }
};

async function setup() {
  const owner = await createTestUser();
  const trip = await createTrip(owner.id, sampleTripInput);
  return { owner, trip };
}

describe("invitations", () => {
  beforeEach(resetDb);

  it("creates a link invite with defaults, stores only a hash, and the token joins the account as editor", async () => {
    const { owner, trip } = await setup();
    const { invite, token } = (await createInvite(owner.id, trip.id, {}))!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(invite).toMatchObject({ email: null, maxUses: 5, uses: 0 });
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(6.9 * DAY);
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeLessThan(7.1 * DAY);
    const row = await prisma.tripInvite.findFirstOrThrow();
    expect(row.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(token);
    const editor = await createTestUser();
    expect(await acceptInvite(editor.id, { token })).toEqual({ tripId: trip.id, joined: true });
    expect((await getTrip(editor.id, trip.id))!.role).toBe("editor");
  });

  it("an email invite is bound to that email, case-insensitively, and no other account can use it", async () => {
    const { owner, trip } = await setup();
    const invited = await createGoogleTestUser("sam@example.com");
    const other = await createTestUser();
    const { token, invite } = (await createInvite(owner.id, trip.id, { email: "SAM@example.com" }))!;
    expect(invite.email).toBe("sam@example.com");
    expect(await status(acceptInvite(other.id, { token }))).toBe(404);
    expect(await status(acceptInvite(other.id, { inviteId: invite.id }))).toBe(404);
    expect(await getTrip(other.id, trip.id)).toBeNull();
    expect((await acceptInvite(invited.id, { token })).joined).toBe(true);
  });

  it("lists my invitations by account email for a Google account, and accepts or declines by id", async () => {
    const { owner, trip } = await setup();
    const me = await createGoogleTestUser("me@example.com");
    const other = await createGoogleTestUser();
    const { invite } = (await createInvite(owner.id, trip.id, { email: "me@example.com" }))!;
    await createInvite(owner.id, trip.id, {}); // link invites are never listed
    expect((await listMyInvitations(other.id))).toEqual([]);
    const mine = await listMyInvitations(me.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: invite.id, tripId: trip.id, tripName: trip.name, from: { name: owner.email.split("@")[0], email: owner.email, emailVerified: false } });
    // the inviter's email is shown beside the (free-text) display name
    expect(mine[0]!.from.email).toBe(owner.email);
    expect(await declineInvite(other.id, invite.id)).toBe(false);
    expect(await declineInvite(me.id, invite.id)).toBe(true);
    expect(await listMyInvitations(me.id)).toEqual([]);
    expect(await status(acceptInvite(me.id, { inviteId: invite.id }))).toBe(404);
  });

  it("does not list an invitation to a trip the account already belongs to (N2-2)", async () => {
    const { owner, trip } = await setup();
    const me = await createGoogleTestUser("me2@example.com");
    await createInvite(owner.id, trip.id, { email: "me2@example.com" });
    expect(await listMyInvitations(me.id)).toHaveLength(1);
    await prisma.tripMember.create({ data: { tripId: trip.id, userId: me.id, role: "editor" } });
    expect(await listMyInvitations(me.id)).toEqual([]);
  });

  it("a password account with the invited email sees nothing, cannot accept or decline by id, and cannot use an email-bound link either", async () => {
    const { owner, trip } = await setup();
    const squatter = await createTestUser("bob@example.com");
    const { invite, token } = (await createInvite(owner.id, trip.id, { email: "bob@example.com" }))!;
    expect(await listMyInvitations(squatter.id)).toEqual([]);
    expect(await declineInvite(squatter.id, invite.id)).toBe(false);
    expect(await prisma.tripInvite.count()).toBe(1);
    const byId = await acceptInvite(squatter.id, { inviteId: invite.id }).catch((e) => e);
    const unknown = await acceptInvite(squatter.id, { inviteId: "nope" }).catch((e) => e);
    expect(byId).toMatchObject({ status: 404, message: unknown.message });
    expect(await getTrip(squatter.id, trip.id)).toBeNull();
    expect(await status(acceptInvite(squatter.id, { token }))).toBe(404);
  });

  it("lists at most 10 invitations, newest first", async () => {
    const me = await createGoogleTestUser("many@example.com");
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const rows = Array.from({ length: 55 }, (_, i) => ({
      tripId: trip.id, tokenHash: `h${i}`, email: "many@example.com", createdById: owner.id, expiresAt: new Date(Date.now() + DAY), maxUses: 1, createdAt: new Date(Date.now() - (60 - i) * 1000),
    }));
    await prisma.tripInvite.createMany({ data: rows });
    const list = await listMyInvitations(me.id);
    expect(list).toHaveLength(10);
    const newest = await prisma.tripInvite.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect(list[0]!.id).toBe(newest.id);
  });

  it("at most 5 pending email invitations per inviting account to one address", async () => {
    const owner = await createTestUser();
    const trips = await Promise.all(Array.from({ length: 6 }, (_, i) => createTrip(owner.id, { ...sampleTripInput, name: `T${i}` })));
    for (let i = 0; i < 5; i++) expect(await createInvite(owner.id, trips[i]!.id, { email: "Pop@example.com" })).not.toBeNull();
    const err = await createInvite(owner.id, trips[5]!.id, { email: "pop@example.com" }).catch((e) => e);
    expect(err).toMatchObject({ status: 409 });
    // re-inviting on a trip that already has one replaces it, so it is not counted twice
    expect(await createInvite(owner.id, trips[0]!.id, { email: "pop@example.com" })).not.toBeNull();
    // a different address is unaffected
    expect(await createInvite(owner.id, trips[5]!.id, { email: "other@example.com" })).not.toBeNull();
  });

  it("another account's pending invitations to an address do not use up this owner's slots", async () => {
    const a = await createTestUser();
    const b = await createTestUser();
    const aTrips = await Promise.all(Array.from({ length: 5 }, (_, i) => createTrip(a.id, { ...sampleTripInput, name: `A${i}` })));
    for (const t of aTrips) await createInvite(a.id, t.id, { email: "victim@example.com" });
    const bTrip = await createTrip(b.id, sampleTripInput);
    expect(await createInvite(b.id, bTrip.id, { email: "victim@example.com" })).not.toBeNull();
  });

  it("has no app-wide ceiling: many accounts cannot block an address, and the recipient's list shows the 10 newest", async () => {
    const g = await createGoogleTestUser("flood@example.com");
    const mk = async (owner: { id: string }, tripId: string, age: number) => prisma.tripInvite.create({ data: { tripId, email: "flood@example.com", createdById: owner.id, tokenHash: `h-${Math.random()}`, createdAt: new Date(Date.now() - age * 1000), expiresAt: new Date(Date.now() + DAY), maxUses: 1 } });
    for (let i = 0; i < 25; i++) {
      const u = await createTestUser();
      await mk(u, (await createTrip(u.id, sampleTripInput)).id, 1000 - i);
    }
    const o = await createTestUser();
    const t = await createTrip(o.id, sampleTripInput);
    const made = await createInvite(o.id, t.id, { email: "flood@example.com" });
    expect(made).not.toBeNull();
    const list = await listMyInvitations(g.id);
    expect(list).toHaveLength(10);
    expect(list[0]!.id).toBe(made!.invite.id);
  });

  it("caps new email invitations per inviting account per day", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    try {
      const o = await createTestUser();
      const trips = await Promise.all([createTrip(o.id, sampleTripInput), createTrip(o.id, sampleTripInput)]);
      for (let i = 0; i < 20; i++) expect(await createInvite(o.id, trips[i % 2]!.id, { email: `d${i}@example.com` })).not.toBeNull();
      const err = await createInvite(o.id, trips[0]!.id, { email: "d21@example.com" }).catch((e) => e);
      expect(err).toMatchObject({ status: 429 });
      // a link invitation is not an email invitation
      expect(await createInvite(o.id, trips[0]!.id, {})).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an email-bound invitation by token needs a Google-verified account; a link invitation does not", async () => {
    const { owner, trip } = await setup();
    const pw = await createTestUser();
    const g = await createGoogleTestUser();
    const bound = (await createInvite(owner.id, trip.id, { email: pw.email }))!;
    expect(await status(acceptInvite(pw.id, { token: bound.token }))).toBe(404);
    const gBound = (await createInvite(owner.id, trip.id, { email: g.email }))!;
    expect(await acceptInvite(g.id, { token: gBound.token })).toMatchObject({ joined: true });
    const link = (await createInvite(owner.id, trip.id, {}))!;
    expect(await acceptInvite(pw.id, { token: link.token })).toMatchObject({ joined: true });
  });

  it("refuses expired, revoked and used-up invites with the same error", async () => {
    const { owner, trip } = await setup();
    const a = await createTestUser();
    const errs: unknown[] = [];
    const grab = async (token: string) => acceptInvite(a.id, { token }).catch((e) => e);
    const exp = (await createInvite(owner.id, trip.id, {}))!;
    await prisma.tripInvite.update({ where: { id: exp.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    errs.push(await grab(exp.token));
    const rev = (await createInvite(owner.id, trip.id, {}))!;
    expect(await revokeInvite(owner.id, trip.id, rev.invite.id)).toBe(true);
    errs.push(await grab(rev.token));
    const used = (await createInvite(owner.id, trip.id, { maxUses: 1 }))!;
    await acceptInvite((await createTestUser()).id, { token: used.token });
    errs.push(await grab(used.token));
    errs.push(await grab("x".repeat(43)));
    errs.push(await grab("short"));
    for (const e of errs) expect(e).toMatchObject({ status: 404, message: (errs[0] as Error).message });
    expect(await getTrip(a.id, trip.id)).toBeNull();
  });

  it("accepting twice is idempotent and uses no second use; the owner accepting is a no-op", async () => {
    const { owner, trip } = await setup();
    const a = await createTestUser();
    const { token } = (await createInvite(owner.id, trip.id, { maxUses: 2 }))!;
    expect((await acceptInvite(a.id, { token })).joined).toBe(true);
    expect((await acceptInvite(a.id, { token })).joined).toBe(false);
    expect((await acceptInvite(owner.id, { token })).joined).toBe(false);
    expect((await prisma.tripInvite.findFirstOrThrow()).uses).toBe(1);
    expect(await prisma.tripMember.count()).toBe(1);
  });

  it("never exceeds maxUses when accepts race", async () => {
    const { owner, trip } = await setup();
    const users = await Promise.all(Array.from({ length: 6 }, () => createTestUser()));
    const { token } = (await createInvite(owner.id, trip.id, { maxUses: 2 }))!;
    const results = await Promise.all(users.map((u) => status(acceptInvite(u.id, { token }))));
    expect(results.filter((s) => s === 200)).toHaveLength(2);
    expect(await prisma.tripMember.count()).toBe(2);
    expect((await prisma.tripInvite.findFirstOrThrow()).uses).toBe(2);
  });

  it("the same account accepting in parallel joins once", async () => {
    const { owner, trip } = await setup();
    const a = await createTestUser();
    const { token } = (await createInvite(owner.id, trip.id, {}))!;
    const results = await Promise.all([1, 2, 3].map(() => status(acceptInvite(a.id, { token }))));
    expect(results).toEqual([200, 200, 200]);
    expect(await prisma.tripMember.count()).toBe(1);
    expect((await prisma.tripInvite.findFirstOrThrow()).uses).toBe(1);
  });

  it(`allows at most ${MAX_MEMBERS} members and ${MAX_PENDING_INVITES} pending invitations`, async () => {
    const { owner, trip } = await setup();
    const { token } = (await createInvite(owner.id, trip.id, { maxUses: 30 }))!;
    for (let i = 0; i < MAX_MEMBERS; i++) await acceptInvite((await createTestUser()).id, { token });
    expect(await status(acceptInvite((await createTestUser()).id, { token }))).toBe(409);
    expect(await prisma.tripMember.count()).toBe(MAX_MEMBERS);
    expect((await prisma.tripInvite.findFirstOrThrow()).uses).toBe(MAX_MEMBERS);
    for (let i = 0; i < MAX_PENDING_INVITES - 1; i++) await createInvite(owner.id, trip.id, {});
    expect(await status(createInvite(owner.id, trip.id, {}))).toBe(409);
  });

  it("only the owner creates, lists and revokes; an editor gets 403 and a stranger 404", async () => {
    const { owner, trip } = await setup();
    const editor = await createTestUser();
    const stranger = await createTestUser();
    const { token, invite } = (await createInvite(owner.id, trip.id, {}))!;
    await acceptInvite(editor.id, { token });
    expect(await status(createInvite(editor.id, trip.id, {}))).toBe(403);
    expect(await status(listInvites(editor.id, trip.id))).toBe(403);
    expect(await status(revokeInvite(editor.id, trip.id, invite.id))).toBe(403);
    expect(await createInvite(stranger.id, trip.id, {})).toBeNull();
    expect(await listInvites(stranger.id, trip.id)).toBeNull();
    expect(await revokeInvite(stranger.id, trip.id, invite.id)).toBe(false);
    expect((await listInvites(owner.id, trip.id))!.map((i) => i.id)).toEqual([invite.id]);
    expect(JSON.stringify(await listInvites(owner.id, trip.id))).not.toContain(token);
  });

  it("the owner removes a member; an editor can leave but not remove others", async () => {
    const { owner, trip } = await setup();
    const a = await createTestUser();
    const b = await createTestUser();
    const stranger = await createTestUser();
    const { token } = (await createInvite(owner.id, trip.id, {}))!;
    await acceptInvite(a.id, { token });
    await acceptInvite(b.id, { token });
    expect(await status(removeMember(a.id, trip.id, b.id))).toBe(403);
    expect(await removeMember(stranger.id, trip.id, b.id)).toBe(false);
    expect(await removeMember(owner.id, trip.id, a.id)).toBe(true);
    expect(await removeMember(owner.id, trip.id, a.id)).toBe(false);
    expect(await getTrip(a.id, trip.id)).toBeNull();
    expect(await leaveTrip(b.id, trip.id)).toBe(true);
    expect(await leaveTrip(b.id, trip.id)).toBe(false);
    expect(await leaveTrip(stranger.id, trip.id)).toBe(false);
    expect(await status(leaveTrip(owner.id, trip.id))).toBe(400);
  });

  it("removing a member cancels every open link invite of the trip, so the removed editor cannot rejoin with the old link", async () => {
    const { owner, trip } = await setup();
    const other = await createTrip(owner.id, { ...sampleTripInput, name: "Other" });
    const m = await createTestUser();
    const { token } = (await createInvite(owner.id, trip.id, { maxUses: 5 }))!;
    const second = (await createInvite(owner.id, trip.id, {}))!;
    const elsewhere = (await createInvite(owner.id, other.id, {}))!;
    await acceptInvite(m.id, { token });
    expect(await removeMember(owner.id, trip.id, m.id)).toBe(true);
    expect(await status(acceptInvite(m.id, { token }))).toBe(404);
    expect(await status(acceptInvite(m.id, { token: second.token }))).toBe(404);
    expect(await getTrip(m.id, trip.id)).toBeNull();
    expect(await prisma.tripInvite.count({ where: { tripId: trip.id } })).toBe(0);
    expect(await prisma.tripInvite.count({ where: { id: elsewhere.invite.id } })).toBe(1);
  });

  it("never exceeds the member cap when accepts race on a trip with one place left", async () => {
    const { owner, trip } = await setup();
    const { token } = (await createInvite(owner.id, trip.id, { maxUses: 30 }))!;
    for (let i = 0; i < MAX_MEMBERS - 1; i++) await acceptInvite((await createTestUser()).id, { token });
    const racers = await Promise.all(Array.from({ length: 4 }, () => createTestUser()));
    const results = await Promise.all(racers.map((u) => status(acceptInvite(u.id, { token }))));
    expect(results.filter((s) => s === 200)).toHaveLength(1);
    expect(await prisma.tripMember.count({ where: { tripId: trip.id } })).toBe(MAX_MEMBERS);
  });

  it("shows members (id, name, email, role) to the owner and editors, listTrips has a role, and the owned-trip limit ignores edited trips", async () => {
    const { owner, trip } = await setup();
    const a = await createTestUser("ann@example.com");
    await prisma.user.update({ where: { id: a.id }, data: { name: "Ann" } });
    const { token } = (await createInvite(owner.id, trip.id, {}))!;
    await acceptInvite(a.id, { token });
    const view = (await getTrip(a.id, trip.id))!;
    expect(view.members).toEqual([
      { id: owner.id, name: owner.email.split("@")[0], email: owner.email, role: "owner", emailVerified: false },
      { id: a.id, name: "Ann", email: "ann@example.com", role: "editor", emailVerified: false },
    ]);
    expect(view.shareToken).toBeNull();
    expect((await listTrips(a.id)).map((t) => [t.id, t.role])).toEqual([[trip.id, "editor"]]);
    expect((await listTrips(owner.id)).map((t) => t.role)).toEqual(["owner"]);
  });

  it("deleting an account: an owner's trips go with it, a member's deletion only removes the membership", async () => {
    const { deleteAccount } = await import("./users");
    const { owner, trip } = await setup();
    const a = await createTestUser();
    const b = await createTestUser();
    const { token } = (await createInvite(owner.id, trip.id, {}))!;
    await acceptInvite(a.id, { token });
    await acceptInvite(b.id, { token });
    await prisma.user.update({ where: { id: a.id }, data: { passwordSet: false } });
    expect(await deleteAccount(a.id, { confirmEmail: a.email, authTime: Date.now() })).toEqual({ photoUrls: [] });
    expect(await prisma.trip.count()).toBe(1);
    expect(await prisma.tripMember.count()).toBe(1);
    await prisma.user.update({ where: { id: owner.id }, data: { passwordSet: false } });
    await deleteAccount(owner.id, { confirmEmail: owner.email, authTime: Date.now() });
    expect(await prisma.trip.count()).toBe(0);
    expect(await prisma.tripMember.count()).toBe(0);
    expect(await prisma.tripInvite.count()).toBe(0);
    expect(await prisma.user.count()).toBe(1);
  });

  it("deleting an account also deletes pending email invitations addressed to its address", async () => {
    const { deleteAccount } = await import("./users");
    const { owner, trip } = await setup();
    const bob = await createGoogleTestUser("bob@example.com");
    await createInvite(owner.id, trip.id, { email: "bob@example.com" });
    const keep = await createInvite(owner.id, trip.id, { email: "carol@example.com" });
    await deleteAccount(bob.id, { confirmEmail: bob.email, authTime: Date.now() });
    expect((await prisma.tripInvite.findMany()).map((i) => i.id)).toEqual([keep!.invite.id]);
  });
});
