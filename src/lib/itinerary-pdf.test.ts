// @vitest-environment node
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ItineraryInput, ItineraryStop } from "./itinerary";
import { itineraryText, pdfSafe, renderItineraryPdf, type PdfMap } from "./itinerary-pdf";

// A valid 64x64 RGB PNG of pseudo-random noise (does not compress away), built without a canvas.
function noisePng(): string {
  const size = 64;
  const raw = Buffer.alloc(size * (size * 3 + 1));
  let seed = 12345;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = i % (size * 3 + 1) === 0 ? 0 : seed >> 16;
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function stop(i: number, over: Partial<ItineraryStop> = {}): ItineraryStop {
  return { index: i, name: `Stopname${i}`, arrival: "9:00 AM", bestLight: "Best at sunrise", weather: "Clear skies", notes: "Bring a tripod", ...over };
}

function input(n: number, over: Partial<ItineraryStop> = {}): ItineraryInput {
  return {
    tripName: "Coastal Tripname",
    dateLine: "Planned for 2026-10-16",
    startLine: "Starts 7:00 AM",
    routeLine: "12 mi · 1 h 5 min",
    note: null,
    stops: Array.from({ length: n }, (_, i) => stop(i + 1, over)),
  };
}

const geometry: [number, number][] = [[-122.4, 37.7], [-122.3, 37.8], [-122.2, 37.75]];
const latLng = [{ lat: 37.7, lng: -122.4 }, { lat: 37.75, lng: -122.2 }];
const fallback: PdfMap = { kind: "fallback" };

async function render(i: ItineraryInput, map: PdfMap = fallback) {
  const blob = await renderItineraryPdf(i, map, geometry, latLng);
  return Buffer.from(await blob.arrayBuffer()).toString("latin1");
}

type Placed = { x: number; y: number; text: string; page: number };
/** Every drawn text with its page and PDF position (origin bottom-left), read back from the page streams. */
function placed(pdf: string): Placed[] {
  const out: Placed[] = [];
  let page = 0;
  for (const chunk of pdf.split("\nstream\n").slice(1)) {
    const body = chunk.split("\nendstream")[0];
    if (!body.includes("Tj")) continue;
    page++;
    for (const m of body.matchAll(/([\d.]+) ([\d.]+) Td\n\((.*)\) Tj/g)) out.push({ x: Number(m[1]), y: Number(m[2]), text: m[3], page });
  }
  return out;
}

const pageCount = (s: string) => (s.match(/\/Type \/Page(?!s)/g) ?? []).length;

describe("renderItineraryPdf", () => {
  it("produces a PDF containing the trip and stop names", async () => {
    const s = await render(input(2));
    expect(s.startsWith("%PDF")).toBe(true);
    expect(s).toContain("Coastal Tripname");
    expect(s).toContain("Stopname1");
    expect(s).toContain("Stopname2");
  });

  it("prints the parking line, passed through the font sanitising", async () => {
    const s = await render(input(1, { parkLine: "Park at North lot, walk 1.2 mi to Stopname1" }));
    expect(s).toContain("Park at North lot, walk 1.2 mi to Stopname1");
    const odd = await render(input(1, { parkLine: "Park at Lot \u4eac, walk 1.2 mi" }));
    expect(odd).toContain("Park at Lot ?, walk 1.2 mi");
    expect(itineraryText(input(1, { parkLine: "Park at North lot" }))).toContain("Park at North lot");
  });

  it("works with the fallback map and two stops", async () => {
    const blob = await renderItineraryPdf(input(2), fallback, geometry, latLng);
    expect(blob.size).toBeGreaterThan(500);
  });

  it("embeds an image map, making the file larger than the fallback", async () => {
    const a = await renderItineraryPdf(input(2), fallback, geometry, latLng);
    const b = await renderItineraryPdf(input(2), { kind: "image", dataUrl: noisePng() }, geometry, latLng);
    expect(b.size).toBeGreaterThan(a.size);
  });

  it("paginates with Page n of N footers", async () => {
    const few = pageCount(await render(input(2)));
    const s = await render(input(40));
    const many = pageCount(s);
    expect(many).toBeGreaterThan(few);
    expect(s).toContain(`Page 1 of ${many}`);
    expect(s).toContain(`Page ${many} of ${many}`);
  });

  it("wraps very long names and notes without throwing", async () => {
    const notes = "abcd ".repeat(400).trim();
    const s = await render(input(1, { name: "N".repeat(400), notes }));
    expect((s.match(/abcd/g) ?? []).length).toBe(400);
  });

  it("prints no null/undefined for empty fields", async () => {
    const s = await render(input(2, { bestLight: null, weather: null, notes: null }));
    expect(s).not.toMatch(/\((?:[^()]*\b)?(?:null|undefined)\b/);
    expect(s).not.toContain("undefined");
  });
});

describe("app theme colours", () => {
  // jsPDF writes colours as "r g b rg" (fill, text) and "r g b RG" (stroke) with components 0..1, rounded to 2 or 3 decimals.
  const ops = (s: string, kind: "rg" | "RG") => [...s.matchAll(new RegExp(`^([\\d.]+) ([\\d.]+) ([\\d.]+) ${kind}$`, "gm"))].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
  const has = (s: string, rgb: number[], kind: "rg" | "RG") => ops(s, kind).some((o) => o.every((v, i) => Math.abs(v * 255 - rgb[i]) < 1.5));
  const hasFill = (s: string, rgb: number[]) => has(s, rgb, "rg");

  it("paints every page with the paper colour and draws text in the app's colours", async () => {
    const s = await render(input(40));
    expect((s.match(/^0\. [\d.]+ 595\.[\d.]+ -841\.[\d.]+ re$/gm) ?? []).length).toBe(pageCount(s));
    expect(hasFill(s, [247, 243, 233])).toBe(true); // paper
    expect(hasFill(s, [31, 27, 20])).toBe(true); // foreground
    expect(hasFill(s, [111, 90, 44])).toBe(true); // accent-strong times
    expect(hasFill(s, [122, 95, 42])).toBe(true); // sand best-light hint
    expect(hasFill(s, [101, 94, 79])).toBe(true); // muted
    expect(hasFill(s, [212, 189, 143])).toBe(true); // accent bar
  });

  it("colours each stop's number disc with its own colour", async () => {
    const stops = [stop(1, { color: "#b4572f" }), stop(2, { color: "#e0a98a" })];
    const s = await render({ ...input(0), stops });
    expect(hasFill(s, [180, 87, 47])).toBe(true);
    expect(hasFill(s, [224, 169, 138])).toBe(true);
  });

  it("draws the route with the app's route colour, not blue", async () => {
    const s = await render(input(2));
    expect(has(s, [168, 131, 75], "RG")).toBe(true);
    expect(has(s, [37, 99, 235], "RG")).toBe(false);
  });

  it("keeps an image map inside a rounded frame", async () => {
    const s = await render(input(2), { kind: "image", dataUrl: noisePng() });
    expect(s).toMatch(/^W$/m); // clip path
    expect(has(s, [61 * 0.13 + 247 * 0.87, 48 * 0.13 + 243 * 0.87, 25 * 0.13 + 233 * 0.87], "RG")).toBe(true);
  });
});

describe("note and large routes", () => {
  it("prints the note when given and nothing when null", async () => {
    expect(await render({ ...input(1), note: "Times are estimates notetext." })).toContain("Times are estimates notetext.");
    expect(await render(input(1))).not.toContain("estimates");
  });

  it("renders a 50,000-point route without throwing and stays small", async () => {
    const big: [number, number][] = Array.from({ length: 50000 }, (_, i) => [-122 + i / 50000, 37 + Math.sin(i / 500) / 10]);
    const blob = await renderItineraryPdf(input(2), fallback, big, latLng);
    expect(blob.size).toBeLessThan(200 * 1024);
  });
});

describe("edge cases", () => {
  const noNaN = (s: string) => expect(s).not.toMatch(/NaN|Infinity/);

  it("draws WinAnsi punctuation as its cp1252 byte", async () => {
    const s = await render(input(1, { notes: "a\u2013b" }));
    expect(s).toContain("a\x96b");
  });

  it("drops non-finite coordinates instead of throwing", async () => {
    const stops = [{ lat: NaN, lng: 20 }, { lat: 10, lng: Infinity }, { lat: 11, lng: 21 }, { lat: 12, lng: 22 }];
    const geo: [number, number][] = [[NaN, 1], [20, 10], [Infinity, 3], [21, 11], [22, 12]];
    const blob = await renderItineraryPdf(input(4), fallback, geo, stops);
    noNaN(Buffer.from(await blob.arrayBuffer()).toString("latin1"));
    const blob2 = await renderItineraryPdf(input(2), fallback, [], [{ lat: NaN, lng: NaN }, { lat: Infinity, lng: 1 }]);
    noNaN(Buffer.from(await blob2.arrayBuffer()).toString("latin1"));
  });

  it("falls back to the drawn map when the image data is bad", async () => {
    const blob = await renderItineraryPdf(input(2), { kind: "image", dataUrl: "data:image/png;base64,AAAA" }, [[20, 10], [21, 11]], [{ lat: 10, lng: 20 }, { lat: 11, lng: 21 }]);
    expect(blob.size).toBeGreaterThan(500);
  });

  it("handles identical points", async () => {
    const same = { lat: 10, lng: 20 };
    const blob = await renderItineraryPdf(input(2), fallback, [[20, 10], [20, 10]], [same, same]);
    noNaN(Buffer.from(await blob.arrayBuffer()).toString("latin1"));
  });

  it("fans the numbers of stacked stops on the fallback map so each stays legible", async () => {
    const same = { lat: 10, lng: 20 };
    const s = await renderItineraryPdf(input(3), fallback, [[20, 10], [20, 10]], [same, same, same]).then(async (b) => Buffer.from(await b.arrayBuffer()).toString("latin1"));
    const nums = placed(s).filter((t) => ["1", "2", "3"].includes(t.text) && t.page === 1);
    expect(nums.length).toBeGreaterThanOrEqual(3);
    const first = ["1", "2", "3"].map((n) => nums.find((t) => t.text === n)!);
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) expect(Math.hypot(first[i].x - first[j].x, first[i].y - first[j].y)).toBeGreaterThanOrEqual(16);
  });

  it("draws an antimeridian route as a short hop, not a line across the whole world", async () => {
    const blob = await renderItineraryPdf(input(1), fallback, [[179, 0], [-179, 1], [-178, 2]], [{ lat: 0, lng: 179 }, { lat: 2, lng: -178 }]);
    const s = Buffer.from(await blob.arrayBuffer()).toString("latin1");
    noNaN(s);
    // The map pins are drawn before the stop rows, whose own numbered discs also print "1".
    const marks = placed(s).filter((t) => t.text === "1" || t.text === "2");
    expect(marks).toHaveLength(3);
    const [a, b] = marks;
    // Unwrapped, the 3-degree hop fills the box in both directions; wrapped the other way it would be a flat line with the pins at its two ends.
    expect(b.x - a.x).toBeGreaterThan(250);
    expect(b.y - a.y).toBeGreaterThan(150);
    // The route polyline runs from the first pin to the second without leaving the map box (x 40..555).
    const pts = [...s.matchAll(/([\d.]+) ([\d.]+) [ml]\n/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(pts.length).toBeGreaterThanOrEqual(3);
    for (const [x] of pts) expect(x).toBeGreaterThanOrEqual(40);
    for (const [x] of pts) expect(x).toBeLessThanOrEqual(555.3);
  });

  it("handles empty geometry and stops", async () => {
    const blob = await renderItineraryPdf(input(0), fallback, [], []);
    const s = Buffer.from(await blob.arrayBuffer()).toString("latin1");
    expect(s.startsWith("%PDF")).toBe(true);
    noNaN(s);
  });

  it("breaks a very long title across pages and keeps every line above the footer", async () => {
    const s = await render({ ...input(2), tripName: "Title ".repeat(300) });
    const texts = placed(s);
    const body = texts.filter((t) => !t.text.startsWith("Page "));
    expect(body.filter((t) => t.text.startsWith("Title")).reduce((n, t) => n + (t.text.match(/Title/g) ?? []).length, 0)).toBe(300);
    const pages = pageCount(s);
    expect(pages).toBeGreaterThan(2);
    expect(new Set(body.filter((t) => t.text.startsWith("Title")).map((t) => t.page)).size).toBeGreaterThan(1);
    // Nothing is drawn below the body limit (A4 height 841.89 - 40 margin - 30 footer) or above the top margin.
    for (const t of body) {
      expect(t.y, t.text).toBeGreaterThanOrEqual(70);
      expect(t.y, t.text).toBeLessThanOrEqual(841.89 - 40);
    }
    // The stops still follow the title and the footers count every page.
    expect(body.some((t) => t.text === "Stopname1")).toBe(true);
    expect(s).toContain(`Page ${pages} of ${pages}`);
  });

  it("breaks a very long note across pages too", async () => {
    const s = await render({ ...input(1), note: "estimate ".repeat(900) });
    const body = placed(s).filter((t) => !t.text.startsWith("Page "));
    expect(body.reduce((n, t) => n + (t.text.match(/estimate/g) ?? []).length, 0)).toBe(900);
    for (const t of body) expect(t.y, t.text).toBeGreaterThanOrEqual(70);
  });

  it("never leaves a stop heading alone at the bottom of a page", async () => {
    // Sweep stop counts so some heading lands at each position near a page end.
    for (let k = 1; k <= 12; k++) {
      const base = input(30);
      // Vary each stop's height so headings land at many offsets near a page end.
      base.stops.forEach((st, i) => {
        st.notes = "word ".repeat(((i * k) % 7) * 20);
        if (!st.notes) st.notes = null;
      });
      const n = k;
      const s = await render(base);
      const pages = s.split("\nstream\n").slice(1);
      expect(pages.length).toBeGreaterThan(0);
      for (const [i, page] of pages.entries()) {
        const texts = [...page.matchAll(/\(([^)]*)\) Tj/g)].map((m) => m[1]).filter((t) => !t.startsWith("Page "));
        // A heading is followed by its arrival time, so an orphan ends with [heading, arrival].
        const last = texts[texts.length - 2];
        if (last && /^\d+\. Stopname/.test(last) && page.includes("Tj")) {
          throw new Error(`heading orphaned on page ${i + 1} in variant ${n}: ${last}`);
        }
      }
    }
  });
});

describe("pdfSafe", () => {
  it("composes decomposed accents", () => {
    expect(pdfSafe("Cafe\u0301")).toBe("Caf\u00e9");
  });
  it("replaces characters above U+00FF and strips control characters", () => {
    const out = pdfSafe("Café – ’ 東京 ☀️\u0007");
    expect(out).toContain("Café");
    expect(out).toContain("–");
    expect(out).toContain("’");
    expect(out).not.toMatch(/[東京☀]/);
    expect(out).not.toContain("\u0007");
    expect([...out].every((c) => c.codePointAt(0)! <= 0xff || "–’".includes(c))).toBe(true);
  });

  it("maps tab to a space", () => {
    expect(pdfSafe("a\tb")).toBe("a b");
  });

  it("keeps newlines", () => {
    expect(pdfSafe("a\nb")).toBe("a\nb");
  });
});

describe("Unicode font", () => {
  const font = (name: string) => {
    const b = readFileSync(`public/fonts/${name}`);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  const fonts = { regular: font("NotoSans-Regular.ttf"), bold: font("NotoSans-Bold.ttf") };
  const renderWith = async (i: ItineraryInput, f: typeof fonts | null) =>
    Buffer.from(await (await renderItineraryPdf(i, fallback, geometry, latLng, f)).arrayBuffer()).toString("latin1");
  // jsPDF writes a ToUnicode CMap per embedded font: lines of <glyph id><code point>.
  const mapped = (s: string) => new Set([...s.matchAll(/<[0-9a-f]{4}><([0-9a-f]{4})>/gi)].map((m) => parseInt(m[1], 16)));

  it("embeds Noto Sans and every Cyrillic, Greek and Vietnamese letter of the trip name", async () => {
    const name = "Москва Ελλάδα Hà Nội";
    const s = await renderWith({ ...input(1), tripName: name }, fonts);
    expect(s).toContain("/BaseFont /NotoSans");
    expect(s).toContain("/Identity-H");
    const codes = mapped(s);
    for (const ch of new Set(name.normalize("NFC").replace(/ /g, ""))) expect(codes.has(ch.codePointAt(0)!), ch).toBe(true);
    expect(s).not.toContain("Москва");
  });

  it("shows a ? for scripts the font lacks instead of garbage, in stop names and notes", async () => {
    const s = await renderWith(input(1, { name: "東京タワー", notes: "Ελλάδα 😀" }), fonts);
    const codes = mapped(s);
    expect(codes.has("?".codePointAt(0)!)).toBe(true);
    expect(codes.has("東".codePointAt(0)!)).toBe(false);
    expect(codes.has("😀".codePointAt(0)!)).toBe(false);
  });

  it("draws Chinese, Japanese and Korean text with the CJK font instead of ?", async () => {
    const sc = { ...fonts, cjk: { script: "sc" as const, regular: font("NotoSansSC-Regular.ttf") } };
    const s = await renderWith(input(1, { name: "東京タワー", notes: "Москва" }), sc);
    expect(s).toContain("/BaseFont /NotoSansCJK");
    const codes = mapped(s);
    for (const ch of "東京タワー") expect(codes.has(ch.codePointAt(0)!), ch).toBe(true);
    const jp = { ...fonts, cjk: { script: "jp" as const, regular: font("NotoSansJP-Regular.ttf") } };
    const j = mapped(await renderWith(input(1, { name: "とても綺麗" }), jp));
    for (const ch of "とても綺麗") expect(j.has(ch.codePointAt(0)!), ch).toBe(true);
    const kr = { ...fonts, cjk: { script: "kr" as const, regular: font("NotoSansKR-Regular.ttf") } };
    const k = mapped(await renderWith({ ...input(1), tripName: "서울 여행" }, kr));
    for (const ch of "서울여행") expect(k.has(ch.codePointAt(0)!), ch).toBe(true);
  });

  it("falls back to the base font when the CJK file cannot be read", async () => {
    const bad = { ...fonts, cjk: { script: "sc" as const, regular: new ArrayBuffer(100) } };
    const s = await renderWith(input(1, { name: "東京" }), bad);
    expect(s).toContain("/BaseFont /NotoSans");
    expect(s).not.toContain("NotoSansCJK");
    expect(mapped(s).has("東".codePointAt(0)!)).toBe(false);
  });

  it("fetches the base fonts only if the CJK file cannot be used", async () => {
    let asked = 0;
    const loadBase = async () => (asked++, fonts);
    await renderItineraryPdf(input(1, { name: "東京" }), fallback, geometry, latLng, { cjk: { script: "sc", regular: font("NotoSansSC-Regular.ttf") }, loadBase });
    expect(asked).toBe(0);
    const blob = await renderItineraryPdf(input(1, { name: "東京" }), fallback, geometry, latLng, { cjk: { script: "sc", regular: new ArrayBuffer(100) }, loadBase });
    expect(asked).toBe(1);
    expect(Buffer.from(await blob.arrayBuffer()).toString("latin1")).toContain("/BaseFont /NotoSans");
    const none = await renderItineraryPdf(input(1), fallback, geometry, latLng, { cjk: { script: "sc", regular: new ArrayBuffer(100) }, loadBase: async () => null });
    expect(Buffer.from(await none.arrayBuffer()).toString("latin1")).toContain("/BaseFont /Helvetica");
  });

  it.each([0.5, 0.9])("falls back instead of failing when the CJK font is truncated to %s of its size", async (frac) => {
    const full = font("NotoSansSC-Regular.ttf");
    const cjk = { script: "sc" as const, regular: full.slice(0, Math.floor(full.byteLength * frac)) };
    const s = await renderWith(input(1, { name: "東京" }), { ...fonts, cjk } as never);
    expect(s.startsWith("%PDF")).toBe(true);
    expect(mapped(s).has("東".codePointAt(0)!)).toBe(false);
  });

  it.each([0.5, 0.9])("falls back to the built-in fonts when the base font is truncated to %s of its size", async (frac) => {
    const cut = (b: ArrayBuffer) => b.slice(0, Math.floor(b.byteLength * frac));
    const s = await renderWith({ ...input(1), tripName: "Москва" }, { regular: cut(fonts.regular), bold: cut(fonts.bold) });
    expect(s.startsWith("%PDF")).toBe(true);
  });

  it("without the font keeps the built-in fonts and the same placeholder rule", async () => {
    const s = await renderWith({ ...input(1), tripName: "Москва" }, null);
    expect(s).not.toContain("/BaseFont /NotoSans");
    expect(s).toContain("/BaseFont /Helvetica-Bold");
    expect(s).toContain("(?)");
  });

  it("falls back instead of failing when the font data is unreadable", async () => {
    const bad = { regular: new ArrayBuffer(100), bold: new ArrayBuffer(100) };
    const s = await renderWith({ ...input(1), tripName: "Москва" }, bad);
    expect(s.startsWith("%PDF")).toBe(true);
    expect(s).toContain("(?)");
  });
});

describe("access trails on the drawn map", () => {
  const trails = [{ id: "a", geometry: [[-122.4, 37.7], [-122.38, 37.71], [-122.36, 37.72]] as [number, number][], mapped: true }];
  // setLineDashPattern is an instance method of jsPDF, so it is read back from the page stream (the "d" operator).
  const dashOps = (pdf: string) => [...pdf.matchAll(/\[([^\]]*)\] [\d.]+ d\b/g)].map((m) => m[1]!.trim());
  it("draws each trail dashed with [1.5, 1] and resets the pattern afterwards", async () => {
    const blob = await renderItineraryPdf(input(2), fallback, geometry, latLng, null, trails);
    const ops = dashOps(Buffer.from(await blob.arrayBuffer()).toString("latin1"));
    expect(ops).toContain("1.5 1.");
    expect(ops.at(-1)).toBe("");
    expect(ops.indexOf("1.5 1.")).toBeLessThan(ops.lastIndexOf(""));
  });
  it("never sets a dash pattern without trails", async () => {
    const blob = await renderItineraryPdf(input(2), fallback, geometry, latLng);
    expect(dashOps(Buffer.from(await blob.arrayBuffer()).toString("latin1"))).toEqual([]);
  });
});
