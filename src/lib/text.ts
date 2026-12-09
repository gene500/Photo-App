// Invisible characters that only hide or reorder text: every default-ignorable code point and every format character (soft hyphen,
// zero-width space, word joiner, invisible operators, BOM, tag characters, interlinear and shorthand controls...). Kept: ZWJ and ZWNJ
// (emoji sequences and some scripts need them), variation selectors (emoji presentation, Mongolian U+180B-180D/180F, ideographic
// U+E0100-E01EF) and the visible Arabic/Syriac/Kaithi... number and end-of-ayah signs (they draw something); the England, Scotland and
// Wales flags (a black flag plus tag letters) are kept whole. A text made only of kept-but-invisible characters still counts as blank (hasContent).
const FLAG_TAGS = "\u{1F3F4}(?:\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F})";
const KEEP = "\u200C\u200D\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}";
const HIDDEN = new RegExp(`${FLAG_TAGS}|(?![${KEEP}])[\\p{Default_Ignorable_Code_Point}\\p{Cf}]`, "gu");
const JOINERS = /[\u200C\u200D]/;
// The one run of several joiners Unicode documents: ZWJ ZWNJ ZWJ between Arabic letters keeps them joined without a ligature.
const CURSIVE_RUN = "\u200D\u200C\u200D";
// A letter whose final or medial form a leading joiner can show (after whitespace or at a line start).
const JOINING_LETTER = /^(?=\p{L})[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}]/u;
const SELECTOR_CHARS = /[\u200C\u200D\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}]/u;
const IDEOGRAPH = /\p{Ideographic}/u;
const MONGOLIAN = /\p{Script=Mongolian}/u;
// A character that draws nothing cannot carry a selector or joiner: default-ignorable and format characters (apart from the visible KEEP
// signs), the Braille blank, the musical null notehead and whitespace. Variation selectors and joiners are default-ignorable too (R6C-3).
const DRAWS_NOTHING = new RegExp(`(?![\\u0600-\\u0605\\u06DD\\u070F\\u0890\\u0891\\u08E2\\u{110BD}\\u{110CD}])[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\u2800\\u{1D159}\\s]`, "u");
const draws = (ch: string) => ch !== "" && !DRAWS_NOTHING.test(ch);
/**
 * The kept invisible characters could carry a hidden payload (one byte per variation selector), so each may only appear where it can
 * change something: at most one variation selector per base character, and a base must draw something (never at the start, after a space, a joiner, another selector or any other invisible character such as U+2800); a joiner only after a character that draws or a selector (or, one, after whitespace or at the start when an Arabic, Syriac or N'Ko letter follows);
 * U+E0100-E01EF only after an ideograph; Mongolian U+180B-180D/180F only after a Mongolian letter; and no run of ZWJ/ZWNJ except the exact ZWJ ZWNJ ZWJ (a joiner
 * right after another joiner goes, but several joiners between different emoji are untouched). Linear, and a fixed point.
 */
function limitInvisibles(s: string): string {
  if (!SELECTOR_CHARS.test(s)) return s;
  const chars = [...s];
  let out = "";
  let prev = ""; // the last character kept
  let run = ""; // the joiners kept right now at the end of `out`
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;
    let keep = true;
    if (JOINERS.test(ch)) {
      if (run !== "") keep = run === CURSIVE_RUN.slice(0, run.length) && run + ch === CURSIVE_RUN.slice(0, run.length + 1); // only the exact ZWJ ZWNJ ZWJ run
      else if (isSelector(prev) || draws(prev)) keep = true;
      else keep = (prev === "" || /\s/u.test(prev)) && JOINING_LETTER.test(chars[i + 1] ?? ""); // a final or medial form after a space
    } else if (cp >= 0xfe00 && cp <= 0xfe0f) keep = draws(prev);
    else if (cp >= 0xe0100 && cp <= 0xe01ef) keep = !isSelector(prev) && IDEOGRAPH.test(prev);
    else if (cp >= 0x180b && cp <= 0x180f && cp !== 0x180e) keep = !isSelector(prev) && MONGOLIAN.test(prev);
    if (keep) {
      const prevBefore = prev;
      out += ch;
      prev = ch;
      // A joiner kept after a character that draws starts a run; a leading one ("!") cannot be extended.
      run = JOINERS.test(ch) ? (run !== "" || draws(prevBefore) || isSelector(prevBefore) ? run + ch : "!") : "";
    }
  }
  return out;
}
const isSelector = (ch: string) => {
  const cp = ch.codePointAt(0)!;
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || (cp >= 0x180b && cp <= 0x180f && cp !== 0x180e);
};
const FLAG_START = "\u{1F3F4}";
const keepFlag = (m: string) => (m.startsWith(FLAG_START) ? m : "");
// Names: tab, newline and the like become one space; no other control characters (C0, DEL, C1), no bidi marks,
// overrides or isolates (LRM, RLM, ALM, LRE..RLO, LRI..PDI), and no line/paragraph separators.
const NAME_SPACES = /[\t\n\v\f\r]+/g;
const NAME_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
// Free text may keep \t \n \r but no other control character, and none of the bidi / separator set names refuse
// (otherwise a note can reorder how it is displayed, "Trojan Source").
const TEXT_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

// Tag characters (invisible) and noncharacters.
const NAME_NONCHARS = new RegExp(`${FLAG_TAGS}|[\\u{E0000}-\\u{E007F}\\uFDD0-\\uFDEF\\uFFFE\\uFFFF]`, "gu");
/** Removes the characters a one-line name may not hold (stored data and upstream names are cleaned, not rejected). */
export const stripNameChars = (s: string) => limitInvisibles(s.replace(NAME_SPACES, " ").replace(NAME_FORBIDDEN, "").replace(NAME_NONCHARS, keepFlag));
export const stripTextChars = (s: string) => limitInvisibles(s.replace(TEXT_FORBIDDEN, "").replace(HIDDEN, keepFlag));

/** Cuts to at most `max` UTF-16 units without leaving half of a surrogate pair at the end. */
export function clampText(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.charCodeAt(max - 1);
  // Cleaned again after the cut: a joiner kept only because a letter followed it must not be left dangling (a second clean would drop it).
  return limitInvisibles(s.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max));
}

/** A one-line name made storable: forbidden characters removed, trimmed, cut to `max` without splitting a surrogate pair; null when nothing is left or nothing visible is (a name of only zero-width characters). */
export function cleanLine(s: string | null | undefined, max: number): string | null {
  const t = clampText(stripNameChars(s ?? "").trim(), max).trim();
  return t && hasContent(t) ? t : null;
}

/** Characters that draw nothing: every default-ignorable code point (soft hyphen, fillers, variation selectors, tag characters...), every format
 *  character (zero-width and bidi marks...), and the Braille blank. A name made only of these looks blank. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\u{1D159}]/gu; // U+1D159 (musical null notehead) draws nothing but is not a format character

/** True when the text holds something visible: zero-width characters and whitespace do not count (same rule as names). */
export const hasContent = (s: string) => s.replace(INVISIBLE, "").trim().length > 0;

/**
 * A person's display name made storable: the one-line name cleaning, plus hidden characters removed; null when nothing visible is left.
 * Normalised (NFC) last, after the removals, so a base letter and a combining mark that were kept apart by a removed character compose
 * and a saved name is unchanged when saved again.
 */
export function cleanDisplayName(s: string, max: number): string | null {
  const t = cleanLine(s.replace(HIDDEN, keepFlag), max);
  return t === null ? null : cleanLine(t.normalize("NFC"), max);
}
