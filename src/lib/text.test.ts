import { describe, expect, it } from "vitest";
import { cleanDisplayName, cleanLine, hasContent, clampText, stripNameChars, stripTextChars } from "./text";

describe("text hygiene", () => {
  it("strips control and bidi characters from names but keeps zero-width joiners and emoji", () => {
    expect(stripNameChars("a\u0000b\u007Fe\u0085f‮g⁦h⁩")).toBe("abefgh");
    expect(stripNameChars("👨‍👩 Café 日本")).toBe("👨‍👩 Café 日本");
  });
  it("turns tab and newline in names into one space and strips LRM, RLM, ALM and line/paragraph separators", () => {
    expect(stripNameChars("a\tb\nc\r\nd")).toBe("a b c d");
    expect(stripNameChars("a\u200Eb\u200Fc\u061Cd\u2028e\u2029f")).toBe("abcdef");
  });
  it("keeps tab, newline and return in free text", () => {
    expect(stripTextChars("a\tb\nc\r\nd\u0007e\u0000")).toBe("a\tb\nc\r\nde");
  });
  it("strips bidi overrides, isolates, marks and line/paragraph separators from free text but keeps newlines and tabs", () => {
    expect(stripTextChars("a\u202Eb\u202Cc\u2066d\u2069e\u2028f\u2029g\u200Eh\u200Fi\u061Cj")).toBe("abcdefghij");
    expect(stripTextChars("line1\n\tline2\r\nline3 👨‍👩 日本")).toBe("line1\n\tline2\r\nline3 👨‍👩 日本");
  });
  it("clamps without splitting a surrogate pair", () => {
    const s = "a".repeat(199) + "😀";
    expect(clampText(s, 200)).toBe("a".repeat(199));
    expect(clampText("abc", 200)).toBe("abc");
    expect(clampText("abcd", 2)).toBe("ab");
  });

  it("hasContent ignores bidi marks, variation selectors, tag characters and other invisible characters", () => {
    for (const blank of ["\u200E", "\u202E", "\uFE0F", "\u{E0020}", "\u00AD", "\u2800", "\u3164", "\u180E", " \u200B \uFE0F"]) expect(hasContent(blank)).toBe(false);
    expect(hasContent("A")).toBe(true);
    expect(hasContent("\u2764\uFE0F")).toBe(true); // an emoji with a variation selector is visible
    expect(hasContent("\u200E\u0627")).toBe(true);
  });
});

describe("cleanLine with invisible-only text", () => {
  it("returns null for a name with nothing visible, keeps a visible one", () => {
    for (const blank of ["\u200B", "\u200B\u200D", " \uFEFF ", "\u2060", "\u200E"]) expect(cleanLine(blank, 120)).toBeNull();
    expect(cleanLine("North lot", 120)).toBe("North lot");
    expect(cleanLine("\u200BNorth\u200B", 120)).toBe("\u200BNorth\u200B".replace(/\u200E/g, ""));
  });
});

describe("tag characters and noncharacters in names", () => {
  it("strips invisible tag characters and noncharacters, so a name made of them is blank", () => {
    expect(stripNameChars("Ann\u{E0041}\u{E0042}﷐￾")).toBe("Ann");
    expect(cleanLine("\u{E0041}\u{E0042}￿", 120)).toBeNull();
    expect(cleanLine("Café 🏕️", 120)).toBe("Café 🏕️");
  });

  it("free text loses tag characters and hidden characters but keeps emoji joiners and variation selectors", () => {
    expect(stripTextChars("a\u{E0041}b\u200Bc\uFEFFd\u00ADe\u2060f")).toBe("abcdef");
    expect(stripTextChars("👨\u200D👩 🏕\uFE0F\nline")).toBe("👨\u200D👩 🏕\uFE0F\nline");
  });

  it("a display name is composed after the hidden characters go, and an invisible one is refused", () => {
    const once = cleanDisplayName("Jose\u200B\u0301", 60);
    expect(once).toBe("Jos\u00E9");
    expect(cleanDisplayName(once!, 60)).toBe(once);
    expect(cleanDisplayName("\u{1BCA0}\u{1BCA0}", 60)).toBeNull();
    expect(cleanDisplayName("\u200D\uFE0F", 60)).toBeNull();
  });
});

