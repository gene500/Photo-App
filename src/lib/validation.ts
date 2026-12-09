import { z } from "zod";
import { isDateOnly } from "./dates";
import { routeLengthKm } from "./geo";
import { cleanDisplayName, hasContent, stripNameChars, stripTextChars } from "./text";
import { MAX_WALK_MINUTES } from "./walk-time";

// Zod otherwise probes `new Function("")` to JIT its parsers, which a CSP without unsafe-eval reports as a violation
// in the browser console. In the browser the interpreter path is plenty fast for these small forms.
if (typeof window !== "undefined") z.config({ jitless: true });

import {
  inYearRange,
  MAX_DWELL_MINUTES,
  MAX_ROUTE_WAYPOINTS,
  MAX_SHOT_ITEMS,
  MAX_SUGGESTIONS_ROUTE_KM,
  MAX_SHOT_NOTES,
  MAX_SHOT_TEXT,
  MAX_STOP_NAME,
  MAX_STOP_NOTES,
  MAX_TRIP_NAME,
  WEATHER_BATCH_MAX,
} from "./limits";

export { inYearRange, MAX_ROUTE_WAYPOINTS, MAX_SHOT_ITEMS, MAX_STOP_NAME };

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

/** The search session token the geocode routes pass to Mapbox (a client-made uuid). */
export const sessionSchema = z.string().uuid("session must be a uuid");

/**
 * At most `max` UTF-16 units (what `.length` and an input's `maxLength` count). Zod's own `.max()` counts code points, so an
 * emoji would count once there and the server would allow twice what the browser field does; this keeps both the same.
 */
const maxUnits = (max: number) =>
  z.string().check((ctx) => {
    if (ctx.value.length > max) ctx.issues.push({ code: "too_big", origin: "string", maximum: max, inclusive: true, input: ctx.value });
  });

/** A lone surrogate cannot be encoded (encodeURIComponent throws on it); it becomes U+FFFD, as the browser client does. */
const wellFormed = (s: string) => s.toWellFormed();

/** One spelling for each visible text: "é" typed as one character or as "e" plus an accent is stored the same (NFC). */
const composed = (s: string) => s.normalize("NFC");

/**
 * A trimmed one-line name: required (zero-width and other invisible characters do not count) and at most `max` UTF-16 units.
 * Control and bidi characters are stripped rather than rejected, so older stored text never blocks an unrelated edit.
 */
const nameText = (label: string, max: number) =>
  z.string().transform((s) => composed(stripNameChars(wellFormed(s)))).pipe(
    z.string().trim()
      .min(1, `${label} is required`)
      .refine(hasContent, `${label} is required`)
      .pipe(maxUnits(max)),
  );

/** Multi-line free text: at most `max` characters; control characters other than newline, carriage return and tab are stripped. */
const freeText = (max: number) => z.string().transform((s) => composed(stripTextChars(wellFormed(s)))).pipe(maxUnits(max));

export const dateOnlySchema = z
  .string()
  .refine(isDateOnly, "Planned date must be a valid YYYY-MM-DD date")
  .refine((v) => inYearRange(Date.parse(`${v}T00:00:00Z`)), "Date must be between 1970 and 2200");

export const tripInputSchema = z.object({
  name: nameText("Trip name", MAX_TRIP_NAME),
  plannedDate: dateOnlySchema,
});

// The limit is on the instant, one day wider than 1970-2200 at each end: a start on the first or last planned day can fall in 1969
// or 2201 in UTC, which is how it is returned, and a returned value must be accepted back. The planned day check limits it further.
const departAtSchema = z.iso.datetime({ offset: true }).refine((v) => {
  const t = Date.parse(v);
  return t >= Date.UTC(1969, 11, 31) && t < Date.UTC(2201, 0, 2);
}, "Date must be between 1970 and 2200");

// The optimizer only reads the start time (it stores nothing), and the app sends it in UTC: a start on the last planned day (2200-12-31)
// or the first (1970-01-01) can fall in 2201 or 1969 there. The planned date itself is still limited to 1970-2200.
const optimizeDepartAtSchema = z.iso.datetime({ offset: true }).refine((v) => {
  const year = Number(v.slice(0, 4));
  return year >= 1969 && year <= 2201 && Number.isFinite(Date.parse(v));
}, "Start time must be between 1970 and 2200");

/** A new trip may carry its start time; the app sends the current time on the trip's day. */
export const tripCreateSchema = tripInputSchema.extend({ departAt: departAtSchema.optional() });
export type TripCreateInput = z.infer<typeof tripCreateSchema>;

