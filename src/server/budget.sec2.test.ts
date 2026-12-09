import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { claimSignedMapLoad, SIGNED_ADDRESS_MONTH_CAP, SIGNED_USER_MONTH_CAP } from "./budget";
import { ipKey } from "./rate-limit";
import { resetDb } from "../../tests/helpers/db";

/**
 * SEC2 round 2 (T27-2): the signed-in map-load counters cannot be bypassed by writing an address another way or by
 * rotating /64s inside one /48, and parallel claims never overshoot a cap.
 */
const g16 = fc.integer({ min: 0, max: 0xffff });

describe("SEC2 budget address keys", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("rotating /64s, letter case and zero padding inside one /48 all count against one address cap", async () => {
    await fc.assert(
      fc.asyncProperty(fc.tuple(g16.filter((x) => x !== 0 && x !== 0x64), g16, g16), fc.array(fc.tuple(g16, g16, fc.boolean(), fc.boolean()), { minLength: 8, maxLength: 8 }), async (p48, variants) => {
        await resetDb();
        const now = Date.UTC(2026, 11, 7);
        let claimed = 0;
        for (let i = 0; i < SIGNED_ADDRESS_MONTH_CAP + 5; i++) {
          const [sub, host, upper, pad] = variants[i % variants.length]!;
          const groups = [...p48, sub, host, 0, 0, i & 0xffff].map((n) => (pad ? n.toString(16).padStart(4, "0") : n.toString(16)));
          const text = groups.join(":");
          const address = ipKey(upper ? text.toUpperCase() : text);
          // A new account for every load, so only the address cap can stop it.
          if (await claimSignedMapLoad(`user-${i}`, address, now)) claimed++;
        }
        expect(claimed).toBe(SIGNED_ADDRESS_MONTH_CAP);
      }),
      { numRuns: 3, seed: 20261207 },
    );
  }, 600_000);

  it("parallel claims for one account never pass its monthly cap", async () => {
    const now = Date.UTC(2026, 11, 7);
    const results = await Promise.all(Array.from({ length: SIGNED_USER_MONTH_CAP + 40 }, (_, i) => claimSignedMapLoad("one-user", `10.0.${i >> 8}.${i & 255}`, now)));
    expect(results.filter(Boolean).length).toBe(SIGNED_USER_MONTH_CAP);
  }, 120_000);
});
