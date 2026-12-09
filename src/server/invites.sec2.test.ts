import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { prisma } from "./db";
import { createTrip } from "./trips";
import { HttpError } from "./http-error";
import { acceptInvite, createInvite, declineInvite, leaveTrip, MAX_MEMBERS, MAX_PENDING_INVITES, MAX_PENDING_PER_ADDRESS, removeMember, revokeInvite } from "./invites";
import { createGoogleTestUser, createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

/**
 * SEC2 round 2 (T27-2): model-based fuzzing of invitations (random sequences of create, accept, revoke, remove, leave and
 * decline across Google and password accounts in every role) and race tests of the DB-backed helpers.
 */
const INVALID = "This invitation is not valid";

type Acct = { id: string; email: string; google: boolean };
type Issued = { id: string; token: string; email: string | null; maxUses: number; seq: number };

async function errorOf(p: Promise<unknown>): Promise<{ status: number; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, message: e.message };
    throw e;
  }
}

async function world() {
  const owner = { ...(await createTestUser()), google: false };
  const accts: Acct[] = [];
  for (let i = 0; i < 7; i++) accts.push({ ...(await createGoogleTestUser()), google: true });
  for (let i = 0; i < 6; i++) accts.push({ ...(await createTestUser()), google: false });
  const trip = await createTrip(owner.id, sampleTripInput);
  return { owner, accts, trip };
}

const op = fc.oneof(
  { arbitrary: fc.record({ k: fc.constant("link" as const), maxUses: fc.integer({ min: 1, max: 12 }) }), weight: 2 },
  { arbitrary: fc.record({ k: fc.constant("email" as const), who: fc.nat(12), upper: fc.boolean() }), weight: 2 },
  { arbitrary: fc.record({ k: fc.constant("acceptToken" as const), who: fc.nat(12), inv: fc.nat(3) }), weight: 8 },
  fc.record({ k: fc.constant("acceptId" as const), who: fc.nat(12), inv: fc.nat(30) }),
  fc.record({ k: fc.constant("acceptJunk" as const), who: fc.nat(12) }),
  fc.record({ k: fc.constant("revoke" as const), inv: fc.nat(30) }),
  { arbitrary: fc.record({ k: fc.constant("remove" as const), who: fc.nat(12) }), weight: 2 },
  fc.record({ k: fc.constant("leave" as const), who: fc.nat(12) }),
  fc.record({ k: fc.constant("decline" as const), who: fc.nat(12), inv: fc.nat(30) }),
  fc.record({ k: fc.constant("editorInvites" as const), who: fc.nat(12) }),
  fc.record({ k: fc.constant("editorRemoves" as const), who: fc.nat(12), target: fc.nat(12) }),
  fc.record({ k: fc.constant("strangerInvites" as const), who: fc.nat(12) }),
);