describe("R3-K4: hidden-character stripping keeps real characters", () => {
  const tags = (w: string) => [...w].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("") + "\u{E007F}";
  const flags = ["gbeng", "gbsct", "gbwls"].map((w) => "\u{1F3F4}" + tags(w));
  it("keeps the England, Scotland and Wales flags in names and display names, but strips hiding tags", () => {
    for (const f of flags) {
      expect(stripNameChars(`Trip ${f}`)).toBe(`Trip ${f}`);
      expect(stripTextChars(`Note ${f}`)).toBe(`Note ${f}`);
      expect(cleanDisplayName(`Ann ${f}`, 80)).toBe(`Ann ${f}`);
      expect(cleanDisplayName(cleanDisplayName(`Ann ${f}`, 80)!, 80)).toBe(`Ann ${f}`);
    }
    expect(stripNameChars(`Hi ${tags("secret")}`)).toBe("Hi ");
    expect(stripTextChars(`Hi ${tags("secret")}`)).toBe("Hi ");
    expect(stripTextChars(`Hi \u{1F3F4}${tags("secret")}`)).toBe("Hi \u{1F3F4}");
  });
  it("keeps Mongolian selectors after a Mongolian letter and ideographic selectors after an ideograph", () => {
    for (const v of ["᠋", "᠌", "᠍", "᠏"]) {
      expect(stripTextChars(`ᠭ${v}`)).toBe(`ᠭ${v}`);
      expect(stripNameChars(`ᠭ${v}`)).toBe(`ᠭ${v}`);
    }
    for (const v of ["\u{E0100}", "\u{E01EF}"]) {
      expect(stripTextChars(`汉${v}`)).toBe(`汉${v}`);
      expect(cleanDisplayName(`汉${v}`, 20)).toBe(`汉${v}`);
    }
  });
  it("keeps Arabic and Syriac format signs for display but they are not content", () => {
    for (const c of ["؀", "؅", "۝", "܏", "࣢"]) {
      expect(stripTextChars(`١${c}`)).toBe(`١${c}`);
      expect(hasContent(c)).toBe(false);
      expect(cleanDisplayName(c, 20)).toBeNull();
    }
  });
});

describe("R5C-2: no invisible payload in variation selectors and joiners", () => {
  const vs = (n: number, base = 0xe0100) => Array.from({ length: n }, (_, i) => String.fromCodePoint(base + (i % 16))).join("");
  it("keeps at most one variation selector per base character", () => {
    expect(stripTextChars("a" + vs(50))).toBe("a");
    expect(stripNameChars("a" + vs(50))).toBe("a");
    expect(cleanDisplayName("Ann" + "\uFE01".repeat(20), 60)).toBe("Ann\uFE01");
    expect(stripTextChars("a" + "\uFE0E\uFE0F".repeat(10))).toBe("a\uFE0E");
    expect(stripTextChars("汉" + vs(30))).toBe("汉\u{E0100}");
    expect(stripTextChars("ᠭ\u180B\u180C\u180D")).toBe("ᠭ\u180B");
  });
  it("drops selectors that follow nothing, a space or a joiner, and ideographic or Mongolian ones after other characters", () => {
    expect(stripTextChars("\uFE0Fa")).toBe("a");
    expect(stripTextChars("a \uFE0F")).toBe("a ");
    expect(stripTextChars("a\u200D\uFE0F")).toBe("a\u200D");
    expect(stripTextChars("a\u{E0100}")).toBe("a");
    expect(stripTextChars("a\u180B")).toBe("a");
  });
  it("collapses runs of joiners but keeps emoji sequences intact", () => {
    expect(stripTextChars("a" + "\u200D\u200C".repeat(20) + "b")).toBe("a\u200D\u200C\u200Db"); // only the exact ZWJ ZWNJ ZWJ run survives (R7B-4)
    expect(stripTextChars("a" + "\u200C\u200D".repeat(20) + "b")).toBe("a\u200Cb");
    const family = "👨\u200D👩\u200D👧\u200D👦";
    expect(stripTextChars(family)).toBe(family);
    const couple = "👩\u200D❤\uFE0F\u200D💋\u200D👨";
    expect(stripTextChars(couple)).toBe(couple);
    expect(stripTextChars("🏕\uFE0F")).toBe("🏕\uFE0F");
    expect(stripTextChars("葛\u{E0100}")).toBe("葛\u{E0100}");
  });
  it("is idempotent and keeps hasContent semantics", () => {
    for (const s of ["a" + vs(20), "\u200D\u200D\uFE0F\uFE0Fa\u200D\u200D", "汉\uFE0F\u{E0100}\u{E0101}", "ᠭ\u180B\uFE00\u180C"]) {
      const o = stripTextChars(s);
      expect(stripTextChars(o)).toBe(o);
      const n = stripNameChars(s);
      expect(stripNameChars(n)).toBe(n);
    }
    expect(hasContent(stripTextChars("\u200D\uFE0F"))).toBe(false);
    expect(cleanDisplayName("\u200D\u200D\uFE0F", 60)).toBeNull();
  });
});

