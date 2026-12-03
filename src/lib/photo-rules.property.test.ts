import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ACCOUNT_PHOTO_LIMIT_BYTES, LEGACY_MAX_PHOTO_BYTES, MAX_PHOTO_BYTES, PHOTO_TYPES, checkPhotoFile, isUnknownPhotoType } from "./photo-rules";

const CONFIG = { numRuns: 100, seed: 20261202 };

describe("photo-rules properties", () => {
  it("accepts exactly the allowed types with a size from 1 byte to the cap", () => {
    fc.assert(
      fc.property(fc.oneof(fc.constantFrom(...PHOTO_TYPES), fc.string()), fc.oneof(fc.integer({ min: 0, max: MAX_PHOTO_BYTES + 10 }), fc.constantFrom(0, 1, MAX_PHOTO_BYTES, MAX_PHOTO_BYTES + 1)), (type, size) => {
        const allowed = (PHOTO_TYPES as readonly string[]).includes(type) && size > 0 && size <= MAX_PHOTO_BYTES;
        expect(checkPhotoFile({ type, size }) === null).toBe(allowed);
      }),
      CONFIG,
    );
  });

  it("never throws, whatever the size (negative, fractional, huge, NaN)", () => {
    fc.assert(fc.property(fc.string(), fc.oneof(fc.double(), fc.integer()), (type, size) => {
      const r = checkPhotoFile({ type, size });
      expect(r === null || typeof r === "string").toBe(true);
    }), CONFIG);
  });

  it("an unknown type is never one of the allowed types", () => {
    fc.assert(fc.property(fc.string(), (t) => { expect(isUnknownPhotoType(t) && (PHOTO_TYPES as readonly string[]).includes(t)).toBe(false); }), CONFIG);
  });

  it("the size constants keep their order: upload cap <= legacy cap < account limit", () => {
    expect(MAX_PHOTO_BYTES).toBeLessThanOrEqual(LEGACY_MAX_PHOTO_BYTES);
    expect(LEGACY_MAX_PHOTO_BYTES).toBeLessThan(ACCOUNT_PHOTO_LIMIT_BYTES);
  });
});