export const shotChecklistSchema = z
  .array(z.object({ text: nameText("Shot text", MAX_SHOT_TEXT), done: z.boolean() }))
  .max(MAX_SHOT_ITEMS, `A stop can have at most ${MAX_SHOT_ITEMS} shots`);
export const shotNotesSchema = freeText(MAX_SHOT_NOTES);

const lightPrefSchema = z.enum(["any", "sunrise", "golden", "sunset"]);
const stopPrioritySchema = z.enum(["normal", "high", "must"]);
export const dwellMinutesSchema = z.number().int().min(0).max(MAX_DWELL_MINUTES);

export const tripPatchSchema = tripInputSchema
  .extend({
    departAt: departAtSchema.nullable(),
    // Stored as sent: the client computes it (route-signature.ts); the server never does.
    routeOptimizedFor: z.string().regex(/^v1:[0-9a-f]{16}$/).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "Nothing to update");
export type TripPatch = z.infer<typeof tripPatchSchema>;

export const newStopSchema = z.object({
  name: nameText("Stop name", MAX_STOP_NAME),
  lat,
  lng,
  source: z.enum(["manual", "suggested"]),
  notes: freeText(MAX_STOP_NOTES).nullable().optional(),
  lightPref: lightPrefSchema.default("any"),
  priority: stopPrioritySchema.default("normal"),
  dwellMinutes: dwellMinutesSchema.default(30),
  shotNotes: shotNotesSchema.nullable().optional(),
  shotChecklist: shotChecklistSchema.optional(),
});
export type NewStopInput = z.input<typeof newStopSchema>;

export const stopPatchSchema = z
  .object({
    name: nameText("Stop name", MAX_STOP_NAME),
    notes: freeText(MAX_STOP_NOTES).nullable(),
    visited: z.boolean(),
    lightPref: lightPrefSchema,
    priority: stopPrioritySchema,
    dwellMinutes: dwellMinutesSchema,
    shotNotes: shotNotesSchema.nullable(),
    shotChecklist: shotChecklistSchema,
    /**
     * The checklist the editor started from. With it, a save made from a stale copy (another tab or device ticked shots
     * meanwhile) is merged with the stored list instead of replacing it. Never stored.
     */
    shotChecklistBase: shotChecklistSchema,
    /**
     * The values of the content fields the editor opened the stop with, for the fields this save changes. When the stored value of
     * such a field differs from its base (and from the new value), the save is refused with 409 whoever wrote last. Never stored.
     */
    base: z
      .object({
        name: z.string().max(1000),
        notes: z.string().max(20_000).nullable(),
        lightPref: lightPrefSchema,
        dwellMinutes: dwellMinutesSchema,
        shotNotes: z.string().max(20_000).nullable(),
      })
      .partial()
      .strict(),
    lat,
    lng,
    source: z.enum(["manual", "suggested"]),
    /** The stop's `updatedAt` as this editor last saw it; when the stop has changed since (by someone else), the save is refused with 409. Never stored. */
    expectedUpdatedAt: z.string().datetime().max(40),
    /** Only null (clear the reference photo, e.g. when a stop is swapped for another place); uploads go through the photo route. */
    photoUrl: z.null(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, "Nothing to update");
export type StopPatch = z.infer<typeof stopPatchSchema>;

export const reorderSchema = z.object({
  stopIds: z.array(z.string().min(1)).min(1, "stopIds must not be empty").max(1000, "Too many stops"), // a trip holds at most MAX_ROUTE_WAYPOINTS stops (addStop enforces it), so this only bounds the parse work
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const newPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(200, "Password is too long")
  .refine((p) => p.trim().length > 0, "Password cannot be only spaces")
  // bcrypt stops reading at a NUL byte, so passwords differing after one would be the same password. Only new passwords
  // are checked (sign-up, change); login accepts anything so no existing account can be locked out.
  .refine((p) => !p.includes("\0"), "Password cannot contain a null character")
  // bcrypt only reads the first 72 bytes, so anything longer would silently not count.
  .refine((p) => new TextEncoder().encode(p).length <= 72, "Password must be at most 72 bytes")
  // A lone surrogate cannot be sent as UTF-8: a browser turns it into U+FFFD at login, so the account could never sign in.
  .refine((p) => !LONE_SURROGATE.test(p), "Password contains an invalid character");

/** Invitation to edit a trip: with `email` only that account can accept (one use); without it anyone with the link, up to maxUses. */
export const MAX_INVITE_USES = 30;
export const MAX_INVITE_DAYS = 30;
export const inviteCreateSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254, "Email is too long").pipe(z.email("Enter a valid email address")).optional(),
    maxUses: z.number().int().min(1).max(MAX_INVITE_USES).optional(),
    expiresInDays: z.number().int().min(1).max(MAX_INVITE_DAYS).optional(),
  })
  .strict();
export type InviteCreateInput = z.infer<typeof inviteCreateSchema>;

/** By link token, or (email invitations only) by the id shown in the account's own invitation list. */
export const inviteAcceptSchema = z.union([
  z.object({ token: z.string().min(1).max(200) }).strict(),
  z.object({ inviteId: z.string().min(1).max(64) }).strict(),
]);

export const signupSchema = z.object({
  email: z.string().trim().toLowerCase().max(254, "Email is too long").pipe(z.email("Enter a valid email address")),
  password: newPasswordSchema,
});

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(200), newPassword: newPasswordSchema })
  .refine((v) => v.currentPassword !== v.newPassword, { message: "Choose a password you haven't used", path: ["newPassword"] });

