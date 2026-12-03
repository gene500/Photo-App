import { inflateSync } from "node:zlib";
import type { PhotoType } from "@/lib/photo-rules";

/**
 * Upload hygiene without an image library: each format is walked structurally (so truncated or odd files are refused),
 * its size limits are checked, and everything that can carry metadata is dropped (EXIF/GPS, XMP, IPTC, comments, unknown WebP chunks, text
 * and time chunks, trailing bytes). The pixel data is copied untouched, so there is no re-encode and no quality loss.
 */
export const MAX_PHOTO_SIDE = 30000;
export const MAX_PHOTO_PIXELS = 50_000_000;
/** Real colour profiles are a few KB (a large printer profile reaches a few hundred KB); more than this is arbitrary data riding along. */
export const MAX_ICC_BYTES = 1024 * 1024;

export type SanitizedPhoto = { ok: true; bytes: Uint8Array; width: number; height: number } | { ok: false; error: string };

const BAD: SanitizedPhoto = { ok: false, error: "Photo file is damaged or not a valid image" };
const TOO_BIG: SanitizedPhoto = { ok: false, error: `Photo dimensions must be at most ${MAX_PHOTO_SIDE} px per side and ${MAX_PHOTO_PIXELS / 1_000_000} megapixels` };

const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le32 = (b: Uint8Array, o: number) => ((b[o + 3] << 24) | (b[o + 2] << 16) | (b[o + 1] << 8) | b[o]) >>> 0;
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
const startsWith = (b: Uint8Array, o: number, s: string) => o + s.length <= b.length && ascii(b, o, s.length) === s;

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Checks the size limits; null when fine. */
function sizeProblem(width: number, height: number): SanitizedPhoto | null {
  if (!(width > 0) || !(height > 0)) return BAD;
  if (width > MAX_PHOTO_SIDE || height > MAX_PHOTO_SIDE || width * height > MAX_PHOTO_PIXELS) return TOO_BIG;
  return null;
}

export function sanitizePhoto(bytes: Uint8Array, type: PhotoType): SanitizedPhoto {
  try {
    if (type === "image/jpeg") return sanitizeJpeg(bytes);
    if (type === "image/png") return sanitizePng(bytes);
    return sanitizeWebp(bytes);
  } catch {
    return BAD;
  }
}

// ---- JPEG ----

/** The EXIF orientation (2..8) of an APP1 payload, or null. Bounds-checked: any oddity means "none". */
function exifOrientation(p: Uint8Array): number | null {
  if (!startsWith(p, 0, "Exif\0\0")) return null;
  return tiffOrientation(p.subarray(6));
}

/** The orientation (2..8) in a bare TIFF block (what PNG eXIf and WebP EXIF chunks hold), or null. */
function tiffOrientation(t: Uint8Array): number | null {
  if (t.length < 8) return null;
  const little = ascii(t, 0, 2) === "II";
  if (!little && ascii(t, 0, 2) !== "MM") return null;
  const u16 = (o: number) => (little ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
  const u32 = (o: number) => (little ? le32(t, o) : be32(t, o));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd + 2 > t.length) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > t.length) return null;
    if (u16(e) === 0x0112 && u16(e + 2) === 3) {
      const v = u16(e + 8);
      return v >= 2 && v <= 8 ? v : null;
    }
  }
  return null;
}

/** An APP1 segment holding nothing but the orientation, so a rotated phone photo still shows upright. */
/** A bare TIFF block holding only the orientation tag. */
const minimalTiff = (orientation: number) => [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];

function orientationSegment(orientation: number): Uint8Array {
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...minimalTiff(orientation)];
  const len = payload.length + 2;
  return Uint8Array.from([0xff, 0xe1, len >> 8, len & 255, ...payload]);
}

/** Payload sizes of the two fixed-size application segments that are kept. */
const JFIF_BYTES = 14; // the 16-byte segment, counting its length field: no thumbnail
const ADOBE_BYTES = 12;

/** A marker segment built from its payload (below 64 KB). */
function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 2;
  return concat([Uint8Array.from([0xff, marker, len >> 8, len & 255]), payload]);
}

/** More marker segments than this is not a photo; it also bounds the work and memory a flood of empty segments can cost. */
const MAX_SEGMENTS = 10_000;
/** Markers kept between scans: DHT, DAC, DQT, DRI, SOS, DNL. */
/** Markers kept before the first scan besides SOFn and the APPn cases: DHT, DAC, DQT, DRI. */
const HEAD_KEEP = new Set([0xc4, 0xcc, 0xdb, 0xdd]);
const SCAN_KEEP = new Set([0xc4, 0xcc, 0xdb, 0xdd, 0xda, 0xdc]);

