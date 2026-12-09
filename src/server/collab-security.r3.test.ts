import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { prisma } from "./db";
import { acceptInvite, createInvite, leaveTrip, removeMember } from "./invites";
import { MAX_ACTIVITY_PER_TRIP, MAX_MEMBER_ACTIVITY_PER_TRIP, MAX_PROTECTED_ACTIVITY_PER_TRIP, listActivity, recordActivity } from "./trip-activity";
import { createTrip, updateTrip } from "./trips";
import { addStop, deleteStop } from "./stops";
import { changePassword, revokeAllSessions } from "./users";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";

const kinds = async (tripId: string) => (await listActivity(tripId)).map((a) => a.kind);

async function shared() {
  const owner = await createTestUser();
  const editor = await createTestUser();
  const trip = await createTrip(owner.id, sampleTripInput);
  const invite = await createInvite(owner.id, trip.id, { maxUses: 30, expiresInDays: 30 } as never);
  await acceptInvite(editor.id, { token: invite!.token });
  return { owner, editor, trip, invite: invite! };
}

describe("R3-H1: sign out everywhere and password change cancel the account's invitations", () => {
  beforeEach(resetDb);

  it("revokeAllSessions deletes the invitations the account created, so an old link can no longer be used", async () => {
    const { owner, invite, trip } = await shared();
    const link = await createInvite(owner.id, trip.id, { maxUses: 5, expiresInDays: 7 } as never);
    const joiner = await createTestUser();
    await revokeAllSessions(owner.id);
    expect(await prisma.tripInvite.count({ where: { createdById: owner.id } })).toBe(0);
    await expect(acceptInvite(joiner.id, { token: link!.token })).rejects.toMatchObject({ status: 404 });
    await expect(acceptInvite(joiner.id, { token: invite.token })).rejects.toMatchObject({ status: 404 });
  });

  it("changePassword does the same, only when the change succeeds", async () => {
    const owner = await prisma.user.create({ data: { email: "o@example.com", passwordHash: await bcrypt.hash("correct-horse", 4) } });
    const trip = await createTrip(owner.id, sampleTripInput);
    await createInvite(owner.id, trip.id, { maxUses: 5, expiresInDays: 7 } as never);
    expect(await changePassword(owner.id, "wrong", "new-password-1")).toBe(false);
    expect(await prisma.tripInvite.count({ where: { createdById: owner.id } })).toBe(1);
    expect(await changePassword(owner.id, "correct-horse", "new-password-1")).toBe(true);
    expect(await prisma.tripInvite.count({ where: { createdById: owner.id } })).toBe(0);
  });
});

describe("R3-H1: membership changes are in the activity list", () => {
  beforeEach(resetDb);

  it("records member_joined, member_left and member_removed", async () => {
    const { owner, editor, trip, invite } = await shared();
    expect(await kinds(trip.id)).toContain("member_joined");
    const second = await createTestUser();
    await acceptInvite(second.id, { token: invite.token });
    await leaveTrip(editor.id, trip.id);
    expect(await kinds(trip.id)).toContain("member_left");
    await removeMember(owner.id, trip.id, second.id);
    // The trip has no members left, so nothing is written for the last removal; add one back to see it.
    const third = await createTestUser();
    const again = await createInvite(owner.id, trip.id, { maxUses: 5, expiresInDays: 7 } as never);
    await acceptInvite(third.id, { token: again!.token });
    await acceptInvite(second.id, { token: again!.token });
    await removeMember(owner.id, trip.id, second.id);
    expect(await kinds(trip.id)).toContain("member_removed");
  });
});

describe("R3-H2: the activity log cannot be flushed by no-op edits", () => {
  beforeEach(resetDb);

  it("a trip PATCH that changes nothing writes no activity row", async () => {
    const { editor, trip } = await shared();
    const before = await prisma.tripActivity.count({ where: { tripId: trip.id } });
    await updateTrip(editor.id, trip.id, { name: trip.name });
    await updateTrip(editor.id, trip.id, { plannedDate: sampleTripInput.plannedDate });
    expect(await prisma.tripActivity.count({ where: { tripId: trip.id } })).toBe(before);
    await updateTrip(editor.id, trip.id, { name: "A new name" });
    expect(await kinds(trip.id)).toContain("trip_changed");
  });

  it("the trim deletes trip_changed rows before stop_deleted and member rows", async () => {
    const { editor, trip } = await shared();
    const stop = await addStop(editor.id, trip.id, { name: "Mesa Arch", lat: 38.4, lng: -109.8, source: "manual", lightPref: "any", priority: "normal", dwellMinutes: 30 } as never);
    await deleteStop(editor.id, stop!.id as string);
    for (let i = 0; i < MAX_ACTIVITY_PER_TRIP + 10; i++) {
      await prisma.$transaction((tx) => recordActivity(tx, { tripId: trip.id, userId: editor.id, kind: "trip_changed" }));
    }
    const k = await kinds(trip.id);
    expect(k).toContain("stop_deleted");
    expect(k).toContain("member_joined");
    expect(await prisma.tripActivity.count({ where: { tripId: trip.id } })).toBeLessThanOrEqual(MAX_ACTIVITY_PER_TRIP + MAX_PROTECTED_ACTIVITY_PER_TRIP + MAX_MEMBER_ACTIVITY_PER_TRIP);
  });
});

