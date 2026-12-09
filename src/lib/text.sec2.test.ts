import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clampText, cleanDisplayName, cleanLine, hasContent, stripNameChars, stripTextChars } from "./text";
import { accountPatchSchema, MAX_DISPLAY_NAME, tripInputSchema } from "./validation";

/**
 * SEC2 round 2 (T27-2): property-based fuzzing of the name and text cleaners with hostile Unicode: bidi controls and
 * isolates, tag characters, lone surrogates, NUL and other controls, combining marks, very long input.
 */
const CONFIG = { numRuns: 600, seed: 20261207 };

// Pools of awkward characters, mixed with ordinary text.
const BIDI = ["\u061c", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"];
const CONTROLS = ["\u0000", "\u0001", "\u0007", "\u0008", "\t", "\n", "\u000b", "\u000c", "\r", "\u001b", "\u001f", "\u007f", "\u0080", "\u0085", "\u009f"];
const SEPARATORS = ["\u2028", "\u2029"];
const TAGS = ["\u{e0001}", "\u{e0020}", "\u{e0041}", "\u{e007f}"];
const NONCHARS = ["\ufdd0", "\ufdef", "\ufffe", "\uffff"];
const HIDDEN = ["\u00ad", "\u180e", "\u200b", "\u2060", "\u2061", "\u2064", "\u206a", "\u206f", "\ufeff"];
const COMBINING = ["\u0301", "\u0300", "\u0308", "\u20dd", "\u034f", "\u0e31", "\u{1d165}"];
const SURROGATES = ["\ud800", "\udbff", "\udc00", "\udfff"];
const ORDINARY = ["a", "Z", "\u00e9", "e", "\u00df", "\u0130", "\u01c5", "\u65e5\u672c", "\ud83d\ude42", "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67", "\u200d", "\u200c", " ", "  ", "\u00a0", "\u3000", "\u0416", "\u0639", "\u05d0", "x"];

const nasty = fc.array(fc.constantFrom(...BIDI, ...CONTROLS, ...SEPARATORS, ...TAGS, ...NONCHARS, ...HIDDEN, ...COMBINING, ...SURROGATES, ...ORDINARY), { maxLength: 40 }).map((a) => a.join(""));
const anyUnits = fc.string({ unit: fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n)), maxLength: 80 });
const anyCodePoints = fc.string({ unit: "binary", maxLength: 80 });
const input = fc.oneof(nasty, anyUnits, anyCodePoints);

const FORBIDDEN_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}\ufdd0-\ufdef\ufffe\uffff]/u;
const FORBIDDEN_IN_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const HIDDEN_RE = /[\u00ad\u180e\u200b\u2060-\u2064\u206a-\u206f\ufeff]/;