/**
 * The parts of a JPEG from its first SOS up to and including the first EOI: entropy-coded data is skipped over (FF00
 * stuffing, FFD0-D7 restarts), later segments are kept unless they are APPn/COM. Null when the file is malformed.
 */
function scanBody(b: Uint8Array, sosAt: number): Uint8Array[] | null {
  const parts: Uint8Array[] = [];
  let runStart = sosAt; // start of the bytes not yet copied
  let pos = sosAt;
  let segments = 0;
  let inSegment = true; // pos sits on a marker segment (the SOS header) rather than entropy data
  for (;;) {
    if (inSegment) {
      if (pos + 4 > b.length || b[pos] !== 0xff) return null;
      const len = be16(b, pos + 2);
      if (len < 2 || pos + 2 + len > b.length) return null;
      pos += 2 + len;
      inSegment = false;
      continue;
    }
    if (pos + 2 > b.length) return null;
    if (b[pos] !== 0xff) {
      pos++;
      continue;
    }
    const m = b[pos + 1];
    if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) pos += 2;
    else if (m === 0xff) pos++;
    else if (m === 0xd9) {
      parts.push(b.subarray(runStart, pos + 2));
      return parts;
    } else if (m === 0x01 || m === 0xd8) return null;
    else {
      // A segment between scans: tables and the next SOS stay, application data and comments go.
      if (pos + 4 > b.length) return null;
      const len = be16(b, pos + 2);
      if (len < 2 || pos + 2 + len > b.length) return null;
      if (++segments > MAX_SEGMENTS) return null;
      if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) {
        parts.push(b.subarray(runStart, pos));
        runStart = pos + 2 + len;
        pos = runStart;
      } else if (SCAN_KEEP.has(m)) {
        inSegment = true;
      } else return null; // reserved or extension markers have no place between scans
    }
  }
}

function sanitizeJpeg(b: Uint8Array): SanitizedPhoto {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return BAD;
  const head: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let frame: { width: number; height: number } | null = null;
  let exifAt = 1; // index in `head` after the leading JFIF segment
  const iccSegments = new Set<Uint8Array>();
  let iccBytes = 0;
  let seenJfif = false;
  let seenAdobe = false;
  let pos = 2;
  let segments = 0;
  for (;;) {
    while (b[pos] === 0xff && b[pos + 1] === 0xff) pos++; // fill bytes
    if (++segments > MAX_SEGMENTS) return BAD;
    if (pos + 4 > b.length || b[pos] !== 0xff) return BAD;
    const marker = b[pos + 1];
    if (marker === 0xd9 || marker === 0xd8 || marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return BAD; // no scan yet
    const len = be16(b, pos + 2);
    const end = pos + 2 + len;
    if (len < 2 || end > b.length) return BAD;
    const payload = b.subarray(pos + 4, end);
    const whole = b.subarray(pos, end);
    if (marker === 0xda) {
      if (!frame) return BAD;
      const problem = sizeProblem(frame.width, frame.height);
      if (problem) return problem;
      // Entropy-coded data follows. Walk it forward to the FIRST end-of-image (so a second JPEG, an MPF image or a
      // motion-photo video appended after it is never kept), copying every scan and its tables but dropping APPn/COM
      // segments met between progressive scans.
      const body = scanBody(b, pos);
      if (!body) return BAD;
      if (orientation) head.splice(exifAt, 0, orientationSegment(orientation));
      // A profile spread over many segments that adds up to more than MAX_ICC_BYTES is dropped whole (a partial profile is useless).
      const kept = iccBytes > MAX_ICC_BYTES ? head.filter((h) => !iccSegments.has(h)) : head;
      return { ok: true, bytes: concat([...kept, ...body]), ...frame };
    }
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (payload.length < 6) return BAD;
      frame = { height: be16(payload, 1), width: be16(payload, 3) };
    }
    let keep = true;
    let segment = whole;
    if (marker === 0xe1) {
      orientation ??= exifOrientation(payload);
      keep = false; // EXIF, XMP
    } else if (marker === 0xe0) {
      // One JFIF header (not the JFXX thumbnail), cut to its fixed part with the thumbnail size set to 0x0, so no
      // thumbnail or other data rides along.
      keep = !seenJfif && payload.length >= JFIF_BYTES && startsWith(payload, 0, "JFIF\0");
      if (keep) {
        seenJfif = true;
        segment = jpegSegment(marker, concat([payload.subarray(0, JFIF_BYTES - 2), new Uint8Array(2)]));
      }
    } else if (marker === 0xe2) {
      keep = startsWith(payload, 0, "ICC_PROFILE\0");
      if (keep) {
        iccSegments.add(whole);
        iccBytes += payload.length;
      }
    }
    else if (marker === 0xee) {
      keep = !seenAdobe && payload.length >= ADOBE_BYTES && startsWith(payload, 0, "Adobe"); // colour transform flag
      if (keep) {
        seenAdobe = true;
        segment = jpegSegment(marker, payload.subarray(0, ADOBE_BYTES));
      }
    }
    else if ((marker >= 0xe3 && marker <= 0xef) || marker === 0xfe) keep = false; // IPTC, other APPn, comments
    else if (!isSof && !HEAD_KEEP.has(marker)) return BAD; // reserved, extension or unknown marker: not a photo we can clean
    if (keep) {
      head.push(segment);
      if (marker === 0xe0 && head.length === 2) exifAt = 2;
    }
    pos = end;
  }
}