describe("SEC2 invitation model", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("random sequences keep every invariant", async () => {
    const seen = { joined: 0, cap: 0, removedTried: 0, pwEmailTried: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 20, maxLength: 70 }), async (ops) => {
        await resetDb();
        const { owner, accts, trip } = await world();
        const issued: Issued[] = [];
        const removedAt = new Map<string, number>(); // account id -> seq of its removal by the owner
        let seq = 0;
        const isMember = async (id: string) => (await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId: trip.id, userId: id } } })) !== null;
        const memberCount = () => prisma.tripMember.count({ where: { tripId: trip.id } });

        for (const o of ops) {
          seq++;
          switch (o.k) {
            case "link": {
              const r = await createInvite(owner.id, trip.id, { maxUses: o.maxUses }).catch((e: unknown) => e as Awaited<ReturnType<typeof createInvite>> | Error);
              if (r && !(r instanceof Error)) issued.push({ id: r.invite.id, token: r.token, email: null, maxUses: r.invite.maxUses, seq });
              else if (r instanceof HttpError) expect(r.status).toBe(409);
              else throw r;
              break;
            }
            case "email": {
              const a = accts[o.who]!;
              const r = await createInvite(owner.id, trip.id, { email: o.upper ? a.email.toUpperCase() : a.email }).catch((e: unknown) => e as Awaited<ReturnType<typeof createInvite>> | Error);
              if (r && !(r instanceof Error)) {
                expect(r.invite.email).toBe(a.email.toLowerCase());
                expect(r.invite.maxUses).toBe(1);
                issued.push({ id: r.invite.id, token: r.token, email: r.invite.email, maxUses: 1, seq });
              } else if (r instanceof HttpError) expect(r.status).toBe(409);
              else throw r;
              break;
            }
            case "acceptToken":
            case "acceptId": {
              const inv = o.k === "acceptToken" ? issued[issued.length - 1 - (o.inv % Math.max(1, issued.length))] : issued[o.inv % Math.max(1, issued.length)];
              if (!inv) break;
              const a = accts[o.who]!;
              const wasMember = await isMember(a.id);
              const before = await memberCount();
              let res: { tripId: string; joined: boolean } | null = null;
              let err: { status: number; message: string } | null = null;
              try {
                res = await acceptInvite(a.id, o.k === "acceptToken" ? { token: inv.token } : { inviteId: inv.id });
              } catch (e) {
                if (!(e instanceof HttpError)) throw e;
                err = { status: e.status, message: e.message };
              }
              if (removedAt.has(a.id)) seen.removedTried++;
              if (inv.email && !a.google && a.email.toLowerCase() === inv.email) seen.pwEmailTried++;
              if (res?.joined) {
                seen.joined++;
                expect(wasMember).toBe(false);
                // A password account never joins by an email-bound invitation; nobody joins by another address's.
                if (inv.email) {
                  expect(a.google).toBe(true);
                  expect(a.email.toLowerCase()).toBe(inv.email);
                }
                // By id only works for an email invitation.
                if (o.k === "acceptId") expect(inv.email).not.toBeNull();
                // A removed member never rejoins with an invitation issued before the removal.
                const rem = removedAt.get(a.id);
                if (rem !== undefined) expect(inv.seq).toBeGreaterThan(rem);
                expect(res.tripId).toBe(trip.id);
              } else if (res) {
                expect(wasMember).toBe(true); // joined:false only for someone already on the trip
              } else {
                // Every refusal is the generic 404, except the member cap (409) when the trip is full.
                if (err!.status === 409) seen.cap++;
                if (err!.status === 409) expect(before).toBe(MAX_MEMBERS);
                else expect(err).toEqual({ status: 404, message: INVALID });
              }
              break;
            }
            case "acceptJunk": {
              const a = accts[o.who]!;
              const err = await errorOf(acceptInvite(a.id, { token: "A".repeat(43) }));
              expect(err).toEqual({ status: 404, message: INVALID });
              break;
            }
            case "revoke": {
              const inv = issued[o.inv % Math.max(1, issued.length)];
              if (inv) await revokeInvite(owner.id, trip.id, inv.id);
              break;
            }
            case "remove": {
              const a = accts[o.who]!;
              if (await removeMember(owner.id, trip.id, a.id)) {
                removedAt.set(a.id, seq);
                expect(await isMember(a.id)).toBe(false);
              }
              break;
            }
            case "leave": {
              const a = accts[o.who]!;
              const was = await isMember(a.id);
              expect(await leaveTrip(a.id, trip.id)).toBe(was);
              break;
            }
            case "decline": {
              const inv = issued[o.inv % Math.max(1, issued.length)];
              if (!inv) break;
              const a = accts[o.who]!;
              const exists = (await prisma.tripInvite.findUnique({ where: { id: inv.id } })) !== null;
              const ok = await declineInvite(a.id, inv.id);
              // Only the Google account the invitation is addressed to can decline it.
              if (ok) {
                expect(exists).toBe(true);
                expect(a.google).toBe(true);
                expect(inv.email).toBe(a.email.toLowerCase());
              }
              break;
            }
            case "editorInvites": {
              const a = accts[o.who]!;
              const member = await isMember(a.id);
              const countBefore = await prisma.tripInvite.count();
              const err = await errorOf(createInvite(a.id, trip.id, {}).then((r) => { if (r !== null) throw new Error("non-owner created an invitation"); }));
              if (member) expect(err?.status).toBe(403);
              else expect(err).toBeNull();
              expect(await prisma.tripInvite.count()).toBe(countBefore);
              break;
            }
            case "editorRemoves": {
              const a = accts[o.who]!;
              const t = accts[o.target]!;
              const member = await isMember(a.id);
              const targetWas = await isMember(t.id);
              const invitesBefore = await prisma.tripInvite.count();
              const err = await errorOf(removeMember(a.id, trip.id, t.id).then((r) => { if (r) throw new Error("non-owner removed a member"); }));
              if (member) expect(err?.status).toBe(403);
              else expect(err).toBeNull();
              expect(await isMember(t.id)).toBe(targetWas);
              expect(await prisma.tripInvite.count()).toBe(invitesBefore);
              break;
            }
            case "strangerInvites": {
              // A trip of another owner: never reachable.
              const other = await createTrip(accts[(o.who + 1) % 13]!.id, { ...sampleTripInput, name: "theirs" });
              const a = accts[o.who]!;
              const r = await errorOf(createInvite(a.id === accts[(o.who + 1) % 13]!.id ? owner.id : a.id, other.id, {}).then((x) => { if (x !== null) throw new Error("stranger created an invitation"); }));
              expect(r).toBeNull();
              await prisma.trip.delete({ where: { id: other.id } });
              break;
            }
          }
          // Global invariants after every step.
          expect(await memberCount()).toBeLessThanOrEqual(MAX_MEMBERS);
          const rows = await prisma.tripInvite.findMany({ where: { tripId: trip.id } });
          for (const r of rows) expect(r.uses).toBeLessThanOrEqual(r.maxUses);
          expect(rows.filter((r) => r.uses < r.maxUses).length).toBeLessThanOrEqual(MAX_PENDING_INVITES);
          expect(await isMember(owner.id)).toBe(false); // the owner is never also an editor row
        }
      }),
      { numRuns: 200, seed: 20261207, endOnFailure: true },
    );
  }, 600_000);
});