describe("R7B-4: joiner rules for real text", () => {
  const ZWJ = "‍";
  const ZWNJ = "‌";
  it("keeps the exact ZWJ ZWNJ ZWJ run between Arabic letters but cuts longer runs", () => {
    const lam_alef = `ل${ZWJ}${ZWNJ}${ZWJ}ا`;
    expect(stripTextChars(lam_alef)).toBe(lam_alef);
    expect(stripNameChars(lam_alef)).toBe(lam_alef);
    expect(stripTextChars(`a${(ZWJ + ZWNJ).repeat(20)}b`)).toBe(`a${ZWJ}${ZWNJ}${ZWJ}b`);
    expect(stripTextChars(`a${ZWJ}${ZWJ}b`)).toBe(`a${ZWJ}b`);
  });
  it("keeps one joiner after whitespace or at the start only when an Arabic, Syriac or N'Ko letter follows", () => {
    expect(stripTextChars(`مرحبا ${ZWJ}ه`)).toBe(`مرحبا ${ZWJ}ه`);
    expect(stripTextChars(`${ZWJ}ه`)).toBe(`${ZWJ}ه`);
    expect(stripTextChars(`a\n${ZWJ}ܐ`)).toBe(`a\n${ZWJ}ܐ`);
    expect(stripTextChars(`a ${ZWJ}ߊ`)).toBe(`a ${ZWJ}ߊ`);
    expect(stripTextChars(`a ${ZWJ}b`)).toBe("a b");
    expect(stripTextChars(`a ${ZWJ}`)).toBe("a ");
    expect(stripTextChars(`a ${ZWJ}${ZWJ}ه`)).toBe(`a ${ZWJ}ه`);
    expect(stripTextChars(`a ${ZWNJ}1`)).toBe("a 1");
  });
  it("keeps Indic virama joiners and Persian ZWNJ between letters", () => {
    const hindi = `क्${ZWJ}ष`;
    const hindi2 = `क्${ZWNJ}ष`;
    const persian = `می${ZWNJ}خواهم`;
    for (const s of [hindi, hindi2, persian]) {
      expect(stripTextChars(s)).toBe(s);
      expect(stripNameChars(s)).toBe(s);
    }
  });
  it("is linear and idempotent on a 10k-character run", () => {
    const inputs = [`a${(ZWJ + ZWNJ).repeat(5000)}b`, `a ${ZWJ.repeat(10000)}ه`, "a️".repeat(5000), `${ZWJ}${ZWNJ} `.repeat(3300)];
    for (const s of inputs) {
      const t0 = performance.now();
      const o = stripTextChars(s);
      expect(performance.now() - t0).toBeLessThan(500);
      expect(stripTextChars(o)).toBe(o);
      expect(o.length).toBeLessThanOrEqual(s.length);
    }
  });
});

describe("R8-2: cleanLine after a cut is a fixed point", () => {
  it("a cut between a leading joiner and its letter drops the dangling joiner", async () => {
    const { cleanLine } = await import("./text");
    const out = cleanLine("ab \u200D\u0647", 4);
    expect(out).toBe("ab");
    expect(cleanLine(out, 4)).toBe(out);
  });
  it("is idempotent for every cut point", async () => {
    const { cleanLine } = await import("./text");
    const pool = ["a", " ", "\u200D", "\u200C", "\u0647", "\u0639", "b", "\uFE0F"];
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let n = 0; n < 400; n++) {
      const s = Array.from({ length: 1 + (rnd() % 12) }, () => pool[rnd() % pool.length]).join("");
      for (let max = 1; max <= s.length + 1; max++) {
        const out = cleanLine(s, max);
        if (out !== null) expect(cleanLine(out, max), JSON.stringify([s, max])).toBe(out);
      }
    }
  });
});