// ---- PNG ----

const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "pHYs", "bKGD", "cICP", "mDCV", "cLLI", "acTL", "fcTL", "fdAT"]);

/** Chunks of one fixed size; any other size means something else is in there, so the chunk is dropped. */
const PNG_EXACT_BYTES: Record<string, number> = { gAMA: 4, cHRM: 32, sRGB: 1, pHYs: 9, cICP: 4, mDCV: 24, cLLI: 8, acTL: 8 };
/** Chunks whose size depends on the colour type, with the largest it can be. */
const PNG_MAX_BYTES: Record<string, number> = { sBIT: 4, bKGD: 6, tRNS: 256 };
const PNG_MAX_PALETTE_BYTES = 256 * 3;
const PNG_FCTL_BYTES = 26;
const PNG_EMPTY_IEND = Uint8Array.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const x of bytes) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * True when an iCCP payload (profile name of 1-79 bytes, NUL, compression method 0, one zlib stream and nothing after it)
 * inflates to at most MAX_ICC_BYTES. The inflate stops at that limit, so a small chunk that expands to hundreds of MB costs
 * no more than a real profile.
 */
function iccpFits(data: Uint8Array): boolean {
  const nul = data.indexOf(0);
  if (nul < 1 || nul > 79 || data[nul + 1] !== 0) return false;
  const stream = data.subarray(nul + 2);
  try {
    // With `info`, the result also says how many input bytes the stream used.
    const result = inflateSync(stream, { maxOutputLength: MAX_ICC_BYTES, info: true }) as unknown as { engine: { bytesWritten: number } };
    return result.engine.bytesWritten === stream.length;
  } catch {
    return false;
  }
}

/** A PNG eXIf chunk holding only the orientation, so a rotated photo still shows upright. */
function pngOrientationChunk(orientation: number): Uint8Array {
  const data = minimalTiff(orientation);
  const out = new Uint8Array(12 + data.length);
  out[3] = data.length;
  out.set([0x65, 0x58, 0x49, 0x66], 4); // "eXIf"
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out[8 + data.length] = crc >>> 24;
  out[9 + data.length] = (crc >>> 16) & 255;
  out[10 + data.length] = (crc >>> 8) & 255;
  out[11 + data.length] = crc & 255;
  return out;
}

