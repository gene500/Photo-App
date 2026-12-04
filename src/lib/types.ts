// Shared DTO types used by API routes, server data access, and client components.

export type LngLat = [lng: number, lat: number];

export type Place = { name: string; lat: number; lng: number };

/** One search-box row. Landmark rows carry a `mapboxId` to retrieve coordinates with; fallback address rows already have `lat`/`lng`. */
export type SearchSuggestion = { name: string; subtitle?: string; mapboxId?: string; lat?: number; lng?: number };

export type StopSource = "manual" | "suggested";

export type LightPref = "any" | "sunrise" | "golden" | "sunset";
/** How hard Optimize route works to land a stop in its preferred light: "must" is protected above everything else. */
export type StopPriority = "normal" | "high" | "must";

export type ShotItem = { text: string; done: boolean };

/** Where the car stops for a stop's hike (parking lot or trailhead). */
export type AccessPoint = {
  lat: number;
  lng: number;
  name: string | null;
  walkMeters: number | null;
  /** "road-end" is where a drivable road stops short of an off-road stop; absent or "lot" is a parking lot or trailhead. */
  kind?: "lot" | "road-end";
  /** The walk from the access point to the stop, [lng, lat] points; null or absent = none. */
  trail?: LngLat[] | null;
};

export type Stop = {
  id: string;
  tripId: string;
  order: number;
  name: string;
  lat: number;
  lng: number;
  notes: string | null;
  source: StopSource;
  photoUrl: string | null;
  visited: boolean;
  /** Light the stop is best shot in. */
  lightPref: LightPref;
  /** Weight of the stop's light in Optimize route; only matters with a light preference. */
  priority: StopPriority;
  /** Minutes spent at the stop (0..480). */
  dwellMinutes: number;
  /** Free-text notes on the shots wanted here (max 2000 chars). */
  shotNotes: string | null;
  /** Shots to get at this stop (up to 20). */
  shotChecklist: ShotItem[];
  /** Saved parking lot the route drives to; null = none (route goes to the stop). */
  access: AccessPoint | null;
  /** ISO instant the access lookup last finished; null = never finished (retried on open). */
  accessResolvedAt: string | null;
};

export type Trip = {
  id: string;
  name: string;
  /** Calendar date, "YYYY-MM-DD". */
  plannedDate: string;
  /** ISO instant the trip leaves the first stop; null = sunrise at the first stop. */
  departAt: string | null;
  /** Read-only share token; only ever sent to the trip's owner. */
  shareToken: string | null;
  /** `routeSignature` of the stops Optimize route last ran on; the trip counts as optimized only while it still matches. Optional so old offline copies still type-check. */
  routeOptimizedFor?: string | null;
};

/** One stop as shown on the public share page: no ids, no uploaded photo, no private notes, no visited tick (shot notes and the shot list are meant for sharing). */
export type PublicStop = Pick<
  Stop,
  "order" | "name" | "lat" | "lng" | "source" | "lightPref" | "priority" | "dwellMinutes" | "shotNotes" | "shotChecklist" | "access"
>;

/** The sanitized, read-only view of a shared trip. Nothing here identifies or can modify the owner's data. */
export type PublicTrip = {
  name: string;
  plannedDate: string;
  departAt: string | null;
  stops: PublicStop[];
};

export type TripWithStops = Trip & { stops: Stop[] };

export type TripSummary = Trip & { stopCount: number; updatedAt: string };

type RouteLeg = { distance: number; duration: number };

export type RouteResult = {
  /** Full route line as [lng, lat] pairs. */
  geometry: LngLat[];
  /** One leg per consecutive stop pair: stop1 -> stop2 -> ... */
  legs: RouteLeg[];
  /** Meters. */
  distance: number;
  /** Seconds. */
  duration: number;
};

export type SuggestionKind = "viewpoint" | "peak" | "attraction";

export type Suggestion = {
  /** e.g. "node/123" or "way/456" */
  osmId: string;
  name: string;
  lat: number;
  lng: number;
  kind: SuggestionKind;
  /** Photos taken nearby (Flickr total when a key is set, else Commons files, capped at 50); used to rank and to caption. */
  popularity?: number;
  /** True when Wikipedia has a well-read article about the place (a strong sign it is worth a stop); false when it does not. */
  notable?: boolean;
};

/** A photo of a place from Flickr, Wikimedia Commons or Wikipedia (decorative; always credited). */
export type PlacePhoto = {
  /** https thumbnail (~480px wide) on an allow-listed image host. */
  url: string;
  /** Article or file title. */
  title: string;
  /** Page the photo came from (article, Commons file page or Flickr photo page). */
  pageUrl: string;
  /** Display text, e.g. "Photo: Jane Doe via Flickr (CC BY 2.0)". Plain text, never HTML. */
  credit: string;
};

/** One forecast hour. `time` is the location's LOCAL wall-clock time ("2026-07-01T19:00"), as Open-Meteo reports it. */
export type WeatherHour = { time: string; cloudPct: number | null; rainPct: number | null; tempC: number | null };
export type WeatherForecast =
  /** `typical`: averages of past years for this calendar date, not a forecast (used beyond the forecast horizon). */
  | { available: true; utcOffsetSeconds: number; hours: WeatherHour[]; typical?: true }
  | { available: false; reason: "out_of_range" | "unavailable" }
  /** A daily limit on the free weather service is used up: this account's share of it, or the whole app's. */
  | { available: false; reason: "limit"; by: "account" | "app" };

/** A non-blocking heads-up about a stop from free public data (NPS alerts, OpenStreetMap opening hours). */
export type PlaceNotice = {
  /** Index into the submitted coordinates. */
  stopIndex: number;
  kind: "closed" | "hours" | "alert";
  text: string;
  source: "NPS" | "OpenStreetMap";
};

/** Where a trip's share link stands today, for its owner. */
export type ShareStatus = { mapLoadsUsedUp: boolean; liveMapShown: boolean; mapImagesUsedUp: boolean };