describe("R5S-1 / R5S-2: the trim keeps the newest row and protects member and deletion rows", () => {
  beforeEach(resetDb);
  const record = (tripId: string, userId: string, kind: "stop_changed" | "trip_changed" | "stop_added" | "stop_deleted") =>
    prisma.$transaction((tx) => recordActivity(tx, { tripId, userId, kind }));

  it("a trip_changed written after a full list of stop edits is the newest listed row", async () => {
    const { editor, trip } = await shared();
    for (let i = 0; i < MAX_ACTIVITY_PER_TRIP + 5; i++) await record(trip.id, editor.id, "stop_changed");
    await record(trip.id, editor.id, "trip_changed");
    expect((await listActivity(trip.id))[0]!.kind).toBe("trip_changed");
  });

  it("a stop edit written after a full list of stop_deleted rows survives", async () => {
    const { editor, trip } = await shared();
    for (let i = 0; i < MAX_PROTECTED_ACTIVITY_PER_TRIP + 5; i++) await record(trip.id, editor.id, "stop_deleted");
    await record(trip.id, editor.id, "stop_changed");
    expect((await listActivity(trip.id))[0]!.kind).toBe("stop_changed");
  });

  it("junk add/delete pairs cannot push the member_joined row out", async () => {
    const { editor, trip } = await shared();
    for (let i = 0; i < 60; i++) {
      await record(trip.id, editor.id, "stop_added");
      await record(trip.id, editor.id, "stop_deleted");
    }
    const list = await listActivity(trip.id);
    expect(list.map((a) => a.kind)).toContain("member_joined");
    const times = list.map((a) => a.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
  });
});

describe("R6S-2 / R5S-1: the member class trim", () => {
  beforeEach(resetDb);
  const member = (tripId: string, userId: string, kind: "member_joined" | "member_left") => prisma.$transaction((tx) => recordActivity(tx, { tripId, userId, kind }));

  it("keeps the newest member row and caps the class at the maximum when 31 or more are written", async () => {
    const { editor, trip } = await shared();
    for (let i = 0; i < MAX_MEMBER_ACTIVITY_PER_TRIP + 5; i++) await member(trip.id, editor.id, i % 2 ? "member_left" : "member_joined");
    const rows = await prisma.tripActivity.findMany({ where: { tripId: trip.id, kind: { startsWith: "member_" } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    expect(rows).toHaveLength(MAX_MEMBER_ACTIVITY_PER_TRIP);
    expect(rows[0]!.kind).toBe((MAX_MEMBER_ACTIVITY_PER_TRIP + 4) % 2 ? "member_left" : "member_joined");
  });

  it("15 leave/rejoin cycles by one account through a 30-use link cannot flush an earlier stranger's rows", async () => {
    const owner = await createTestUser();
    const a = await createTestUser();
    const b = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const invite = (await createInvite(owner.id, trip.id, { maxUses: 30, expiresInDays: 30 } as never))!;
    const stays = await createTestUser(); // a trip with no member left records nothing, so someone stays
    await acceptInvite(stays.id, { token: invite.token });
    await acceptInvite(a.id, { token: invite.token });
    await leaveTrip(a.id, trip.id);
    for (let i = 0; i < 15; i++) {
      await acceptInvite(b.id, { token: invite.token });
      await leaveTrip(b.id, trip.id);
    }
    const mine = await prisma.tripActivity.findMany({ where: { tripId: trip.id, userId: a.id } });
    expect(mine.map((r) => r.kind).sort()).toEqual(["member_joined", "member_left"]);
    expect(await prisma.tripActivity.count({ where: { tripId: trip.id, kind: { startsWith: "member_" } } })).toBe(MAX_MEMBER_ACTIVITY_PER_TRIP);
  });

  it("a trim on trip A leaves trip B's rows alone", async () => {
    const { editor, trip } = await shared();
    const other = await shared();
    const before = await prisma.tripActivity.count({ where: { tripId: other.trip.id } });
    for (let i = 0; i < MAX_MEMBER_ACTIVITY_PER_TRIP + 5; i++) await member(trip.id, editor.id, "member_joined");
    for (let i = 0; i < MAX_ACTIVITY_PER_TRIP + 5; i++) await prisma.$transaction((tx) => recordActivity(tx, { tripId: trip.id, userId: editor.id, kind: "stop_changed" }));
    expect(await prisma.tripActivity.count({ where: { tripId: other.trip.id } })).toBe(before);
  });

  it("R7B-3: member_removed rows are recorded under the owner (the actor), not the removed person", async () => {
    const { owner, editor, trip, invite } = await shared();
    await acceptInvite((await createTestUser()).id, { token: invite.token }); // a trip with no member left records nothing
    await removeMember(owner.id, trip.id, editor.id);
    const removed = await prisma.tripActivity.findMany({ where: { tripId: trip.id, kind: "member_removed" } });
    expect(removed).toHaveLength(1);
    expect(removed[0]!.userId).toBe(owner.id);
  });

  it("R7B-3: one trip's member trim leaves another trip's member rows untouched", async () => {
    const { editor, trip } = await shared();
    const other = await shared();
    await member(other.trip.id, other.editor.id, "member_left");
    const before = await prisma.tripActivity.findMany({ where: { tripId: other.trip.id }, select: { id: true }, orderBy: { id: "asc" } });
    expect(before.length).toBeGreaterThan(0);
    for (let i = 0; i < MAX_MEMBER_ACTIVITY_PER_TRIP + 5; i++) await member(trip.id, editor.id, "member_joined");
    expect(await prisma.tripActivity.findMany({ where: { tripId: other.trip.id }, select: { id: true }, orderBy: { id: "asc" } })).toEqual(before);
  });
});
