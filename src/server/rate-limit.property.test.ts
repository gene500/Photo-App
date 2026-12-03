import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POLICIES, type PolicyName, clearAllLimits, hit, ipKey, isBlocked, peek, resetLimit } from "./rate-limit";

const CONFIG = { numRuns: 100, seed: 20261202 };
const names = Object.keys(POLICIES) as PolicyName[];
const policy = fc.constantFrom(...names);
const key = fc.string({ minLength: 1, maxLength: 12 });
const start = fc.integer({ min: 1_000_000, max: 2_000_000_000_000 });

describe("rate limiter properties", () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = ""; // the test setup switches the limiter off; here it is the thing under test
    clearAllLimits();
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    clearAllLimits();
  });

  it("inside one window exactly min(hits, limit) single hits are allowed, and the counter equals the hits made", () => {
    fc.assert(
      fc.property(policy, key, start, fc.integer({ min: 0, max: 400 }), (name, k, t0, hits) => {
        clearAllLimits();
        const { limit, windowMs } = POLICIES[name];
        let ok = 0;
        let previous = 0;
        for (let i = 0; i < hits; i++) {
          // Times move forward but stay inside the window that the first hit opened.
          const r = hit(name, k, t0 + Math.floor((i * (windowMs - 1)) / Math.max(1, hits)));
          if (r.ok) ok++;
          else {
            expect(r.retryAfter).toBeGreaterThanOrEqual(1);
            expect(r.retryAfter).toBeLessThanOrEqual(Math.ceil(windowMs / 1000));
          }
          const seen = peek(name, k, t0);
          expect(seen).toBeGreaterThanOrEqual(previous); // counters only increase within a window
          previous = seen;
        }
        expect(ok).toBe(Math.min(hits, limit));
        expect(peek(name, k, t0)).toBe(hits);
      }),
      CONFIG,
    );
  });

  it("once a key is refused it stays refused for the rest of the window, and the refused hits do not push the window out", () => {
    fc.assert(
      fc.property(policy, key, start, fc.integer({ min: 1, max: 50 }), (name, k, t0, extra) => {
        clearAllLimits();
        const { limit, windowMs } = POLICIES[name];
        for (let i = 0; i < limit; i++) hit(name, k, t0);
        for (let i = 0; i < extra; i++) expect(hit(name, k, t0 + i).ok).toBe(false);
        expect(isBlocked(name, k, t0 + extra).ok).toBe(false);
        // The window still ends where the first hit put it: a hit just after it is allowed again, with a fresh count.
        expect(hit(name, k, t0 + windowMs).ok).toBe(true);
        expect(peek(name, k, t0 + windowMs)).toBe(1);
      }),
      { ...CONFIG, numRuns: 60 },
    );
  });

  it("looking (isBlocked, peek) never counts, never creates a key, and agrees with the next hit", () => {
    fc.assert(
      fc.property(policy, key, start, fc.integer({ min: 0, max: 80 }), (name, k, t0, hits) => {
        clearAllLimits();
        for (let i = 0; i < hits; i++) hit(name, k, t0);
        const before = peek(name, k, t0);
        const blocked = isBlocked(name, k, t0);
        isBlocked(name, k, t0);
        expect(peek(name, k, t0)).toBe(before);
        expect(peek(name, `other-${k}`, t0)).toBe(0);
        isBlocked(name, `other-${k}`, t0);
        expect(peek(name, `other-${k}`, t0)).toBe(0);
        // isBlocked says whether the NEXT hit would be refused... except a hit exactly at the limit is the last allowed one.
        expect(blocked.ok).toBe(hit(name, k, t0).ok);
      }),
      CONFIG,
    );
  });

  it("keys and policies are independent, and resetLimit clears only its own key", () => {
    fc.assert(
      fc.property(policy, key, key, start, (name, a, b, t0) => {
        fc.pre(a !== b);
        clearAllLimits();
        for (let i = 0; i < 3; i++) hit(name, a, t0);
        hit(name, b, t0);
        expect(peek(name, a, t0)).toBe(3);
        expect(peek(name, b, t0)).toBe(1);
        resetLimit(name, a);
        expect(peek(name, a, t0)).toBe(0);
        expect(peek(name, b, t0)).toBe(1);
      }),
      CONFIG,
    );
  });

  it("hitting with several units at once counts exactly those units", () => {
    fc.assert(
      fc.property(policy, key, start, fc.array(fc.integer({ min: 1, max: 20 }), { maxLength: 20 }), (name, k, t0, units) => {
        clearAllLimits();
        let total = 0;
        for (const u of units) {
          const r = hit(name, k, t0, u);
          total += u;
          expect(r.ok).toBe(total <= POLICIES[name].limit);
        }
        expect(peek(name, k, t0)).toBe(total);
      }),
      CONFIG,
    );
  });

  it("ipKey never throws, is stable when applied twice, and keeps IPv4 as it is", () => {
    fc.assert(
      fc.property(fc.oneof(fc.ipV4(), fc.ipV6(), fc.string()), (raw) => {
        const once = ipKey(raw);
        expect(typeof once).toBe("string");
        expect(ipKey(once)).toBe(once);
      }),
      CONFIG,
    );
    fc.assert(fc.property(fc.ipV4(), (ip) => { expect(ipKey(ip)).toBe(ip.split(".").map(Number).join(".")); }), CONFIG);
  });

  it("two IPv6 addresses in the same /64 share one key", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 4, maxLength: 4 }), fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 }), (prefix, tails) => {
        // Avoid the prefixes that mean an embedded IPv4 address (::ffff:a.b.c.d and 64:ff9b::/96).
        fc.pre(!(prefix[0] === 0 && prefix[1] === 0 && prefix[2] === 0 && prefix[3] === 0) && prefix[0] !== 0x64);
        const addr = (t: number[]) => [...prefix, ...t].map((g) => g.toString(16)).join(":");
        expect(ipKey(addr(tails.slice(0, 4)))).toBe(ipKey(addr(tails.slice(4))));
      }),
      CONFIG,
    );
  });
});