const lngLat = z.tuple([lng, lat]);

export const directionsRequestSchema = z.object({
  coordinates: z
    .array(lngLat)
    .min(2, "A route needs at least 2 stops")
    .max(MAX_ROUTE_WAYPOINTS, `Routing supports at most ${MAX_ROUTE_WAYPOINTS} stops per trip`),
});

export const optimizeRequestSchema = z
  .object({
  coordinates: z
    .array(lngLat)
    .min(2, "Add at least 2 stops to optimize the route")
    .max(MAX_ROUTE_WAYPOINTS, `Optimizing supports at most ${MAX_ROUTE_WAYPOINTS} stops per trip`),
    /** Per-coordinate light preference and time spent; same length as `coordinates`. */
    stops: z
      .array(
        z.object({
          lightPref: lightPrefSchema,
          priority: stopPrioritySchema.optional(),
          dwellMinutes: dwellMinutesSchema,
          /** One-way walk (minutes) from the stop's parking lot to its subject; absent (an older client) or 0 means no walk. */
          walkMinutes: z.number().int().min(0).max(MAX_WALK_MINUTES).optional(),
        }),
      )
      .optional(),
    plannedDate: dateOnlySchema.optional(),
    /** The trip's saved start time; it wins ties against equally good departures. */
    departAt: optimizeDepartAtSchema.optional(),
    /** What to weigh first: priority stops (default) or the shortest route. */
    focus: z.enum(["priority", "time"]).optional(),
    /** Keep `departAt` as the start and only order the stops (a trip already under way). */
    fixDeparture: z.boolean().optional(),
    /** The owner's live position (opt-in setting): the drive starts here, so the first stop is chosen too. Used for this one request only. */
    origin: z.object({ lat, lng }).strict().optional(),
  })
  .refine((o) => !o.stops || o.stops.length === o.coordinates.length, {
    path: ["stops"],
    message: "stops must have one entry per coordinate",
  })
  // The start time is the time at the first stop, which the origin decides: a fixed start and an origin never go together.
  .refine((o) => !(o.origin && o.fixDeparture), {
    path: ["origin"],
    message: "Start from your location cannot be combined with a fixed start time",
  })
  // The origin is one more point in the same Matrix call, so it counts against the same cap as a stop.
  .refine((o) => !o.origin || o.coordinates.length < MAX_ROUTE_WAYPOINTS, {
    path: ["coordinates"],
    message: `Optimizing from your location supports at most ${MAX_ROUTE_WAYPOINTS - 1} stops`,
  });

// Keep this far below the point count where @turf/simplify's recursive
// Douglas-Peucker implementation (used by buildCorridor) risks a stack
// overflow on adversarial input, while staying generous for this app's
// real route geometries (routes are capped at MAX_ROUTE_WAYPOINTS = 25
// waypoints, and Mapbox Directions is called with overview=full).
const MAX_SUGGESTIONS_COORDINATES = 2_000;

const MAX_AROUND_RADIUS_KM = 30;

