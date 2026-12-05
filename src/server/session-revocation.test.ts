import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db";
import { clearRevocationCache, isSessionRevoked, revokeSession } from "./session-revocation";
import { sweepSharedLimits } from "./shared-limit";
import { resetDb } from "../../tests/helpers/db";

describe("session revocation", () => {
  beforeEach(async () => {
    await resetDb();
    clearRevocationCache();
  });

  it("refuses a revoked sid at once, even right after a 'not revoked' answer was cached", async () => {
    expect(await isSessionRevoked("sid-a")).toBe(false);
    await revokeSession("sid-a", Math.floor(Date.now() / 1000) + 3600);
    expect(await isSessionRevoked("sid-a")).toBe(true);
    expect(await isSessionRevoked("sid-b")).toBe(false);
  });

  it("outlives any copy of the cookie: a refresh just before sign-out re-issues it for the full session lifetime", async () => {
    const now = Date.now();
    await revokeSession("sid-long", Math.floor(now / 1000) + 60, now); // the signed-out cookie itself ends soon
    const copyEnds = now + 30 * 24 * 60 * 60 * 1000 + 15_000; // refreshed at sign-out, plus the decoder's clock tolerance
    await sweepSharedLimits(copyEnds);
    clearRevocationCache();
    expect(await isSessionRevoked("sid-long", copyEnds)).toBe(true);
  });

  it("a check that read before a revoke does not cache 'not revoked' over it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const spy = vi.spyOn(prisma.rateLimitCounter, "findUnique").mockImplementationOnce((() => gate.then(() => null)) as never);
    const pending = isSessionRevoked("sid-race"); // reads "no row", then waits
    await revokeSession("sid-race", Math.floor(Date.now() / 1000) + 3600);
    release();
    expect(await pending).toBe(false); // this request began before the revoke
    spy.mockRestore();
    expect(await isSessionRevoked("sid-race")).toBe(true); // but the next one must see it, not a stale cache entry
  });
});
