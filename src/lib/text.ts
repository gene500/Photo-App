// Names: tab, newline and the like become one space; no other control characters (C0, DEL, C1), no bidi marks,
// overrides or isolates (LRM, RLM, ALM, LRE..RLO, LRI..PDI), and no line/paragraph separators.
const NAME_SPACES = /[\t\n\v\f\r]+/g;
const NAME_FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
// Free text may keep \t \n \r but no other control character, and none of the bidi / separator set names refuse
// (otherwise a note can reorder how it is displayed, "Trojan Source").
const TEXT_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

// Tag characters (invisible) and noncharacters.
const NAME_NONCHARS = /[\u{E0000}-\u{E007F}\uFDD0-\uFDEF\uFFFE\uFFFF]/gu;
/** Removes the characters a one-line name may not hold (stored data and upstream names are cleaned, not rejected). */
export const stripNameChars = (s: string) => s.replace(NAME_SPACES, " ").replace(NAME_FORBIDDEN, "").replace(NAME_NONCHARS, "");
export const stripTextChars = (s: string) => s.replace(TEXT_FORBIDDEN, "");

/** Cuts to at most `max` UTF-16 units without leaving half of a surrogate pair at the end. */
export function clampText(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.charCodeAt(max - 1);
  return s.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max);
}

/** A one-line name made storable: forbidden characters removed, trimmed, cut to `max` without splitting a surrogate pair; null when nothing is left or nothing visible is (a name of only zero-width characters). */
export function cleanLine(s: string | null | undefined, max: number): string | null {
  const t = clampText(stripNameChars(s ?? "").trim(), max).trim();
  return t && hasContent(t) ? t : null;
}

/** Characters that draw nothing: bidi marks and isolates, soft hyphen, Mongolian vowel separator, invisible operators, combining grapheme joiner,
 *  Hangul and Khmer fillers, Braille blank, variation selectors, and tag characters. A name made only of these looks blank. */
const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{1D159}\u{1D173}-\u{1D17A}\u{E0000}-\u{E01EF}]/gu;

/** True when the text holds something visible: zero-width characters and whitespace do not count (same rule as names). */
export const hasContent = (s: string) => s.replace(INVISIBLE, "").trim().length > 0;

/** Invisible characters that only hide or reorder text (soft hyphen, zero-width space, word joiner and invisible operators, BOM). ZWJ and ZWNJ stay: emoji and some scripts need them. */
const HIDDEN = /[\u00AD\u180E\u200B\u2060-\u2064\u206A-\u206F\uFEFF]/g;

/** A person's display name made storable: the one-line name cleaning, plus hidden characters removed; null when nothing visible is left. */
export function cleanDisplayName(s: string, max: number): string | null {
  return cleanLine(s.normalize("NFC").replace(HIDDEN, ""), max);
}