function sanitizePng(b: Uint8Array): SanitizedPhoto {
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let orientation: number | null = null;
  let pos = 8;
  let width = 0;
  let height = 0;
  let idat = false;
  let first = true;
  const seen = new Set<string>(); // the chunks a file may hold only once
  while (pos + 12 <= b.length) {
    const len = be32(b, pos);
    const end = pos + 12 + len;
    const name = ascii(b, pos + 4, 4);
    if (end > b.length || !/^[A-Za-z]{4}$/.test(name)) return BAD;
    if (first) {
      if (name !== "IHDR" || len !== 13) return BAD;
      width = be32(b, pos + 8);
      height = be32(b, pos + 12);
      const problem = sizeProblem(width, height);
      if (problem) return problem;
      first = false;
    } else if (name === "IHDR") return BAD;
    if (name === "IDAT") idat = true;
    if (name === "eXIf" && !idat) orientation ??= tiffOrientation(b.subarray(pos + 8, pos + 8 + len));
    if (name === "PLTE" && (seen.has(name) || len > PNG_MAX_PALETTE_BYTES || len % 3 !== 0)) return BAD;
    if (name === "fcTL") {
      if (len !== PNG_FCTL_BYTES) return BAD;
      // An animation frame must be a non-empty rectangle inside the image, so it is within the size caps too.
      const [w, h, x, y] = [12, 16, 20, 24].map((o) => be32(b, pos + o));
      if (!w || !h || x + w > width || y + h > height) return BAD;
    }
    let keep = PNG_KEEP.has(name);
    if (Object.hasOwn(PNG_EXACT_BYTES, name)) keep = !seen.has(name) && len === PNG_EXACT_BYTES[name];
    else if (Object.hasOwn(PNG_MAX_BYTES, name)) keep = !seen.has(name) && len <= PNG_MAX_BYTES[name];
    // Only the first profile is looked at, so a file full of bombs costs a single inflate.
    else if (name === "iCCP") keep = !seen.has(name) && len <= MAX_ICC_BYTES && iccpFits(b.subarray(pos + 8, pos + 8 + len));
    seen.add(name);
    if (keep) {
      parts.push(name === "IEND" && len > 0 ? PNG_EMPTY_IEND : b.subarray(pos, end));
      if (name === "IHDR" && !idat) parts.push(new Uint8Array(0)); // placeholder: the orientation chunk goes here
    }
    else if (name[0] >= "A" && name[0] <= "Z") return BAD; // unknown critical chunk
    pos = end;
    if (name === "IEND") {
      if (!idat) return BAD;
      if (orientation) parts[2] = pngOrientationChunk(orientation); // right after IHDR, before any image data
      return { ok: true, bytes: concat(parts), width, height }; // trailing bytes dropped
    }
  }
  return BAD;
}

// ---- WebP ----

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "ALPH"]); // VP8X, ICCP, ANIM and ANMF are handled apart

type Size = { width: number; height: number };

const le24 = (b: Uint8Array, o: number) => (b[o + 2] << 16) | (b[o + 1] << 8) | b[o];
const fits = (inner: Size, outer: Size) => inner.width <= outer.width && inner.height <= outer.height;

/** The size a VP8 or VP8L bitstream declares in its header; null when the header is damaged. */
function webpImageSize(name: "VP8 " | "VP8L", data: Uint8Array): Size | null {
  if (name === "VP8 ") {
    if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null;
    return { width: (data[6] | (data[7] << 8)) & 0x3fff, height: (data[8] | (data[9] << 8)) & 0x3fff };
  }
  if (data.length < 5 || data[0] !== 0x2f) return null;
  const bits = le32(data, 1);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

const VP8X_BYTES = 10;
const ANIM_BYTES = 6;
const ANMF_HEADER_BYTES = 16;

/** A RIFF chunk built from its data, padded to an even length. */
function riffChunk(name: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length + (data.length & 1));
  for (let i = 0; i < 4; i++) {
    out[i] = name.charCodeAt(i);
    out[4 + i] = (data.length >>> (8 * i)) & 255;
  }
  out.set(data, 8);
  return out;
}

/**
 * An animation frame holding only its header, its alpha plane and its image: EXIF, XMP and unknown chunks nested in it are
 * dropped. Null when it is malformed, has no image, lies outside the canvas, or holds an image larger than it declares.
 */
function webpFrame(data: Uint8Array, canvas: Size): Uint8Array | null {
  if (data.length < ANMF_HEADER_BYTES) return null;
  const frame = { width: 1 + le24(data, 6), height: 1 + le24(data, 9) };
  // The position is stored halved.
  if (!fits({ width: 2 * le24(data, 0) + frame.width, height: 2 * le24(data, 3) + frame.height }, canvas)) return null;
  const parts = [data.subarray(0, ANMF_HEADER_BYTES)];
  let alpha = false;
  let image = false;
  let pos = ANMF_HEADER_BYTES;
  while (pos < data.length) {
    if (pos + 8 > data.length) return null;
    const name = ascii(data, pos, 4);
    const len = le32(data, pos + 4);
    const end = pos + 8 + len + (len & 1);
    if (end > data.length) return null;
    if (name === "ALPH" && !alpha) {
      alpha = true;
      parts.push(data.subarray(pos, end));
    } else if ((name === "VP8 " || name === "VP8L") && !image) {
      const size = webpImageSize(name, data.subarray(pos + 8, pos + 8 + len));
      if (!size || sizeProblem(size.width, size.height) || !fits(size, frame)) return null;
      image = true;
      parts.push(data.subarray(pos, end));
    }
    pos = end;
  }
  return image ? riffChunk("ANMF", concat(parts)) : null;
}

