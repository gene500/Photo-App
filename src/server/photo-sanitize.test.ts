import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MAX_ICC_BYTES, MAX_PHOTO_PIXELS, MAX_PHOTO_SIDE, sanitizePhoto } from "./photo-sanitize";

const u8 = (...parts: (number[] | Uint8Array | string)[]) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : [...p])));
const be16 = (n: number) => [n >> 8, n & 255];
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n: number) => be32(n).reverse();
const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");
const clean = (b: Uint8Array, type: "image/jpeg" | "image/png" | "image/webp") => {
  const r = sanitizePhoto(b, type);
  if (!r.ok) throw new Error(r.error);
  return r.bytes;
};

// ---- JPEG builders ----
const seg = (marker: number, payload: number[] | Uint8Array) => u8([0xff, marker], be16(payload.length + 2), payload);
function exifApp1(orientation: number | null, gps = true): Uint8Array {
  // Big-endian TIFF with IFD0 holding Orientation (optional) and a GPS pointer (optional).
  const entries: number[][] = [];
  if (orientation !== null) entries.push([...be16(0x0112), ...be16(3), ...be32(1), ...be16(orientation), 0, 0]);
  if (gps) entries.push([...be16(0x8825), ...be16(4), ...be32(1), ...be32(0x40)]);
  const tiff = u8("MM", be16(42), be32(8), be16(entries.length), ...entries, be32(0), new Array(0x60).fill(0x41));
  return seg(0xe1, u8("Exif\0\0", tiff));
}
const sof = (w: number, h: number) => seg(0xc0, u8([8], be16(h), be16(w), [1, 1, 0x11, 0]));
const sos = seg(0xda, [1, 1, 0, 0, 63, 0]);
function jpeg(opts: { w?: number; h?: number; extra?: Uint8Array[]; tail?: number[] } = {}) {
  return u8([0xff, 0xd8], seg(0xe0, u8("JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0])), ...(opts.extra ?? []), sof(opts.w ?? 40, opts.h ?? 30),
    sos, [0x12, 0x34, 0xff, 0x00, 0x56], [0xff, 0xd9], opts.tail ?? []);
}

describe("sanitizePhoto: JPEG", () => {
  it("removes EXIF/GPS, XMP, IPTC and comments but keeps the picture data, JFIF and ICC", () => {
    const icc = seg(0xe2, u8("ICC_PROFILE\0", [1, 1, 9, 9]));
    const input = jpeg({ extra: [exifApp1(null), seg(0xe1, u8("http://ns.adobe.com/xap/1.0/\0<x/>")), seg(0xed, u8("Photoshop 3.0\0")), seg(0xfe, u8("secret comment")), icc] });
    const r = sanitizePhoto(input, "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).not.toContain("Exif");
    expect(out).not.toContain("adobe");
    expect(out).not.toContain("Photoshop");
    expect(out).not.toContain("secret");
    expect(out).toContain("JFIF");
    expect(out).toContain("ICC_PROFILE");
    expect(r.width).toBe(40);
    expect(r.height).toBe(30);
    expect([...r.bytes.slice(-7)]).toEqual([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]);
  });
  it("drops a colour profile of more than 1 MiB (spread over many APP2 segments) but keeps a normal one (F20-15)", () => {
    const part = (n: number) => seg(0xe2, u8("ICC_PROFILE\0", [n, 20], new Array(60000).fill(7)));
    const big = jpeg({ extra: Array.from({ length: 20 }, (_, i) => part(i + 1)) });
    const r = sanitizePhoto(big, "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).not.toContain("ICC_PROFILE");
    expect([...r.bytes.slice(0, 2)]).toEqual([0xff, 0xd8]);
    expect(r.bytes.length).toBeLessThan(2000);
    expect(r.width).toBe(40);
    const small = sanitizePhoto(jpeg({ extra: [seg(0xe2, u8("ICC_PROFILE\0", [1, 1], new Array(3000).fill(7)))] }), "image/jpeg");
    if (!small.ok) throw new Error(small.error);
    expect(text(small.bytes)).toContain("ICC_PROFILE");
  });

  it("keeps only the orientation of the EXIF block so the photo still shows upright", () => {
    const r = sanitizePhoto(jpeg({ extra: [exifApp1(6)] }), "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).toContain("Exif");
    expect(out).not.toContain("AAAA"); // the padding and GPS pointer are gone
    expect(r.bytes.length).toBeLessThan(jpeg({ extra: [exifApp1(6)] }).length);
    // Re-sanitising the output is stable and still reports orientation 6.
    const again = sanitizePhoto(r.bytes, "image/jpeg");
    if (!again.ok) throw new Error(again.error);
    expect(Buffer.from(again.bytes).equals(Buffer.from(r.bytes))).toBe(true);
  });
  it("drops trailing bytes after the end-of-image marker", () => {
    const r = sanitizePhoto(jpeg({ tail: [...u8("GPS=1,2")] }), "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).not.toContain("GPS");
    expect(r.bytes[r.bytes.length - 1]).toBe(0xd9);
  });
  it("cuts at the first end-of-image: an appended second JPEG with EXIF/GPS is dropped", () => {
    const second = u8([0xff, 0xd8], exifApp1(1), seg(0xfe, u8("SECONDGPS")), sof(8, 8), sos, [1, 2, 3], [0xff, 0xd9]);
    const r = sanitizePhoto(u8(jpeg(), second), "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).not.toContain("SECONDGPS");
    expect(text(r.bytes)).not.toContain("Exif");
    expect(Buffer.from(r.bytes).equals(Buffer.from(sanitizePhoto(jpeg(), "image/jpeg").ok ? (sanitizePhoto(jpeg(), "image/jpeg") as { bytes: Uint8Array }).bytes : []))).toBe(true);
  });
  it("drops a motion-photo style trailer even when it contains FF D9", () => {
    const trailer = u8("\0\0\0\x18ftypmp42", "location+37.77-122.41", [0xff, 0xd9, 0x00, 0xff, 0xd9]);
    const r = sanitizePhoto(u8(jpeg(), trailer), "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).not.toContain("location");
    expect(text(r.bytes)).not.toContain("ftyp");
    expect(r.bytes.length).toBe(jpeg().length);
  });
  it("keeps progressive scans and tables but drops a comment or APP segment between scans; restarts are walked", () => {
    const dht = seg(0xc4, [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5]);
    const input = u8([0xff, 0xd8], sof(40, 30), sos, [0x11, 0xff, 0x00, 0xff, 0xd0, 0x22, 0xff, 0xd7, 0x33],
      seg(0xfe, u8("BETWEEN")), seg(0xe1, u8("Exif\0\0GPSX")), dht, sos, [0x44, 0xff, 0x00, 0x55], [0xff, 0xd9], u8("TRAILGPS"));
    const r = sanitizePhoto(input, "image/jpeg");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).not.toContain("BETWEEN");
    expect(out).not.toContain("GPSX");
    expect(out).not.toContain("TRAILGPS");
    expect(r.bytes.length).toBe(input.length - seg(0xfe, u8("BETWEEN")).length - seg(0xe1, u8("Exif\0\0GPSX")).length - 8);
    expect([...r.bytes.slice(-2)]).toEqual([0xff, 0xd9]);
    expect([...dht].every((v) => out.includes(String.fromCharCode(v)))).toBe(true);
  });
  it("accepts a very wide panorama up to 30000 px per side while the 50 megapixel cap stays", () => {
    expect(MAX_PHOTO_SIDE).toBe(30000);
    expect(sanitizePhoto(jpeg({ w: 20000, h: 2000 }), "image/jpeg").ok).toBe(true);
    expect(sanitizePhoto(jpeg({ w: 30000, h: 1000 }), "image/jpeg").ok).toBe(true);
    expect(sanitizePhoto(jpeg({ w: 20000, h: 3000 }), "image/jpeg").ok).toBe(false); // 60 MP
  });
  it("refuses reserved or extension markers instead of copying their payload (a mutated APP1 marker byte)", () => {
    for (const marker of [0x02, 0xf0, 0xfd, 0xc8, 0x60]) {
      const mutated = u8([0xff, 0xd8], seg(marker, u8("GPS=1,2")), sof(40, 30), sos, [0x12, 0xff, 0xd9]);
      expect(sanitizePhoto(mutated, "image/jpeg").ok).toBe(false);
    }
    const between = u8([0xff, 0xd8], sof(40, 30), sos, [0x12], seg(0xf0, u8("GPS=1,2")), sos, [0x13, 0xff, 0xd9]);
    expect(sanitizePhoto(between, "image/jpeg").ok).toBe(false);
  });
  it("refuses a flood of tiny segments cheaply", () => {
    const empty = (m: number) => [0xff, m, 0, 2];
    const flood = (m: number, n: number) => Uint8Array.from({ length: n * 4 }, (_, i) => empty(m)[i % 4]);
    const head = u8([0xff, 0xd8], flood(0xc4, 20000), sof(40, 30), sos, [0x12, 0xff, 0xd9]);
    expect(sanitizePhoto(head, "image/jpeg").ok).toBe(false);
    const scans = u8([0xff, 0xd8], sof(40, 30), sos, [0x12], flood(0xfe, 20000), [0xff, 0xd9]);
    expect(sanitizePhoto(scans, "image/jpeg").ok).toBe(false);
    // A normal count of tables is fine.
    expect(sanitizePhoto(u8([0xff, 0xd8], flood(0xdb, 50), sof(40, 30), sos, [0x12, 0xff, 0xd9]), "image/jpeg").ok).toBe(true);
  });
  it("rejects truncated, frame-less and oversized files", () => {
    expect(sanitizePhoto(jpeg().slice(0, 30), "image/jpeg").ok).toBe(false);
    expect(sanitizePhoto(u8([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg").ok).toBe(false);
    expect(sanitizePhoto(u8([0xff, 0xd8, 0xff]), "image/jpeg").ok).toBe(false);
    expect(sanitizePhoto(jpeg({ w: MAX_PHOTO_SIDE + 1, h: 10 }), "image/jpeg").ok).toBe(false);
    expect(sanitizePhoto(jpeg({ w: 9000, h: 9000 }), "image/jpeg").ok).toBe(false);
    expect(9000 * 9000).toBeGreaterThan(MAX_PHOTO_PIXELS);
    expect(sanitizePhoto(jpeg({ w: 0, h: 5 }), "image/jpeg").ok).toBe(false);
  });
});

// ---- PNG builders ----
const chunk = (type: string, data: number[] = []) => u8(be32(data.length), type, data, [0, 0, 0, 0]);
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ihdr = (w: number, h: number) => chunk("IHDR", [...be32(w), ...be32(h), 8, 2, 0, 0, 0]);
function png(opts: { w?: number; h?: number; extra?: Uint8Array[]; tail?: number[]; noIend?: boolean } = {}) {
  return u8(PNG_SIG, ihdr(opts.w ?? 20, opts.h ?? 10), ...(opts.extra ?? []), chunk("IDAT", [1, 2, 3]), opts.noIend ? [] : chunk("IEND"), opts.tail ?? []);
}

/** A well-formed iCCP chunk: profile name, NUL, compression method 0, zlib stream (plus optional bytes after the stream). */
const iccp = (profile: Uint8Array, tail = "", name = "icc") => chunk("iCCP", [...u8(name, [0, 0], deflateSync(profile), tail)]);

describe("sanitizePhoto: PNG colour profile is limited after decompression (F21-06)", () => {
  const out = (...extra: Uint8Array[]) => text(clean(png({ extra }), "image/png"));
  it("drops a small chunk that inflates past 1 MiB (zlib bomb)", () => {
    const bomb = iccp(new Uint8Array(2 * MAX_ICC_BYTES));
    expect(bomb.length).toBeLessThan(5000);
    expect(out(bomb)).not.toContain("iCCP");
  });
  it("keeps a profile that inflates to exactly 1 MiB and drops one byte more", () => {
    expect(out(iccp(new Uint8Array(MAX_ICC_BYTES)))).toContain("iCCP");
    expect(out(iccp(new Uint8Array(MAX_ICC_BYTES + 1)))).not.toContain("iCCP");
  });
  it("drops a chunk that is not name, NUL, method 0 and one whole zlib stream", () => {
    const z = deflateSync(new Uint8Array(100));
    const bad = {
      noNul: u8("namewithoutend"),
      emptyName: u8([0, 0], z),
      longName: u8("n".repeat(80), [0, 0], z),
      method: u8("icc", [0, 1], z),
      notZlib: u8("icc", [0, 0], "GPS=1,2"),
      truncated: u8("icc", [0, 0], z.subarray(0, z.length - 3)),
      trailing: u8("icc", [0, 0], z, "GPS=1,2"),
    };
    for (const [why, data] of Object.entries(bad)) expect(out(chunk("iCCP", [...data])), why).not.toContain("iCCP");
  });
  it("only looks at the first iCCP chunk, so many bombs cost one inflate", () => {
    const first = out(iccp(new Uint8Array(100), "", "first"), iccp(new Uint8Array(100), "", "second"));
    expect(first).toContain("first");
    expect(first).not.toContain("second");
    expect(out(iccp(new Uint8Array(2 * MAX_ICC_BYTES), "", "bomb"), iccp(new Uint8Array(100), "", "second"))).not.toContain("iCCP");
  });
});

describe("sanitizePhoto: PNG", () => {
  it("removes eXIf, text and time chunks and trailing bytes, keeps image chunks", () => {
    const r = sanitizePhoto(png({ extra: [chunk("eXIf", [...u8("GPSDATA")]), chunk("tEXt", [...u8("Author\0me")]), chunk("iTXt"), chunk("zTXt"), chunk("tIME", [0, 0, 0, 0, 0, 0, 0]), chunk("gAMA", [0, 0, 1, 1])], tail: [...u8("TRAILING")] }), "image/png");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    for (const bad of ["eXIf", "tEXt", "iTXt", "zTXt", "tIME", "GPSDATA", "TRAILING"]) expect(out).not.toContain(bad);
    for (const good of ["IHDR", "gAMA", "IDAT", "IEND"]) expect(out).toContain(good);
    expect(r.width).toBe(20);
    expect(r.height).toBe(10);
  });
  it("drops an iCCP chunk over 1 MiB and keeps a small one (F20-15)", () => {
    const big = sanitizePhoto(png({ extra: [chunk("iCCP", new Array(1_100_000).fill(1))] }), "image/png");
    if (!big.ok) throw new Error(big.error);
    expect(text(big.bytes)).not.toContain("iCCP");
    expect(big.bytes.length).toBeLessThan(2000);
    const small = sanitizePhoto(png({ extra: [iccp(new Uint8Array(3000).fill(1))] }), "image/png");
    if (!small.ok) throw new Error(small.error);
    expect(text(small.bytes)).toContain("iCCP");
  });
  it("rejects a missing IEND, a bad chunk length, no IDAT, and oversized dimensions", () => {
    expect(sanitizePhoto(png({ noIend: true }), "image/png").ok).toBe(false);
    const bad = png(); // make the IDAT length run past the end
    bad[8 + 25 + 3] = 0xff;
    expect(sanitizePhoto(bad, "image/png").ok).toBe(false);
    expect(sanitizePhoto(u8(PNG_SIG, ihdr(5, 5), chunk("IEND")), "image/png").ok).toBe(false);
    expect(sanitizePhoto(png({ w: MAX_PHOTO_SIDE + 1, h: 1 }), "image/png").ok).toBe(false);
    expect(sanitizePhoto(png({ w: 9000, h: 9000 }), "image/png").ok).toBe(false);
    expect(sanitizePhoto(png({ w: 0, h: 1 }), "image/png").ok).toBe(false);
  });
});

// ---- WebP builders ----
const wchunk = (type: string, data: number[]) => u8(type, le32(data.length), data, data.length % 2 ? [0] : []);
const riff = (...chunks: Uint8Array[]) => {
  const body = u8("WEBP", ...chunks);
  return u8("RIFF", le32(body.length), body);
};
const vp8 = (w: number, h: number) => wchunk("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, w >> 8, h & 255, h >> 8, 0, 0]);
const vp8x = (flags: number, w: number, h: number) =>
  wchunk("VP8X", [flags, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, (w - 1) >> 16, (h - 1) & 255, ((h - 1) >> 8) & 255, (h - 1) >> 16]);

describe("sanitizePhoto: WebP", () => {
  it("removes EXIF and XMP chunks and their VP8X flags, and fixes the RIFF size", () => {
    const input = riff(vp8x(0x08 | 0x04 | 0x20, 64, 48), wchunk("ICCP", [1, 2, 3]), wchunk("EXIF", [...u8("GPSDATA!")]), wchunk("XMP ", [...u8("xmpdata")]), vp8(64, 48));
    const r = sanitizePhoto(input, "image/webp");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).not.toContain("EXIF");
    expect(out).not.toContain("XMP ");
    expect(out).toContain("ICCP");
    expect(r.bytes[20]).toBe(0x20); // VP8X flags: only ICC left
    const size = r.bytes[4] | (r.bytes[5] << 8) | (r.bytes[6] << 16) | (r.bytes[7] << 24);
    expect(size).toBe(r.bytes.length - 8);
    expect(r.width).toBe(64);
    expect(r.height).toBe(48);
  });
  it("drops an ICCP chunk over 1 MiB and clears the VP8X colour-profile flag, but keeps a small one (F20-15)", () => {
    const big = sanitizePhoto(riff(vp8x(0x20, 64, 48), wchunk("ICCP", new Array(1_100_000).fill(1)), vp8(64, 48)), "image/webp");
    if (!big.ok) throw new Error(big.error);
    const out = text(big.bytes);
    expect(out).not.toContain("ICCP");
    expect(big.bytes[out.indexOf("VP8X") + 8]! & 0x20).toBe(0);
    const small = sanitizePhoto(riff(vp8x(0x20, 64, 48), wchunk("ICCP", [1, 2, 3, 4]), vp8(64, 48)), "image/webp");
    if (!small.ok) throw new Error(small.error);
    expect(text(small.bytes)).toContain("ICCP");
    expect(small.bytes[text(small.bytes).indexOf("VP8X") + 8]! & 0x20).toBe(0x20);
  });
  it("reads the size of a simple lossy file and a lossless file", () => {
    const lossy = sanitizePhoto(riff(vp8(100, 50)), "image/webp");
    expect(lossy.ok && [lossy.width, lossy.height]).toEqual([100, 50]);
    const w = 33 - 1, h = 22 - 1;
    const bits = w | (h << 14);
    const lossless = sanitizePhoto(riff(wchunk("VP8L", [0x2f, ...le32(bits).slice(0, 4), 0])), "image/webp");
    expect(lossless.ok && [lossless.width, lossless.height]).toEqual([33, 22]);
  });
  it("drops unknown vendor chunks but keeps the allow-listed ones", () => {
    const r = sanitizePhoto(riff(vp8x(0x20, 64, 48), wchunk("ICCP", [1, 2, 3, 4]), wchunk("VNDR", [...u8("SECRETGPS")]), vp8(64, 48)), "image/webp");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).not.toContain("VNDR");
    expect(out).not.toContain("SECRETGPS");
    expect(out).toContain("ICCP");
    expect(out).toContain("VP8 ");
  });
  it("rejects a bad RIFF size, a chunk running past the end, no image chunk and oversized dimensions", () => {
    const good = riff(vp8(10, 10));
    const bad = Uint8Array.from(good);
    bad[4] = 0xff;
    expect(sanitizePhoto(bad, "image/webp").ok).toBe(false);
    expect(sanitizePhoto(good.slice(0, good.length - 4), "image/webp").ok).toBe(false);
    expect(sanitizePhoto(riff(wchunk("EXIF", [1, 2])), "image/webp").ok).toBe(false);
    expect(sanitizePhoto(riff(vp8x(0, MAX_PHOTO_SIDE + 1, 1), vp8(10, 10)), "image/webp").ok).toBe(false);
    expect(sanitizePhoto(riff(vp8(0, 5)), "image/webp").ok).toBe(false);
  });
});

describe("sanitizePhoto: orientation survives in PNG and WebP", () => {
  const tiff = (orientation: number) => u8("MM", be16(42), be32(8), be16(2), [...be16(0x0112), ...be16(3), ...be32(1), ...be16(orientation), 0, 0], [...be16(0x8825), ...be16(4), ...be32(1), ...be32(0x40)], be32(0), new Array(0x20).fill(0x41));
  it("PNG: keeps a minimal eXIf chunk with the orientation right after IHDR, drops GPS, and is stable", () => {
    const r = sanitizePhoto(png({ extra: [chunk("eXIf", [...tiff(6)])] }), "image/png");
    if (!r.ok) throw new Error(r.error);
    const out = text(r.bytes);
    expect(out).toContain("eXIf");
    expect(out).not.toContain("AAAA");
    expect(out.indexOf("eXIf")).toBeGreaterThan(out.indexOf("IHDR"));
    expect(out.indexOf("eXIf")).toBeLessThan(out.indexOf("IDAT"));
    const again = sanitizePhoto(r.bytes, "image/png");
    if (!again.ok) throw new Error(again.error);
    expect(Buffer.from(again.bytes).equals(Buffer.from(r.bytes))).toBe(true);
  });
  it("PNG without an orientation gets no eXIf chunk", () => {
    const r = sanitizePhoto(png({ extra: [chunk("eXIf", [...u8("GPSDATA")])] }), "image/png");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).not.toContain("eXIf");
  });
  it("WebP: keeps only the orientation in a fresh EXIF chunk and sets the VP8X flag", () => {
    const r = sanitizePhoto(riff(vp8x(0x08, 64, 48), vp8(64, 48), wchunk("EXIF", [...tiff(8)])), "image/webp");
    if (!r.ok) throw new Error(r.error);
    expect(text(r.bytes)).toContain("EXIF");
    expect(text(r.bytes)).not.toContain("AAAA");
    expect(r.bytes[20] & 0x08).toBe(0x08);
    const size = r.bytes[4] | (r.bytes[5] << 8) | (r.bytes[6] << 16) | (r.bytes[7] << 24);
    expect(size).toBe(r.bytes.length - 8);
    const again = sanitizePhoto(r.bytes, "image/webp");
    if (!again.ok) throw new Error(again.error);
    expect(Buffer.from(again.bytes).equals(Buffer.from(r.bytes))).toBe(true);
  });
});

// ---- WebP frame builders ----
const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const vp8l = (w: number, h: number) => wchunk("VP8L", [0x2f, ...le32((w - 1) | ((h - 1) << 14)), 0]);
const anim = wchunk("ANIM", [0, 0, 0, 0, 0, 0]);
/** ANMF: frame position (stored halved), size, duration and flags, then the frame's own chunks. */
const anmf = (w: number, h: number, sub: Uint8Array[], x = 0, y = 0) =>
  wchunk("ANMF", [...u8(le24(x / 2), le24(y / 2), le24(w - 1), le24(h - 1), le24(100), [0], ...sub)]);

describe("sanitizePhoto: kept structures have their real length only (F21-09)", () => {
  const GPS = [...u8("GPS=37.77,-122.41;CamMakerXYZ")];
  const jfif = [...u8("JFIF\0", [1, 2, 1, 0, 72, 0, 72])];
  const adobe = [...u8("Adobe", [0, 100, 0, 0, 0, 0, 1])];
  const wrap = (...head: Uint8Array[]) => u8([0xff, 0xd8], ...head, sof(40, 30), sos, [0x12, 0xff, 0xd9]);

  it("JPEG: cuts JFIF APP0 to 16 bytes (no thumbnail) and Adobe APP14 to its 12-byte payload", () => {
    const out = clean(wrap(seg(0xe0, [...jfif, 1, 1, 9, 9, 9, ...GPS]), seg(0xee, [...adobe, ...GPS])), "image/jpeg");
    expect(text(out)).not.toContain("GPS");
    expect(Buffer.from(out).includes(Buffer.from(seg(0xe0, [...jfif, 0, 0])))).toBe(true);
    expect(Buffer.from(out).includes(Buffer.from(seg(0xee, adobe)))).toBe(true);
  });
  it("JPEG: drops a JFIF or Adobe segment shorter than its fixed length, and every repeat", () => {
    const short = clean(wrap(seg(0xe0, u8("JFIF\0GPS")), seg(0xee, u8("AdobeGPS"))), "image/jpeg");
    expect(text(short)).not.toContain("JFIF");
    expect(text(short)).not.toContain("Adobe");
    const twice = clean(wrap(seg(0xe0, [...jfif, 0, 0]), seg(0xe0, [...jfif, 0, 0]), seg(0xee, adobe), seg(0xee, adobe)), "image/jpeg");
    expect(text(twice).split("JFIF")).toHaveLength(2);
    expect(text(twice).split("Adobe")).toHaveLength(2);
  });
  it("JPEG: the orientation block still follows the JFIF segment", () => {
    const out = text(clean(wrap(seg(0xe0, [...jfif, 0, 0]), exifApp1(6)), "image/jpeg"));
    expect(out.indexOf("JFIF")).toBeLessThan(out.indexOf("Exif"));
  });

  const sized = (n: number) => [...GPS, ...new Array(200).fill(0x41)].slice(0, n);
  it.each([
    ["gAMA", 4], ["cHRM", 32], ["sRGB", 1], ["pHYs", 9], ["cICP", 4], ["mDCV", 24], ["cLLI", 8],
  ])("PNG: keeps %s only at %i bytes", (name, length) => {
    expect(text(clean(png({ extra: [chunk(name, sized(length))] }), "image/png"))).toContain(name);
    for (const wrong of [length + 1, length + 100, length - 1]) {
      const out = text(clean(png({ extra: [chunk(name, [...sized(wrong)])] }), "image/png"));
      expect(out, `${wrong}`).not.toContain(name);
    }
    expect(text(clean(png({ extra: [chunk(name, [...new Array(length).fill(1), ...GPS])] }), "image/png"))).not.toContain("GPS");
  });
  it.each([["sBIT", 4], ["bKGD", 6], ["tRNS", 256]])("PNG: keeps %s only up to %i bytes", (name, max) => {
    for (const length of [1, max]) expect(text(clean(png({ extra: [chunk(name, new Array(length).fill(1))] }), "image/png"))).toContain(name);
    expect(text(clean(png({ extra: [chunk(name, [...new Array(max).fill(1), ...GPS])] }), "image/png"))).not.toContain(name);
  });
  it("PNG: keeps only the first of a chunk that may appear once", () => {
    const out = text(clean(png({ extra: [chunk("gAMA", [1, 1, 1, 1]), chunk("gAMA", [...u8("GPS1")]), chunk("cICP", [1, 1, 1, 1]), chunk("cICP", [...u8("GPS2")])] }), "image/png"));
    expect(out).not.toContain("GPS");
    expect(out.split("gAMA")).toHaveLength(2);
  });
  it("PNG: refuses an oversized, uneven or repeated palette", () => {
    expect(sanitizePhoto(png({ extra: [chunk("PLTE", new Array(768).fill(1))] }), "image/png").ok).toBe(true);
    expect(sanitizePhoto(png({ extra: [chunk("PLTE", new Array(771).fill(1))] }), "image/png").ok).toBe(false);
    expect(sanitizePhoto(png({ extra: [chunk("PLTE", GPS.slice(0, 7))] }), "image/png").ok).toBe(false);
    expect(sanitizePhoto(png({ extra: [chunk("PLTE", [1, 2, 3]), chunk("PLTE", [1, 2, 3])] }), "image/png").ok).toBe(false);
  });
  it("PNG: an IEND that carries data is rewritten empty", () => {
    const out = clean(u8(PNG_SIG, ihdr(5, 5), chunk("IDAT", [1]), chunk("IEND", GPS)), "image/png");
    expect(text(out)).not.toContain("GPS");
    expect([...out.slice(-12)]).toEqual([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  });
  const fcTL = (w: number, h: number, x = 0, y = 0, tail: number[] = []) =>
    chunk("fcTL", [...be32(0), ...be32(w), ...be32(h), ...be32(x), ...be32(y), ...be16(1), ...be16(10), 0, 0, ...tail]);
  it("PNG: keeps acTL only at 8 bytes and refuses an fcTL that is not 26", () => {
    expect(text(clean(png({ extra: [chunk("acTL", [...be32(1), ...be32(0)]), fcTL(20, 10)] }), "image/png"))).toContain("fcTL");
    expect(text(clean(png({ extra: [chunk("acTL", [...be32(1), ...be32(0), ...GPS])] }), "image/png"))).not.toContain("acTL");
    expect(sanitizePhoto(png({ extra: [fcTL(20, 10, 0, 0, GPS)] }), "image/png").ok).toBe(false);
  });

  it("WebP: drops EXIF, XMP and unknown chunks nested in an animation frame", () => {
    const frame = anmf(64, 48, [wchunk("ALPH", [1, 2]), vp8(64, 48), wchunk("EXIF", GPS), wchunk("XMP ", [...u8("xmpdata")]), wchunk("VNDR", [...u8("SECRET!")])]);
    const out = clean(riff(vp8x(0x12, 64, 48), anim, frame), "image/webp");
    const s = text(out);
    for (const bad of ["EXIF", "XMP ", "VNDR", "GPS", "xmpdata", "SECRET"]) expect(s, bad).not.toContain(bad);
    for (const good of ["ANIM", "ANMF", "ALPH", "VP8 "]) expect(s, good).toContain(good);
    // The frame and the file are re-sized to what is left.
    const size = (at: number) => out[at] | (out[at + 1] << 8) | (out[at + 2] << 16) | (out[at + 3] << 24);
    expect(size(4)).toBe(out.length - 8);
    expect(size(s.indexOf("ANMF") + 4)).toBe(out.length - s.indexOf("ANMF") - 8);
    expect(Buffer.from(clean(out, "image/webp")).equals(Buffer.from(out))).toBe(true);
  });
  it("WebP: refuses a frame with a broken sub-chunk, no image or a short header", () => {
    const file = (frame: Uint8Array) => sanitizePhoto(riff(vp8x(0x02, 64, 48), anim, frame), "image/webp").ok;
    expect(file(anmf(64, 48, [vp8(64, 48)]))).toBe(true);
    expect(file(anmf(64, 48, []))).toBe(false);
    expect(file(anmf(64, 48, [wchunk("EXIF", GPS)]))).toBe(false);
    expect(file(anmf(64, 48, [vp8(64, 48), u8("EXIF", le32(500), [1, 2])]))).toBe(false);
    expect(file(anmf(64, 48, [vp8(64, 48), u8("GPS")]))).toBe(false);
    expect(file(wchunk("ANMF", [1, 2, 3]))).toBe(false);
  });
  it("WebP: cuts VP8X to 10 bytes and ANIM to 6, and keeps one colour profile and one ANIM", () => {
    const longX = wchunk("VP8X", [...vp8x(0x22, 64, 48).subarray(8), ...GPS]);
    const longAnim = wchunk("ANIM", [0, 0, 0, 0, 0, 0, ...u8("GPSANIM!")]);
    const out = text(clean(riff(longX, wchunk("ICCP", [1, 2, 3, 4]), wchunk("ICCP", [...u8("GPSICC!!")]), longAnim, wchunk("ANIM", [...u8("GPSTWO")]), anmf(64, 48, [vp8(64, 48)])), "image/webp"));
    expect(out).not.toContain("GPS");
    expect(out.split("ICCP")).toHaveLength(2);
    expect(out.split("ANIM")).toHaveLength(2);
    expect(sanitizePhoto(riff(vp8x(0x02, 64, 48), wchunk("ANIM", [1, 2]), anmf(64, 48, [vp8(64, 48)])), "image/webp").ok).toBe(false);
  });
});

describe("sanitizePhoto: frame sizes are held to the canvas and the caps (F21-10)", () => {
  const webp = (...chunks: Uint8Array[]) => sanitizePhoto(riff(...chunks), "image/webp").ok;
  it("WebP still image: refuses a lossless or lossy image bigger than the canvas", () => {
    expect(webp(vp8x(0, 64, 48), vp8l(64, 48))).toBe(true);
    expect(webp(vp8x(0, 1, 1), vp8l(16384, 16384))).toBe(false);
    expect(webp(vp8x(0, 1, 1), vp8(100, 100))).toBe(false);
    expect(webp(vp8x(0, 64, 48), vp8(64, 49))).toBe(false);
  });
  it("WebP without VP8X: a second image is held to the same limits as the first", () => {
    expect(webp(vp8(10, 10), vp8l(16384, 16384))).toBe(false);
    expect(webp(vp8(10, 10), vp8(0, 5))).toBe(false);
  });
  it("WebP animation: frames must lie inside the canvas", () => {
    const file = (frame: Uint8Array) => webp(vp8x(0x02, 64, 48), anim, frame);
    expect(file(anmf(32, 24, [vp8l(32, 24)], 32, 24))).toBe(true);
    expect(file(anmf(32, 24, [vp8l(32, 24)], 34, 0))).toBe(false);
    expect(file(anmf(32, 24, [vp8l(32, 24)], 0, 26))).toBe(false);
    expect(webp(vp8x(0x02, 1, 1), anim, anmf(16383, 16383, [vp8l(16383, 16383)]))).toBe(false);
  });
  it("WebP animation: the image inside a frame must fit the frame's declared size", () => {
    const file = (frame: Uint8Array) => webp(vp8x(0x02, 64, 48), anim, frame);
    expect(file(anmf(1, 1, [vp8l(16384, 16384)]))).toBe(false);
    expect(file(anmf(10, 10, [vp8(64, 48)]))).toBe(false);
    expect(file(anmf(10, 10, [wchunk("VP8L", [1, 2, 3, 4, 5])]))).toBe(false);
  });
  it("WebP animation: refused without a VP8X canvas", () => {
    expect(webp(anim, anmf(10, 10, [vp8(10, 10)]))).toBe(false);
    expect(webp(vp8(10, 10), anmf(10, 10, [vp8(10, 10)]))).toBe(false);
  });
  it("APNG: every fcTL frame must be non-empty and inside the image", () => {
    const apng = (w: number, h: number, x = 0, y = 0) =>
      sanitizePhoto(png({ extra: [chunk("acTL", [...be32(1), ...be32(0)]), chunk("fcTL", [...be32(0), ...be32(w), ...be32(h), ...be32(x), ...be32(y), ...be16(1), ...be16(10), 0, 0])] }), "image/png").ok;
    expect(apng(20, 10)).toBe(true);
    expect(apng(5, 5, 15, 5)).toBe(true);
    expect(apng(30000, 30000)).toBe(false);
    expect(apng(21, 10)).toBe(false);
    expect(apng(20, 11)).toBe(false);
    expect(apng(5, 5, 16, 0)).toBe(false);
    expect(apng(5, 5, 0, 6)).toBe(false);
    expect(apng(5, 5, 0xffffffff, 0)).toBe(false);
    expect(apng(0, 5)).toBe(false);
    expect(apng(5, 0)).toBe(false);
  });
});