describe("SEC2 invitation races", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("parallel accepts of one link never exceed maxUses", async () => {
    for (const maxUses of [1, 3, 5]) {
      await resetDb();
      const owner = await createTestUser();
      const trip = await createTrip(owner.id, sampleTripInput);
      const users = await Promise.all(Array.from({ length: 8 }, () => createTestUser()));
      const { token, invite } = (await createInvite(owner.id, trip.id, { maxUses }))!;
      const results = await Promise.allSettled(users.map((u) => acceptInvite(u.id, { token })));
      const joined = results.filter((r) => r.status === "fulfilled" && r.value.joined).length;
      expect(joined).toBe(maxUses);
      for (const r of results) if (r.status === "rejected") expect((r.reason as HttpError).status).toBe(404);
      const row = await prisma.tripInvite.findUnique({ where: { id: invite.id } });
      expect(row!.uses).toBe(maxUses);
      expect(await prisma.tripMember.count({ where: { tripId: trip.id } })).toBe(maxUses);
    }
  }, 120_000);

  it("parallel accepts by 14 accounts never push the trip past the member cap, and refused uses are not counted", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const users = await Promise.all(Array.from({ length: 14 }, () => createTestUser()));
    const links = [(await createInvite(owner.id, trip.id, { maxUses: 10 }))!, (await createInvite(owner.id, trip.id, { maxUses: 10 }))!];
    const results = await Promise.allSettled(users.map((u, i) => acceptInvite(u.id, { token: links[i % 2]!.token })));
    const joined = results.filter((r) => r.status === "fulfilled" && r.value.joined).length;
    const members = await prisma.tripMember.count({ where: { tripId: trip.id } });
    expect(members).toBeLessThanOrEqual(MAX_MEMBERS);
    expect(joined).toBe(members);
    const uses = (await prisma.tripInvite.findMany({ where: { tripId: trip.id } })).reduce((n, r) => n + r.uses, 0);
    expect(uses).toBe(members);
  }, 120_000);

  it("one account accepting the same link in parallel joins once and uses it once", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const u = await createTestUser();
    const { token, invite } = (await createInvite(owner.id, trip.id, { maxUses: 5 }))!;
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => acceptInvite(u.id, { token })));
    expect(results.filter((r) => r.status === "fulfilled" && r.value.joined).length).toBe(1);
    for (const r of results) expect(r.status).toBe("fulfilled");
    expect((await prisma.tripInvite.findUnique({ where: { id: invite.id } }))!.uses).toBe(1);
  }, 60_000);

  it("remove racing a rejoin with the old link: once the removal reports success the account is not a member", async () => {
    for (let i = 0; i < 12; i++) {
      await resetDb();
      const owner = await createTestUser();
      const trip = await createTrip(owner.id, sampleTripInput);
      const b = await createTestUser();
      const { token } = (await createInvite(owner.id, trip.id, { maxUses: 5 }))!;
      await acceptInvite(b.id, { token });
      // B leaves and immediately rejoins with the old link while the owner removes B.
      await leaveTrip(b.id, trip.id);
      const [rem, acc] = await Promise.allSettled([removeMember(owner.id, trip.id, b.id), acceptInvite(b.id, { token })]);
      const member = (await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId: trip.id, userId: b.id } } })) !== null;
      if (rem.status === "fulfilled" && rem.value) expect(member).toBe(false);
      if (acc.status === "rejected") expect((acc.reason as HttpError).status).toBe(404);
      // Whatever the order, the old link must not let B in after a successful removal (all invites were cancelled).
      if (member) expect(rem.status === "fulfilled" && rem.value).toBe(false);
    }
  }, 120_000);

  it("parallel email invitations to one address from one owner stay within the per-address cap", async () => {
    const owner = await createTestUser();
    const target = await createGoogleTestUser();
    const trips = [];
    for (let i = 0; i < 9; i++) trips.push(await createTrip(owner.id, { ...sampleTripInput, name: `t${i}` }));
    const results = await Promise.allSettled(trips.map((t) => createInvite(owner.id, t.id, { email: target.email })));
    for (const r of results) if (r.status === "rejected") expect((r.reason as HttpError).status).toBe(409);
    const pending = await prisma.tripInvite.count({ where: { email: target.email.toLowerCase(), uses: 0 } });
    expect(pending).toBeLessThanOrEqual(MAX_PENDING_PER_ADDRESS);
  }, 120_000);

  it("parallel link invitations to one trip stay within the pending cap", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => createInvite(owner.id, trip.id, { maxUses: 2 })));
    for (const r of results) if (r.status === "rejected") expect((r.reason as HttpError).status).toBe(409);
    expect(await prisma.tripInvite.count({ where: { tripId: trip.id } })).toBeLessThanOrEqual(MAX_PENDING_INVITES);
  }, 120_000);

  it("decline racing accept of the same email invitation: never two outcomes that both changed state twice", async () => {
    for (let i = 0; i < 8; i++) {
      await resetDb();
      const owner = await createTestUser();
      const trip = await createTrip(owner.id, sampleTripInput);
      const g = await createGoogleTestUser();
      const { invite } = (await createInvite(owner.id, trip.id, { email: g.email }))!;
      const [acc] = await Promise.allSettled([acceptInvite(g.id, { inviteId: invite.id }), declineInvite(g.id, invite.id)]);
      const member = (await prisma.tripMember.count({ where: { tripId: trip.id } })) === 1;
      if (acc.status === "fulfilled") expect(member).toBe(acc.value.joined);
      else expect(member).toBe(false);
    }
  }, 120_000);
});
