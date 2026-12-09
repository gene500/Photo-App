import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "./db";
import { guardPasswordProof } from "./login-guard";
import { clearAllLimits, hit, POLICIES } from "./rate-limit";
import { clearSecurityEventMemory } from "./security-events";
import { createTestUser, resetDb } from "../../tests/helpers/db";

const LIMIT = POLICIES["password-proof"].limit;
const wrongNo = async () => null as null | boolean;
const isWrong = (r: boolean | null) => r === null;
const lockEvents = (userId: string) => prisma.securityEvent.count({ where: { userId, kind: "login_locked" } });
const settle = () => new Promise((r) => setTimeout(r, 100));

describe("guardPasswordProof (account password proofs)", () => {
  beforeEach(async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    clearSecurityEventMemory();
    await resetDb();
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
  });

  it("records exactly one login_locked event at the 8th wrong proof, and refuses the 9th with 429", async () => {
    const u = await createTestUser();
    for (let i = 0; i < LIMIT; i++) {
      if (i === LIMIT - 1) expect(await lockEvents(u.id)).toBe(0);
      await guardPasswordProof(u.id, wrongNo, isWrong);
    }
    await settle();
    expect(await lockEvents(u.id)).toBe(1);
    // Its own detail, so the owner panel does not call it a sign-in lock (N8-1).
    expect((await prisma.securityEvent.findFirst({ where: { userId: u.id, kind: "login_locked" } }))?.detail).toBe("password_proof");
    await expect(guardPasswordProof(u.id, wrongNo, isWrong)).rejects.toMatchObject({ status: 429 });
    await settle();
    expect(await lockEvents(u.id)).toBe(1);
  });

  it("20 parallel wrong proofs evaluate at most 8 passwords", async () => {
    const u = await createTestUser();
    let checked = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => guardPasswordProof(u.id, async () => { checked++; await new Promise((r) => setTimeout(r, 20)); return null as null | boolean; }, isWrong)),
    );
    expect(checked).toBe(LIMIT);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(20 - LIMIT);
    await settle();
    expect(await lockEvents(u.id)).toBe(1);
  });

  it("a correct password (or another outcome, or an error) gives the attempt back", async () => {
    const u = await createTestUser();
    for (let i = 0; i < LIMIT * 2; i++) await guardPasswordProof(u.id, async () => true as null | boolean, isWrong);
    for (let i = 0; i < LIMIT * 2; i++) await expect(guardPasswordProof(u.id, async () => { throw new Error("boom"); }, isWrong)).rejects.toThrow("boom");
    // Still all 8 attempts left.
    for (let i = 0; i < LIMIT; i++) await guardPasswordProof(u.id, wrongNo, isWrong);
    await expect(guardPasswordProof(u.id, wrongNo, isWrong)).rejects.toMatchObject({ status: 429 });
  });

  it("keeps the 8-per-15-minutes limit and points to Sign out everywhere in its 429 message", async () => {
    expect(POLICIES["password-proof"]).toMatchObject({ limit: 8, windowMs: 15 * 60_000 });
    const u = await createTestUser();
    for (let i = 0; i < LIMIT; i++) await guardPasswordProof(u.id, wrongNo, isWrong);
    await expect(guardPasswordProof(u.id, wrongNo, isWrong)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("Sign out everywhere") });
  });

  it("a full login-email-failures map does not block the proof", async () => {
    const u = await createTestUser();
    for (let i = 0; i < 10_000; i++) hit("login-email-failures", `junk-${i}`);
    await expect(guardPasswordProof(u.id, async () => true as null | boolean, isWrong)).resolves.toBe(true);
  });
});