describe("SEC2 name cleaning properties", () => {
  it("stripNameChars leaves no control, bidi, separator, tag or noncharacter, and is idempotent", () => {
    fc.assert(fc.property(input, (s) => {
      const out = stripNameChars(s);
      expect(out).not.toMatch(FORBIDDEN_IN_NAME);
      expect(stripNameChars(out)).toBe(out);
    }), CONFIG);
  });

  it("stripTextChars leaves only tab, newline and carriage return among the controls, and is idempotent", () => {
    fc.assert(fc.property(input, (s) => {
      const out = stripTextChars(s);
      expect(out).not.toMatch(FORBIDDEN_IN_TEXT);
      expect(stripTextChars(out)).toBe(out);
    }), CONFIG);
  });

  it("clampText never exceeds max units and never ends in half of a surrogate pair it cut", () => {
    fc.assert(fc.property(anyCodePoints, fc.integer({ min: 1, max: 90 }), (s, max) => {
      const out = clampText(s, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(s.startsWith(out)).toBe(true);
      if (out.length < s.length) expect(out).not.toMatch(/[\ud800-\udbff]$/);
    }), CONFIG);
  });

  it("cleanLine: null or a trimmed, visible, clean line within max units; idempotent", () => {
    fc.assert(fc.property(input, fc.integer({ min: 1, max: 90 }), (s, max) => {
      const out = cleanLine(s, max);
      if (out === null) return;
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).toBe(out.trim());
      expect(out).not.toMatch(FORBIDDEN_IN_NAME);
      expect(hasContent(out)).toBe(true);
      expect(cleanLine(out, max)).toBe(out);
    }), CONFIG);
  });

  it("cleanDisplayName: null or a clean visible name with no hidden characters", () => {
    fc.assert(fc.property(input, (s) => {
      const out = cleanDisplayName(s, MAX_DISPLAY_NAME);
      if (out === null) return;
      expect(out.length).toBeLessThanOrEqual(MAX_DISPLAY_NAME);
      expect(out).not.toMatch(FORBIDDEN_IN_NAME);
      expect(out).not.toMatch(HIDDEN_RE);
      expect(hasContent(out)).toBe(true);
    }), CONFIG);
  });

  it("the account name schema stores no lone surrogate, nothing forbidden, at most 60 units", () => {
    fc.assert(fc.property(input, (s) => {
      const r = accountPatchSchema.safeParse({ name: s });
      if (!r.success || r.data.name === null) return;
      expect(r.data.name).not.toMatch(LONE_SURROGATE);
      expect(r.data.name).not.toMatch(FORBIDDEN_IN_NAME);
      expect(r.data.name.length).toBeLessThanOrEqual(MAX_DISPLAY_NAME);
    }), CONFIG);
  });

  it("the trip name schema stores no lone surrogate or forbidden character, and a stored name parses back to itself", () => {
    fc.assert(fc.property(input, (s) => {
      const r = tripInputSchema.safeParse({ name: s, plannedDate: "2026-07-01" });
      if (!r.success) return;
      const name = r.data.name;
      expect(name).not.toMatch(LONE_SURROGATE);
      expect(name).not.toMatch(FORBIDDEN_IN_NAME);
      const again = tripInputSchema.safeParse({ name, plannedDate: "2026-07-01" });
      expect(again.success && again.data.name).toBe(name);
    }), CONFIG);
  });

  // Findings probes (R2-1, R2-2), see the T27-2 report: fixed, so they are plain `it` now (they guard against a regression).
  it("R2-1 probe: a saved display name is a fixed point (saving it again does not change it)", () => {
    fc.assert(fc.property(input, (s) => {
      const r = accountPatchSchema.safeParse({ name: s });
      if (!r.success || r.data.name === null) return;
      const again = accountPatchSchema.safeParse({ name: r.data.name });
      expect(again.success && again.data.name).toBe(r.data.name);
      expect(r.data.name.normalize("NFC")).toBe(r.data.name);
    }), CONFIG);
    // A base letter, then a character the cleaner removes AFTER normalising, then a combining mark: the result is not NFC.
    const targeted = fc.tuple(fc.constantFrom("e", "a", "o", "n"), fc.constantFrom(...HIDDEN, ...BIDI, "\u0000", "\u0007"), fc.constantFrom("\u0301", "\u0300", "\u0303", "\u0308"))
      .map(([b, x, m]) => `Jos${b}${x}${m}`);
    fc.assert(fc.property(targeted, (s) => {
      const once = accountPatchSchema.parse({ name: s }).name!;
      expect(once.normalize("NFC")).toBe(once);
      expect(accountPatchSchema.parse({ name: once }).name).toBe(once);
    }), CONFIG);
  });

  it("R2-2 probe: a display name made only of default-ignorable (invisible) code points is refused", () => {
    // Every default-ignorable code point outside the variation-selector supplement and the tag block, tested alone.
    const ignorable: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (/^\p{Default_Ignorable_Code_Point}$/u.test(ch) || /^\p{Cf}$/u.test(ch)) ignorable.push(ch);
    }
    const accepted = ignorable.filter((ch) => cleanDisplayName(`${ch}${ch}`, MAX_DISPLAY_NAME) !== null);
    // Report the accepted code points, then fail if any.
    const ranges: string[] = [];
    for (const ch of accepted) {
      const cp = ch.codePointAt(0)!;
      const last = ranges.at(-1)?.split("-");
      if (last && parseInt(last.at(-1)!, 16) === cp - 1) ranges[ranges.length - 1] = `${last[0]}-${cp.toString(16)}`;
      else ranges.push(cp.toString(16));
    }
    expect(ranges).toEqual([]);
  });
});

describe("R6C-3: an invisible character is not a base for a selector or joiner", () => {
  const VS = "\uFE0F";
  const bases = ["\u2800", "\u{1D159}", " "];
  it.each(bases)("notes: a%j followed by selectors keeps none", (b) => {
    const out = stripTextChars("a" + (b + VS).repeat(10));
    expect(out.includes(VS)).toBe(false);
    expect(stripTextChars(out)).toBe(out);
  });
  it("notes: joiners after U+2800 do not survive", () => {
    expect(stripTextChars("a" + "\u2800\u200D".repeat(10)).includes("\u200D")).toBe(false);
  });
  it("display names: the same rule", () => {
    expect((cleanDisplayName("ab" + ("\u2800" + VS).repeat(10), 60) ?? "").includes(VS)).toBe(false);
    expect((cleanDisplayName("ab" + ("\u{1D159}" + VS).repeat(10), 60) ?? "").includes(VS)).toBe(false);
  });
  it("names keep their zero-width characters (owner decision) but a selector after U+2800 goes", () => {
    expect(stripNameChars("a" + "\u2800\uFE0F".repeat(10)).includes(VS)).toBe(false);
    expect(stripNameChars("a\u200B")).toBe("a\u200B");
    expect(stripNameChars("a" + "\u200B\uFE0F".repeat(10)).includes(VS)).toBe(false);
  });
  it("still keeps emoji sequences, flags and a selector after a drawing character", () => {
    expect(stripTextChars("🏕\uFE0F")).toBe("🏕\uFE0F");
    expect(stripTextChars("👨\u200D👩\u200D👧")).toBe("👨\u200D👩\u200D👧");
    expect(stripTextChars("🇺🇸")).toBe("🇺🇸");
    expect(stripTextChars("\u2764\uFE0F\u200D🔥")).toBe("\u2764\uFE0F\u200D🔥");
  });
});