function sanitizeWebp(b: Uint8Array): SanitizedPhoto {
  if (b.length < 20 || !startsWith(b, 0, "RIFF") || !startsWith(b, 8, "WEBP")) return BAD;
  const total = le32(b, 4) + 8;
  if (total > b.length || total < 20) return BAD;
  const parts: Uint8Array[] = [];
  let size: Size | null = null; // the VP8X canvas, else the first image
  let canvas: Size | null = null; // only set by VP8X
  let image = false;
  let orientation: number | null = null;
  let vp8xAt = -1;
  let droppedIcc = false;
  let seenIcc = false;
  let seenAnim = false;
  let pos = 12;
  while (pos < total) {
    if (pos + 8 > total) return BAD;
    const name = ascii(b, pos, 4);
    const len = le32(b, pos + 4);
    const end = pos + 8 + len + (len & 1);
    if (end > total) return BAD;
    const data = b.subarray(pos + 8, pos + 8 + len);
    if (name === "VP8X") {
      if (len < VP8X_BYTES || parts.length > 0) return BAD;
      canvas = size = { width: 1 + le24(data, 4), height: 1 + le24(data, 7) };
      const fixed = riffChunk(name, data.subarray(0, VP8X_BYTES));
      fixed[8] &= ~0x0c; // EXIF and XMP flags (the EXIF one is set again below when an orientation is kept)
      vp8xAt = parts.length;
      parts.push(fixed);
    } else if (name === "ICCP") {
      // An oversized profile is arbitrary data: dropped, and the VP8X colour-profile flag is cleared below. Only the first
      // profile counts.
      if (!seenIcc) {
        if (len > MAX_ICC_BYTES) droppedIcc = true;
        else parts.push(b.subarray(pos, end));
      }
      seenIcc = true;
    } else if (name === "ANIM") {
      if (len < ANIM_BYTES) return BAD;
      if (!seenAnim) parts.push(riffChunk(name, data.subarray(0, ANIM_BYTES)));
      seenAnim = true;
    } else if (name === "ANMF") {
      const frame = canvas && webpFrame(data, canvas);
      if (!frame) return BAD;
      parts.push(frame);
      image = true;
    } else if (!WEBP_KEEP.has(name)) {
      // EXIF, XMP and any unknown (vendor) chunk: dropped, except that the EXIF orientation is remembered
      if (name === "EXIF") {
        const tiff = startsWith(data, 0, "Exif\0\0") ? data.subarray(6) : data;
        orientation ??= tiffOrientation(tiff);
      }
    } else {
      if (name === "VP8 " || name === "VP8L") {
        const own = webpImageSize(name, data);
        if (!own) return BAD;
        // Every image is held to the caps and to the canvas, not just the one that gives the photo its size.
        const tooLarge = sizeProblem(own.width, own.height);
        if (tooLarge) return tooLarge;
        if (canvas && !fits(own, canvas)) return BAD;
        size ??= own;
        image = true;
      }
      parts.push(b.subarray(pos, end));
    }
    pos = end;
  }
  if (!size || !image) return BAD;
  const problem = sizeProblem(size.width, size.height);
  if (problem) return problem;
  if (droppedIcc && vp8xAt >= 0) parts[vp8xAt][8] &= ~0x20; // ICC profile flag
  if (orientation && vp8xAt >= 0) {
    const tiff = minimalTiff(orientation);
    parts[vp8xAt][8] |= 0x08;
    parts.push(Uint8Array.from([0x45, 0x58, 0x49, 0x46, tiff.length, 0, 0, 0, ...tiff])); // "EXIF" chunk, even length
  }
  const body = concat(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 12));
  out.set(body, 12);
  const riffSize = out.length - 8;
  out[4] = riffSize & 255;
  out[5] = (riffSize >>> 8) & 255;
  out[6] = (riffSize >>> 16) & 255;
  out[7] = (riffSize >>> 24) & 255;
  return { ok: true, bytes: out, ...size };
}
