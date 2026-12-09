import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { changePassword, createUser, DuplicateEmailError, getSessionVersion, revokeAllSessions, verifyCredentials } from "./users";
import { resetDb } from "../../tests/helpers/db";

describe("users", () => {
  beforeEach(resetDb);

  it("stores a bcrypt hash, never the password, with a normalized email", async () => {
    const user = await createUser("  Ann@Example.COM ", "correct-horse");
    expect(user.email).toBe("ann@example.com");
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.passwordHash).not.toContain("correct-horse");
    expect(row.passwordHash).toMatch(/^\$2[aby]\$/);
  });

  it("rejects a duplicate email regardless of case", async () => {
    await createUser("ann@example.com", "correct-horse");
    await expect(createUser("ANN@example.com", "another-pass")).rejects.toBeInstanceOf(
      DuplicateEmailError,
    );
  });

  it("verifies the right password", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    expect(await verifyCredentials("Ann@Example.com", "correct-horse")).toEqual({ ...user, sessionVersion: 0 });
  });

  it("returns null for a wrong password or unknown email", async () => {
    await createUser("ann@example.com", "correct-horse");
    expect(await verifyCredentials("ann@example.com", "wrong-horse")).toBeNull();
    expect(await verifyCredentials("nobody@example.com", "correct-horse")).toBeNull();
  });

  it("rejects a password longer than 72 bytes even when its first 72 bytes match", async () => {
    const base = "a".repeat(72);
    const user = await createUser("ann@example.com", base);
    expect(await verifyCredentials("ann@example.com", base)).toEqual({ ...user, sessionVersion: 0 });
    expect(await verifyCredentials("ann@example.com", base + "extra")).toBeNull();
    // 36 two-byte characters are 72 bytes; one more character passes 72 bytes
    const wide = "é".repeat(36);
    await createUser("bob@example.com", wide);
    expect(await verifyCredentials("bob@example.com", wide + "é")).toBeNull();
  });

  it("changePassword and deleteAccount also refuse a password longer than 72 bytes with a matching first 72", async () => {
    const { deleteAccount } = await import("./users");
    const base = "a".repeat(72);
    const user = await createUser("ann@example.com", base);
    expect(await changePassword(user.id, base + "extra", "new-password-1")).toBe(false);
    expect(await deleteAccount(user.id, { password: base + "extra" })).toBeNull();
    expect(await prisma.user.count()).toBe(1);
    expect(await verifyCredentials("ann@example.com", base)).toEqual({ ...user, sessionVersion: 0 });
  });

  it("still runs a bcrypt comparison when the email is unknown (no timing tell)", async () => {
    await createUser("ann@example.com", "correct-horse");
    const compare = vi.spyOn(bcrypt, "compare");
    await verifyCredentials("nobody@example.com", "whatever-pass");
    expect(compare).toHaveBeenCalledTimes(1);
    compare.mockRestore();
  });

  it("revokeAllSessions and changePassword bump the session version", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    expect(await getSessionVersion(user.id)).toBe(0);
    await revokeAllSessions(user.id);
    expect(await getSessionVersion(user.id)).toBe(1);
    expect(await changePassword(user.id, "wrong-password", "new-password-1")).toBe(false);
    expect(await getSessionVersion(user.id)).toBe(1);
    expect(await changePassword(user.id, "correct-horse", "new-password-1")).toBe(true);
    expect(await getSessionVersion(user.id)).toBe(2);
    expect(await verifyCredentials("ann@example.com", "new-password-1")).toEqual({ ...user, sessionVersion: 2 });
    expect(await verifyCredentials("ann@example.com", "correct-horse")).toBeNull();
    expect(await getSessionVersion("missing")).toBeNull();
  });
});

