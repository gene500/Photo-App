// Trip export: a GPX file and "open in Maps" links, all built client-side from stops already loaded.

import { routePoint } from "./route-points";
import type { LngLat } from "./types";

export type ExportStop = { name: string; lat: number; lng: number; notes: string | null;
  /** The parking lot the car goes to, when the stop is a drive-then-walk hike. Used by the Maps links only; GPX waypoints stay at the stop. */
  access?: { lat: number; lng: number } | null;
};

// Anything outside the XML 1.0 Char production (control chars, lone surrogates, U+FFFE/U+FFFF).
const ILLEGAL_XML = /[^\u0009\u000A\u000D -퟿-�\u{10000}-\u{10FFFF}]/gu;

function esc(text: string): string {
  return text
    .replace(ILLEGAL_XML, "")
    .replace(/\r\n?/g, "\n") // one line-break style, whatever the notes were typed with
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * A plain decimal with up to 7 places ("40.5", never "4e-7" or "1e+21"); null for NaN, Infinity or a size above `max`, so
 * the point is skipped.
 */
function num(n: number, max: number): string | null {
  if (!Number.isFinite(n) || Math.abs(n) > max) return null;
  const t = n.toFixed(7).replace(/\.?0+$/, "");
  return t === "-0" || t === "" ? "0" : t;
}

const latText = (n: number) => num(n, 90);

/** 180 and -180 are the same meridian, and GPX 1.1 only allows -180 <= longitude < 180. */
function lngText(n: number): string | null {
  const t = num(n, 180);
  return t === "180" ? "-180" : t;
}

/** GPX 1.1: a waypoint per stop plus, when given, one track along the driven route. No timestamps. */
export function buildGpx({ name, stops, route }: { name: string; stops: ExportStop[]; route?: LngLat[] | null }): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Photo Op Planner" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${esc(name)}</name></metadata>`,
  ];
  for (const s of stops) {
    const lat = latText(s.lat), lon = lngText(s.lng);
    if (lat === null || lon === null) continue;
    lines.push(`  <wpt lat="${lat}" lon="${lon}">`, `    <name>${esc(s.name)}</name>`);
    if (s.notes) lines.push(`    <desc>${esc(s.notes)}</desc>`);
    lines.push("  </wpt>");
  }
  if (route && route.length > 0) {
    lines.push("  <trk>", `    <name>${esc(name)}</name>`, "    <trkseg>");
    for (const [lng, lat] of route) {
      const la = latText(lat), lo = lngText(lng);
      if (la !== null && lo !== null) lines.push(`      <trkpt lat="${la}" lon="${lo}"/>`);
    }
    lines.push("    </trkseg>", "  </trk>");
  }
  lines.push("</gpx>", "");
  return lines.join("\n");
}

/** ASCII letters, digits, `_` and dashes only, at most 60 characters; empty when nothing usable is left. */
function fileSlug(name: string): string {
  return name
    .replace(/[^A-Za-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Short stable hash (FNV-1a, 6 hex digits) so different non-ASCII names do not share a file name. */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

/**
 * The base of a download name: the slug; `trip-<date>` when nothing usable is left, plus a hash of the name when it had
 * non-ASCII text (CJK, emoji, Arabic); a `trip-` prefix on names Windows reserves (CON, NUL, COM1...).
 */
export function exportBaseName(tripName: string, date: string = new Date().toISOString().slice(0, 10)): string {
  const slug = fileSlug(tripName);
  if (!slug) return `trip-${date.replace(/[^0-9-]/g, "")}${/[^\x00-\x7F\s]/.test(tripName) ? `-${shortHash(tripName)}` : ""}`;
  return WINDOWS_RESERVED.test(slug) ? `trip-${slug}` : slug;
}

/** A safe download name: ASCII letters, digits, dashes and underscores only (see `exportBaseName`). */
export function gpxFileName(tripName: string, date?: string): string {
  return `${exportBaseName(tripName, date)}.gpx`;
}

/** Where a Maps link sends the car: the stop's lot when it has one, else the stop. Null when that is not a place on Earth. */
const point = (s: ExportStop): string | null => {
  const [lng, lat] = routePoint(s);
  const la = latText(lat), lo = lngText(lng);
  return la === null || lo === null ? null : `${la},${lo}`;
};

/** The `lat,lng` text of every stop a Maps link can name; the others are left out, as in the GPX file. */
const points = (stops: ExportStop[]) => stops.map(point).filter((p) => p !== null);

// Google's directions link allows an origin, a destination and at most 9 waypoints between.
const GOOGLE_MAX_WAYPOINTS = 9;

export type MapsLink = { label: string; url: string };

/** Google Maps directions links; more than 11 stops are split into consecutive parts that share an end point. Null under 2 usable stops. */
export function googleMapsUrl(stops: ExportStop[]): MapsLink[] | null {
  const all = points(stops);
  if (all.length < 2) return null;
  const span = GOOGLE_MAX_WAYPOINTS + 1; // stops advanced per part
  const chunks: string[][] = [];
  for (let i = 0; i < all.length - 1; i += span) chunks.push(all.slice(i, i + span + 1));
  return chunks.map((chunk, i) => {
    const params = new URLSearchParams({ api: "1", origin: chunk[0], destination: chunk[chunk.length - 1] });
    if (chunk.length > 2) params.set("waypoints", chunk.slice(1, -1).join("|"));
    return {
      label: chunks.length > 1 ? `Part ${i + 1}/${chunks.length}` : "",
      url: `https://www.google.com/maps/dir/?${params.toString()}`,
    };
  });
}

// Each "to:" stop adds ~25 characters; 20 stops per link keeps the URL well under any practical length limit.
export const APPLE_MAX_STOPS_PER_LINK = 20;

/** Apple Maps links; more than 20 stops are split into consecutive parts that share an end point, like the Google links. Null under 2 usable stops. */
export function appleMapsUrls(stops: ExportStop[]): MapsLink[] | null {
  const all = points(stops);
  if (all.length < 2) return null;
  const chunks: string[][] = [];
  for (let i = 0; i < all.length - 1; i += APPLE_MAX_STOPS_PER_LINK - 1) chunks.push(all.slice(i, i + APPLE_MAX_STOPS_PER_LINK));
  return chunks.map((chunk, i) => ({
    label: chunks.length > 1 ? `Part ${i + 1}/${chunks.length}` : "",
    url: appleDirections(chunk),
  }));
}

/** Apple Maps driving directions: first stop to the last via the rest, one repeated `daddr` per later stop in order. Null under 2 usable stops. */
export function appleMapsUrl(stops: ExportStop[]): string | null {
  const all = points(stops);
  return all.length < 2 ? null : appleDirections(all);
}

function appleDirections([first, ...rest]: string[]): string {
  const params = new URLSearchParams({ saddr: first });
  for (const p of rest) params.append("daddr", p);
  params.set("dirflg", "d");
  return `https://maps.apple.com/?${params.toString()}`;
}