export const suggestionsRequestSchema = z
  .object({
    coordinates: z
      .array(lngLat)
      .min(2, "A route needs at least 2 points")
      .max(MAX_SUGGESTIONS_COORDINATES, `Route has too many points (max ${MAX_SUGGESTIONS_COORDINATES})`)
      .optional(),
    /** A single point: suggestions within AROUND_RADIUS_KM of it (used while a trip has only one stop). */
    around: lngLat.optional(),
    /** Search radius for `around` (default AROUND_RADIUS_KM); alternatives for one stop use a small local one. */
    radiusKm: z.number().int("Radius km must be a whole number").min(1).max(MAX_AROUND_RADIUS_KM).optional(),
    /** false: answer as soon as the places are found, without waiting for popularity (the client asks for it in batches). */
    enrich: z.boolean().optional(),
  })
  .refine((v) => (v.coordinates === undefined) !== (v.around === undefined), "Send either a route or a single point")
  .refine((v) => !v.coordinates || routeLengthKm(v.coordinates) <= MAX_SUGGESTIONS_ROUTE_KM, `Route is too long (max ${MAX_SUGGESTIONS_ROUTE_KM} km)`)
  .refine((v) => v.radiusKm === undefined || v.around !== undefined, { path: ["radiusKm"], message: "radiusKm only applies to a single point" });

/** Popularity is looked up for at most this many places per request; the client asks in batches. */
const POPULARITY_BATCH_SIZE = 5;

export const popularityRequestSchema = z.object({
  places: z.array(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), name: maxUnits(200).optional() })).min(1).max(POPULARITY_BATCH_SIZE),
});

/** "tripName" -> "Trip name". */
function fieldLabel(path: PropertyKey[]): string {
  // An array item's path ends in an index ("coordinates", 1, 1): name the array and the item, never just "1".
  let end = path.length;
  while (end > 0 && typeof path[end - 1] === "number") end--;
  const key = String(path[end - 1] ?? "");
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const label = words ? words[0]!.toUpperCase() + words.slice(1) : "This field";
  const first = path[end];
  return end > 0 && typeof first === "number" ? `${label} (item ${first + 1})` : label;
}

/**
 * First issue as a user-facing string. Messages written in the schemas are already plain sentences and pass through;
 * zod's own defaults ("Too big: expected string to have <=120 characters") are rewritten from the field name.
 */
export function formatZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid request";
  if (!/^(Too (big|small)|Invalid )/.test(issue.message)) return issue.message;
  if (issue.path.length === 0 && issue.code === "invalid_type" && issue.expected === "object") return "Request body must be a JSON object";
  const label = fieldLabel(issue.path);
  const chars = (n: unknown) => `${n} character${n === 1 ? "" : "s"}`;
  if (issue.code === "too_big" && issue.origin === "string") return `${label} must be at most ${chars(issue.maximum)}`;
  if (issue.code === "too_small" && issue.origin === "string") return `${label} must be at least ${chars(issue.minimum)}`;
  if (issue.code === "too_small" && issue.origin === "number") return `${label} must be at least ${issue.minimum}`;
  if (issue.code === "too_big" && issue.origin === "number") return `${label} must be at most ${issue.maximum}`;
  return `${label} is not valid`;
}

// Query-string coordinates. Plain decimals only: z.coerce would turn "" or " " into 0 and accept "1e2" or "0x10".
const decimal = z.string().regex(/^-?\d+(\.\d+)?$/, "Must be a decimal number").transform(Number);
export const pointQuerySchema = z.object({
  lat: decimal.pipe(z.number().min(-90).max(90)),
  lng: decimal.pipe(z.number().min(-180).max(180)),
});

export const weatherQuerySchema = pointQuerySchema.extend({ date: dateOnlySchema });

/** A handful of places' weather on one date (suggestion cards): the same point rules as the single lookup. */
export const weatherBatchSchema = z.object({
  date: dateOnlySchema,
  points: z.array(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })).min(1).max(WEATHER_BATCH_MAX),
});

/**
 * The name other members of a shared trip see. Cleaned like every other name (control, bidi and hidden characters removed,
 * lone surrogates dropped, trimmed); at most 60 characters after cleaning. Nothing visible left (or null) clears it, and the
 * part of the email before "@" is shown instead.
 */
export const MAX_DISPLAY_NAME = 60;
export const accountPatchSchema = z
  .object({
    name: z
      .string()
      .transform((s) => cleanDisplayName(wellFormed(s), Number.MAX_SAFE_INTEGER))
      .nullable()
      .refine((v) => v === null || v.length <= MAX_DISPLAY_NAME, `Use at most ${MAX_DISPLAY_NAME} characters`)
      .transform((v) => v ?? null),
  })
  .strict();

export const deleteAccountSchema = z
  .object({ password: z.string().min(1).max(200).optional(), confirmEmail: z.string().min(1).max(254).optional() })
  .refine((v) => v.password !== undefined || v.confirmEmail !== undefined, "Confirm with your password");
