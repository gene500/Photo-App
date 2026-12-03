import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EXACT_MAX, PENALTY, optimizeOrder, sanitiseDurations } from "./optimize-order";

const CONFIG = { numRuns: 100, seed: 20261202 };

/** A square matrix of drive seconds (integers, so sums are exact), zero diagonal; some cells may be unreachable (NaN / Infinity). */
const matrix = (minN: number, maxN: number, withBad = false) =>
  fc.integer({ min: minN, max: maxN }).chain((n) =>
    fc.array(fc.array(withBad ? fc.oneof({ weight: 8, arbitrary: fc.integer({ min: 0, max: 5000 }) }, { weight: 1, arbitrary: fc.constantFrom(NaN, Infinity, -Infinity) }) : fc.integer({ min: 0, max: 5000 }), { minLength: n, maxLength: n }), { minLength: n, maxLength: n }),
  );

const cost = (d: number[][], order: number[]) => {
  const s = sanitiseDurations(d);
  let sum = 0;
  for (let i = 1; i < order.length; i++) sum += s[order[i - 1]!]![order[i]!]!;
  return sum;
};

/** Reference answer by trying every order (only for tiny n). */
const bruteForce = (d: number[][]) => {
  const n = d.length;
  let best = Infinity;
  const go = (order: number[], left: number[]) => {
    if (!left.length) return void (best = Math.min(best, cost(d, order)));
    for (const x of left) go([...order, x], left.filter((y) => y !== x));
  };
  go([0], Array.from({ length: n - 1 }, (_, i) => i + 1));
  return best;
};

const isPermutation = (order: number[], n: number) => order.length === n && [...order].sort((a, b) => a - b).every((v, i) => v === i);

describe("optimizeOrder properties", () => {
  it("returns a permutation of 0..n-1 that starts at 0, up to EXACT_MAX and beyond", () => {
    fc.assert(
      fc.property(matrix(0, EXACT_MAX + 2, true), (d) => {
        const order = optimizeOrder(d);
        expect(isPermutation(order, d.length)).toBe(true);
        if (d.length > 0) expect(order[0]).toBe(0);
      }),
      { ...CONFIG, numRuns: 60 },
    );
  });

  it("gives the same output for the same input, and does not change the input", () => {
    fc.assert(
      fc.property(matrix(0, EXACT_MAX, true), (d) => {
        const copy = d.map((r) => r.slice());
        const a = optimizeOrder(d);
        const b = optimizeOrder(copy);
        expect(b).toEqual(a);
        expect(d).toEqual(copy);
      }),
      { ...CONFIG, numRuns: 60 },
    );
  });

  it("is never worse than the order the owner already has (identity)", () => {
    fc.assert(
      fc.property(matrix(1, EXACT_MAX, true), (d) => {
        const identity = d.map((_, i) => i);
        expect(cost(d, optimizeOrder(d))).toBeLessThanOrEqual(cost(d, identity));
      }),
      { ...CONFIG, numRuns: 60 },
    );
  });

  it("is optimal (matches a brute-force search) for up to 6 stops", () => {
    fc.assert(
      fc.property(matrix(1, 6), (d) => {
        expect(cost(d, optimizeOrder(d))).toBe(bruteForce(d));
      }),
      CONFIG,
    );
  });

  it("is never worse than the existing order past EXACT_MAX (heuristic sizes)", () => {
    fc.assert(
      fc.property(matrix(EXACT_MAX + 1, EXACT_MAX + 3), (d) => {
        const identity = d.map((_, i) => i);
        expect(cost(d, optimizeOrder(d))).toBeLessThanOrEqual(cost(d, identity));
      }),
      { ...CONFIG, numRuns: 20 },
    );
  });

  it("relabelling stops 1..n-1 does not change the optimal cost (n up to 8)", () => {
    fc.assert(
      fc.property(matrix(3, 8).chain((d) => fc.tuple(fc.constant(d), fc.shuffledSubarray(Array.from({ length: d.length - 1 }, (_, i) => i + 1), { minLength: d.length - 1, maxLength: d.length - 1 }))), ([d, perm]) => {
        const map = [0, ...perm]; // new index k stands for old index map[k]
        const d2 = map.map((a) => map.map((b) => d[a]![b]!));
        expect(cost(d2, optimizeOrder(d2))).toBe(cost(d, optimizeOrder(d)));
      }),
      { ...CONFIG, numRuns: 50 },
    );
  });

  it("sanitiseDurations keeps finite numbers and replaces everything else with PENALTY, without touching its input", () => {
    fc.assert(
      fc.property(fc.array(fc.array(fc.oneof(fc.double({ noNaN: false }), fc.integer()), { maxLength: 6 }), { maxLength: 6 }), (d) => {
        const copy = d.map((r) => r.slice());
        const s = sanitiseDurations(d);
        expect(d).toEqual(copy);
        s.forEach((row, i) => row.forEach((v, j) => expect(v).toBe(Number.isFinite(d[i]![j]!) ? d[i]![j] : PENALTY)));
      }),
      CONFIG,
    );
  });
});
