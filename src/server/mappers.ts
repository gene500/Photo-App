import type { Stop as StopRow, Trip as TripRow } from "@/generated/prisma/client";
import { parseAccessTrail } from "@/lib/access-trail";
import { utcToDateOnly } from "@/lib/dates";
import { cleanLine, clampText, hasContent, stripNameChars, stripTextChars } from "@/lib/text";
import type { AccessPoint, LightPref, PublicStop, PublicTrip, ShotItem, Stop, StopPriority, StopSource, Trip } from "@/lib/types";

export function toTripDto(row: TripRow): Trip {
  return {
    id: row.id,
    name: row.name,
    plannedDate: utcToDateOnly(row.plannedDate),
    departAt: row.departAt ? row.departAt.toISOString() : null,
    shareToken: row.shareToken,
    routeOptimizedFor: row.routeOptimizedFor ?? null,
  };
}

const MAX_READ_ITEMS = 20;
const MAX_READ_TEXT = 120;

/** The checklist is stored as JSON text; anything unreadable degrades to an empty list, and an oversized one is capped (20 items, 120 chars each); items with no visible text are dropped. */
export function parseShotChecklist(raw: string): ShotItem[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v
      .flatMap((i) => {
        if (typeof i !== "object" || i === null || typeof i.text !== "string" || typeof i.done !== "boolean") return [];
        const text = clampText(stripNameChars(i.text), MAX_READ_TEXT);
        // Old items with nothing visible are dropped: the client would send them back and the server refuses blank shot text.
        return hasContent(text) ? [{ text, done: i.done }] : [];
      })
      .slice(0, MAX_READ_ITEMS);
  } catch {
    return [];
  }
}

function toPriority(value: string): StopPriority {
  return value === "high" || value === "must" ? value : "normal";
}

/** Stored enum-like text is checked on the way out: a value written by an older or broken version degrades to the default instead of crashing a page. */
const toLightPref = (value: string): LightPref => (value === "sunrise" || value === "golden" || value === "sunset" ? value : "any");
const toSource = (value: string): StopSource => (value === "suggested" ? value : "manual");

const toAccess = (row: StopRow): AccessPoint | null =>
  row.accessLat === null || row.accessLng === null
    ? null
    : { lat: row.accessLat, lng: row.accessLng, name: row.accessName === null ? null : cleanLine(row.accessName, 120), walkMeters: row.accessWalkMeters,
        kind: row.accessKind === "road-end" ? "road-end" : "lot",
        trail: parseAccessTrail(row.accessTrail),
      };

/** `updatedByName` is given only for trips that have other members (it is the name of the account that last changed the stop). */
export function toStopDto(row: StopRow, updatedByName?: string | null): Stop {
  return {
    id: row.id,
    tripId: row.tripId,
    order: row.order,
    name: row.name,
    lat: row.lat,
    lng: row.lng,
    notes: row.notes === null ? null : stripTextChars(row.notes),
    source: toSource(row.source),
    photoUrl: row.photoUrl,
    visited: row.visited,
    lightPref: toLightPref(row.lightPref),
    priority: toPriority(row.priority),
    dwellMinutes: row.dwellMinutes,
    shotNotes: row.shotNotes === null ? null : stripTextChars(row.shotNotes),
    shotChecklist: parseShotChecklist(row.shotChecklist),
    access: toAccess(row),
    accessResolvedAt: row.accessResolvedAt ? row.accessResolvedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
    ...(updatedByName === undefined ? {} : { updatedByName }),
  };
}

/**
 * The only mapper the public share page uses. It picks fields explicitly (never spreads a row), so a
 * column added later stays private until it is listed here. No ids, no userId, no photoUrl, no token, and no visited
 * tick (it would show the owner's progress through the trip as it happens).
 */
export function toPublicTripDto(row: TripRow & { stops: StopRow[] }): PublicTrip {
  const stops: PublicStop[] = [...row.stops]
    .sort((a, b) => a.order - b.order)
    .map((s) => ({
      order: s.order,
      name: s.name,
      lat: s.lat,
      lng: s.lng,
      source: toSource(s.source),
      lightPref: toLightPref(s.lightPref),
      priority: toPriority(s.priority),
      dwellMinutes: s.dwellMinutes,
      shotNotes: s.shotNotes === null ? null : stripTextChars(s.shotNotes),
      shotChecklist: parseShotChecklist(s.shotChecklist),
      access: toAccess(s),
    }));
  return {
    name: row.name,
    plannedDate: utcToDateOnly(row.plannedDate),
    departAt: row.departAt ? row.departAt.toISOString() : null,
    stops,
  };
}