describe("changePassword races", () => {
  beforeEach(resetDb);
  it("lets only one of several simultaneous changes win", async () => {
    const user = await createUser("race@example.com", "correct-horse");
    const results = await Promise.all(["aaaa-1111", "bbbb-2222", "cccc-3333"].map((p) => changePassword(user.id, "correct-horse", p)));
    expect(results.filter((r) => r === true)).toHaveLength(1);
    expect(results.filter((r) => r === "conflict" || r === false)).toHaveLength(2);
    expect(await getSessionVersion(user.id)).toBe(1);
  });
});

describe("deleteAccount", () => {
  beforeEach(resetDb);

  it("refuses a wrong password and keeps everything", async () => {
    const { deleteAccount } = await import("./users");
    const user = await createUser("del@example.com", "correct-horse");
    expect(await deleteAccount(user.id, { password: "wrong-password" })).toBeNull();
    expect(await prisma.user.count()).toBe(1);
  });

  it("reports an account that is already gone, not a wrong password", async () => {
    const { deleteAccount, ACCOUNT_GONE } = await import("./users");
    const user = await createUser("gone@example.com", "correct-horse");
    await prisma.user.delete({ where: { id: user.id } });
    expect(await deleteAccount(user.id, { password: "correct-horse" })).toBe(ACCOUNT_GONE);
  });

  it("password accounts do not need a recent sign-in", async () => {
    const { deleteAccount } = await import("./users");
    const user = await createUser("old@example.com", "correct-horse");
    expect(await deleteAccount(user.id, { password: "correct-horse", authTime: 1 })).toEqual({ photoUrls: [] });
  });

  it("also returns the files of upload records no stop points at, without repeating one", async () => {
    const { deleteAccount } = await import("./users");
    const user = await createUser("orph@example.com", "correct-horse");
    const trip = await prisma.trip.create({ data: { userId: user.id, name: "t", plannedDate: new Date("2026-07-01") } });
    await prisma.stop.create({ data: { tripId: trip.id, name: "s", lat: 1, lng: 2, order: 0, source: "manual", photoUrl: "/api/uploads/a.jpg" } });
    await prisma.photoFile.create({ data: { photoUrl: "/api/uploads/a.jpg", userId: user.id, bytes: 1 } });
    await prisma.photoFile.create({ data: { photoUrl: "/api/uploads/orphan.jpg", userId: user.id, bytes: 1, pendingUntil: BigInt(Date.now() + 60_000) } });
    const result = await deleteAccount(user.id, { password: "correct-horse" });
    expect(result).not.toBeNull();
    expect((result as { photoUrls: string[] }).photoUrls.sort()).toEqual(["/api/uploads/a.jpg", "/api/uploads/orphan.jpg"]);
    expect(await prisma.photoFile.count()).toBe(0);
  });

  it("deletes invitations to the address only for a Google-verified account", async () => {
    const { deleteAccount } = await import("./users");
    const owner = await createUser("inviter@example.com", "correct-horse");
    const trip = await prisma.trip.create({ data: { userId: owner.id, name: "t", plannedDate: new Date("2026-07-01") } });
    const inv = (email: string, h: string) => prisma.tripInvite.create({ data: { tripId: trip.id, email, createdById: owner.id, tokenHash: h, expiresAt: new Date(Date.now() + 86_400_000), maxUses: 1 } });
    await inv("pw@example.com", "h1");
    const pw = await createUser("pw@example.com", "correct-horse");
    await deleteAccount(pw.id, { password: "correct-horse" });
    expect(await prisma.tripInvite.count()).toBe(1); // an unverified account cannot wipe it
    await inv("g@example.com", "h2");
    const g = await prisma.user.create({ data: { email: "g@example.com", passwordHash: await bcrypt.hash("correct-horse", 4), passwordSet: true, googleSub: "sub-g" } });
    await deleteAccount(g.id, { password: "correct-horse" });
    expect(await prisma.tripInvite.findMany({ select: { email: true } })).toEqual([{ email: "pw@example.com" }]);
  });

  it("deletes the user with trips and stops, returning photo urls", async () => {
    const { deleteAccount } = await import("./users");
    const user = await createUser("del2@example.com", "correct-horse");
    const other = await createUser("keep@example.com", "correct-horse");
    const trip = await prisma.trip.create({ data: { userId: user.id, name: "t", plannedDate: new Date("2026-07-01") } });
    await prisma.trip.create({ data: { userId: other.id, name: "keep", plannedDate: new Date("2026-07-01") } });
    await prisma.stop.create({ data: { tripId: trip.id, name: "s", lat: 1, lng: 2, order: 0, source: "manual", photoUrl: "/api/uploads/a.jpg" } });
    expect(await deleteAccount(user.id, { password: "correct-horse" })).toEqual({ photoUrls: ["/api/uploads/a.jpg"] });
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
    expect(await prisma.stop.count()).toBe(0);
    expect(await prisma.trip.count()).toBe(1);
    expect(await getSessionVersion(user.id)).toBeNull();
  });

  describe("account profile (A117)", () => {
    it("counts only owned trips that have other members, and reads the name", async () => {
      const { getAccountProfile, setDisplayName } = await import("./users");
      const owner = await createUser("own@example.com", "correct-horse");
      const editor = await createUser("ed@example.com", "correct-horse");
      const mk = (userId: string, name: string) => prisma.trip.create({ data: { userId, name, plannedDate: new Date("2026-07-01") } });
      const solo = await mk(owner.id, "solo");
      const shared = await mk(owner.id, "shared");
      const shared2 = await mk(owner.id, "shared2");
      const theirs = await mk(editor.id, "theirs");
      await prisma.tripMember.create({ data: { tripId: shared.id, userId: editor.id, role: "editor", invitedById: owner.id } });
      await prisma.tripMember.create({ data: { tripId: shared2.id, userId: editor.id, role: "editor", invitedById: owner.id } });
      await prisma.tripMember.create({ data: { tripId: theirs.id, userId: owner.id, role: "editor", invitedById: editor.id } });
      expect(solo.id).toBeTruthy();
      // The owner owns 3 trips, 2 of them with another member; being a member of someone else's trip does not count.
      expect(await getAccountProfile(owner.id)).toEqual({ name: null, sharedOwnedTrips: 2 });
      expect(await getAccountProfile(editor.id)).toEqual({ name: null, sharedOwnedTrips: 1 });
      await setDisplayName(owner.id, "Ann");
      expect((await getAccountProfile(owner.id)).name).toBe("Ann");
      await setDisplayName(owner.id, null);
      expect((await getAccountProfile(owner.id)).name).toBeNull();
    });
    it("an unknown account has no name and no shared trips", async () => {
      const { getAccountProfile } = await import("./users");
      expect(await getAccountProfile("nobody")).toEqual({ name: null, sharedOwnedTrips: 0 });
    });
    it("deleting a member's account removes only the membership, deleting the owner's removes the trip for everyone", async () => {
      const { deleteAccount } = await import("./users");
      const owner = await createUser("o2@example.com", "correct-horse");
      const editor = await createUser("e2@example.com", "correct-horse");
      const trip = await prisma.trip.create({ data: { userId: owner.id, name: "t", plannedDate: new Date("2026-07-01") } });
      await prisma.tripMember.create({ data: { tripId: trip.id, userId: editor.id, role: "editor", invitedById: owner.id } });
      await deleteAccount(editor.id, { password: "correct-horse" });
      expect(await prisma.trip.count()).toBe(1);
      expect(await prisma.tripMember.count()).toBe(0);
      await prisma.tripMember.create({ data: { tripId: trip.id, userId: (await createUser("e3@example.com", "correct-horse")).id, role: "editor", invitedById: owner.id } });
      await deleteAccount(owner.id, { password: "correct-horse" });
      expect(await prisma.trip.count()).toBe(0);
      expect(await prisma.tripMember.count()).toBe(0);
    });
  });
});
