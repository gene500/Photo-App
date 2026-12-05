import { describe, expect, it } from "vitest";
import { formatZodError, newStopSchema, popularityRequestSchema, shotChecklistSchema, stopPatchSchema, tripCreateSchema, tripInputSchema, tripPatchSchema } from "./validation";

describe("names made only of invisible characters", () => {
  const invisible = ["᠎", "­", "⠀", "ㅤ", "ᅟ", "ﾠ", "឴", "⁡", "⁢", "͏", "️", "\u{E0020}", "\u{1D159}", "‏", "‎"];
  it.each(invisible)("refuses %j as a trip name, stop name and shot text", (ch) => {
    const v = ` ${ch}${ch} `;
    expect(tripInputSchema.safeParse({ name: v, plannedDate: "2026-06-01" }).success).toBe(false);
    expect(newStopSchema.safeParse({ name: v, lat: 1, lng: 2, source: "manual" }).success).toBe(false);
    expect(shotChecklistSchema.safeParse([{ text: v, done: false }]).success).toBe(false);
  });
  it("still accepts joiners and variation selectors inside real text", () => {
    expect(tripInputSchema.safeParse({ name: "Family \u{1F468}‍\u{1F469}️ trip", plannedDate: "2026-06-01" }).success).toBe(true);
  });
});

describe("lone surrogates", () => {
  it("are replaced so the stored text can always be URL-encoded", () => {
    const stop = newStopSchema.parse({ name: "Bad\ud83d", lat: 1, lng: 2, source: "manual", notes: "n\udc00" });
    expect(stop.name).toBe("Bad�");
    expect(stop.notes).toBe("n�");
    expect(() => encodeURIComponent(stop.name)).not.toThrow();
    expect(shotChecklistSchema.parse([{ text: "\ud800x", done: true }])[0].text).toBe("�x");
  });
});

describe("departAt at the date edges", () => {
  const base = { name: "T", plannedDate: "2200-12-31" };
  it("checks the year as written, not the UTC instant", () => {
    expect(tripCreateSchema.safeParse({ ...base, departAt: "2200-12-31T23:59:59-12:00" }).success).toBe(true);
    expect(tripCreateSchema.safeParse({ ...base, plannedDate: "1970-01-01", departAt: "1970-01-01T00:00:00+14:00" }).success).toBe(true);
    // The same instants as the app gets them back (UTC) are accepted; more than a day outside the range is not.
    expect(tripCreateSchema.safeParse({ ...base, departAt: "2201-01-01T11:59:59.000Z" }).success).toBe(true);
    expect(tripCreateSchema.safeParse({ ...base, plannedDate: "1970-01-01", departAt: "1969-12-31T12:00:00.000Z" }).success).toBe(true);
    expect(tripCreateSchema.safeParse({ ...base, departAt: "2201-01-02T00:00:00Z" }).success).toBe(false);
    expect(tripCreateSchema.safeParse({ ...base, departAt: "1969-12-30T23:59:59Z" }).success).toBe(false);
  });
});

describe("limits with clear wording", () => {
  it("the 21st shot says how many are allowed", () => {
    const r = shotChecklistSchema.safeParse(Array.from({ length: 21 }, () => ({ text: "a", done: false })));
    expect(r.success).toBe(false);
    if (!r.success) expect(formatZodError(r.error)).toBe("A stop can have at most 20 shots");
  });
  it("popularity place names are limited to 200 UTF-16 units", () => {
    const place = (name: string) => ({ places: [{ lat: 1, lng: 2, name }] });
    expect(popularityRequestSchema.safeParse(place("a".repeat(200))).success).toBe(true);
    expect(popularityRequestSchema.safeParse(place("a".repeat(201))).success).toBe(false);
    expect(popularityRequestSchema.safeParse(place("\u{1F600}".repeat(101))).success).toBe(false);
    expect(popularityRequestSchema.safeParse(place("\u{1F600}".repeat(100))).success).toBe(true);
  });
});

describe("names and free text are stored in NFC (A100 D7)", () => {
  const nfd = "Cafe\u0301 A\u030Angstro\u0308m";
  const nfc = "Caf\u00e9 \u00c5ngstr\u00f6m";

  it("normalises every name and free-text field on create", () => {
    expect(tripCreateSchema.parse({ name: nfd, plannedDate: "2026-06-01" }).name).toBe(nfc);
    const stop = newStopSchema.parse({ name: nfd, lat: 1, lng: 2, source: "manual", notes: nfd, shotNotes: nfd, shotChecklist: [{ text: nfd, done: false }] });
    expect([stop.name, stop.notes, stop.shotNotes, stop.shotChecklist![0]!.text]).toEqual([nfc, nfc, nfc, nfc]);
  });
  it("normalises on update, including the checklist the editor started from", () => {
    expect(tripPatchSchema.parse({ name: nfd }).name).toBe(nfc);
    const patch = stopPatchSchema.parse({ name: nfd, notes: nfd, shotNotes: nfd, shotChecklist: [{ text: nfd, done: true }], shotChecklistBase: [{ text: nfd, done: false }] });
    expect([patch.name, patch.notes, patch.shotNotes, patch.shotChecklist![0]!.text, patch.shotChecklistBase![0]!.text]).toEqual([nfc, nfc, nfc, nfc, nfc]);
  });
  it("composes characters that only meet once a stripped character is gone", () => {
    expect(tripInputSchema.parse({ name: "Cafe\u200E\u0301", plannedDate: "2026-06-01" }).name).toBe("Caf\u00e9");
    expect(newStopSchema.parse({ name: "x", lat: 1, lng: 2, source: "manual", notes: "e\u0000\u0301" }).notes).toBe("\u00e9");
  });
  it("measures the length limit on what is stored", () => {
    // 120 decomposed letters are 240 units as sent and 120 once composed.
    expect(tripInputSchema.parse({ name: "e\u0301".repeat(120), plannedDate: "2026-06-01" }).name).toBe("\u00e9".repeat(120));
    expect(tripInputSchema.safeParse({ name: "e\u0301".repeat(121), plannedDate: "2026-06-01" }).success).toBe(false);
    // U+0958 is excluded from composition: NFC writes it as two units, so 61 of them are 122.
    const grows = tripInputSchema.safeParse({ name: "\u0958".repeat(61), plannedDate: "2026-06-01" });
    expect(grows.success).toBe(false);
    expect(formatZodError(grows.error!)).toBe("Name must be at most 120 characters");
  });
  it("leaves compatibility characters alone (NFC, not NFKC)", () => {
    expect(tripInputSchema.parse({ name: "\ufb01ve \u00b2", plannedDate: "2026-06-01" }).name).toBe("\ufb01ve \u00b2");
  });
});
