import { cleanLine } from "@/lib/text";
import { classifyAlert, nearestPark, parseNpsAlerts, parseNpsParks, shortText, type NpsAlert, type NpsPark } from "@/lib/nps-alerts";
import { inheritRefusals, isForeignRefusal, joinLookup, providerCallAllowed, refusedByLimit, tracked, type Outcome } from "../provider-limits";
import { PHOTO_USER_AGENT } from "./photo-http";
import { JSON_CAPS, readJsonCapped } from "./read-json-capped";

// Fixed host. The key is sent in the X-Api-Key header (never in the URL) and is never logged.
const API = "https://developer.nps.gov/api/v1";
const NPS_TIMEOUT_MS = 8000;
export const NPS_PARKS_TTL_MS = 24 * 60 * 60_000;
export const NPS_ALERTS_TTL_MS = 60 * 60_000;
/** A failure (including a 429) is remembered briefly so an NPS outage or a spent hourly allowance is not hammered. */
export const NPS_FAILURE_TTL_MS = 5 * 60_000;
const NPS_MAX_PARKS_PER_REQUEST = 10;
/** NPS answers at most this many alerts per request; ten parks rarely reach it, but an answer cut off at it must not look complete. */
const NPS_ALERTS_LIMIT = 500;

const npsKey = (): string | null => process.env.NPS_API_KEY?.trim() || null;

/** A park name is cut to this when it would otherwise push the alert out of the notice. */
const PARK_NAME_MAX = 40;
const TITLE_MAX = 300;

/** "Park: title (NPS alert)" on one clean line. It names the park, because a neighbour within 35 km can be the match. */
function noticeText(parkName: string, title: string): string {
  const park = cleanLine(parkName, TITLE_MAX) ?? "A nearby park";
  const line = (name: string) => `${name}: ${cleanLine(title, TITLE_MAX) ?? "alert"} (NPS alert)`;
  const full = line(park);
  if (shortText(full) === full || park.length <= PARK_NAME_MAX) return shortText(full);
  return shortText(line(`${cleanLine(park, PARK_NAME_MAX - 1)}…`));
}

type Entry<T> = { value: T; expiresAt: number };

export function createNpsClient(opts: { fetchImpl?: typeof fetch; now?: () => number; key?: () => string | null } = {}) {
  const now = opts.now ?? Date.now;
  const key = opts.key ?? npsKey;
  const fetchImpl = opts.fetchImpl ?? fetch;
  let parks: Entry<NpsPark[]> | null = null;
  let parksInFlight: Promise<Outcome<NpsPark[]>> | null = null;
  const alerts = new Map<string, Entry<NpsAlert[]>>();
  const alertsInFlight = new Map<string, Promise<Outcome<unknown>>>();

  async function get(path: string, k: string): Promise<unknown> {
    if (!(await providerCallAllowed("nps-app"))) throw new Error("NPS limit reached");
    const res = await fetchImpl(`${API}${path}`, {
      headers: { "User-Agent": PHOTO_USER_AGENT, Accept: "application/json", "X-Api-Key": k },
      redirect: "error", // the request carries the key
      signal: AbortSignal.timeout(NPS_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`NPS ${res.status}`);
    return readJsonCapped(res, JSON_CAPS.small);
  }

  /** All parks (about 470 rows) once a day; the promise keeps running even if a caller gave up waiting. */
  function getParks(): Promise<NpsPark[]> {
    const k = key();
    if (!k) return Promise.resolve([]);
    if (parks && parks.expiresAt > now()) return Promise.resolve(parks.value);
    if (parksInFlight) return joinLookup(parksInFlight, getParks);
    const p = tracked(() => get("/parks?limit=600", k).then(parseNpsParks).catch(() => null))
      .then(({ value, refusals }) => {
        if (value) parks = { value, expiresAt: now() + (value.length ? NPS_PARKS_TTL_MS : NPS_FAILURE_TTL_MS) };
        // A reached limit is not remembered: one account's share says nothing for the others who use this cache, and
        // while the app's ceiling holds, each caller must still be told why (a refused attempt calls nobody).
        else if (!refusedByLimit(refusals)) parks = { value: [], expiresAt: now() + NPS_FAILURE_TTL_MS };
        return { value: value ?? [], refusals };
      })
      .finally(() => {
        parksInFlight = null;
      });
    parksInFlight = p;
    return joinLookup(p, getParks);
  }

  /** Alerts for a set of park codes: one request for the codes not cached. */
  async function getAlerts(codes: string[]): Promise<NpsAlert[]> {
    const k = key();
    if (!k) return [];
    const unique = [...new Set(codes)].slice(0, NPS_MAX_PARKS_PER_REQUEST);
    const missing = unique.filter((c) => !((alerts.get(c)?.expiresAt ?? 0) > now()));
    if (missing.length) {
      const id = [...missing].sort().join(",");
      let p = alertsInFlight.get(id);
      if (!p) {
        p = tracked(() =>
          get(`/alerts?parkCode=${encodeURIComponent(id)}&limit=${NPS_ALERTS_LIMIT}`, k)
            .then((json) => {
              const list = parseNpsAlerts(json);
              // A full page means rows may be missing: keep the answer, but look again soon instead of calling it "no alerts" for an hour.
              const rows = json && typeof json === "object" && Array.isArray((json as { data?: unknown }).data) ? (json as { data: unknown[] }).data.length : list.length;
              const ttl = rows >= NPS_ALERTS_LIMIT ? NPS_FAILURE_TTL_MS : NPS_ALERTS_TTL_MS;
              for (const c of missing) alerts.set(c, { value: list.filter((a) => a.parkCode === c), expiresAt: now() + ttl });
              return true;
            })
            .catch(() => false),
        )
          .then((outcome) => {
            if (!outcome.value && !refusedByLimit(outcome.refusals)) for (const c of missing) alerts.set(c, { value: [], expiresAt: now() + NPS_FAILURE_TTL_MS });
            return outcome;
          })
          .finally(() => alertsInFlight.delete(id));
        alertsInFlight.set(id, p);
      }
      const { refusals } = await p;
      if (refusals.some(isForeignRefusal)) return getAlerts(codes);
      inheritRefusals(refusals);
    }
    return unique.flatMap((c) => alerts.get(c)?.value ?? []);
  }

  /** Closure and road/trail alerts for each point, by index. Never throws. */
  async function alertsForPoints(points: { lat: number; lng: number }[]): Promise<{ text: string; kind: "closed" | "alert" }[][]> {
    const empty = points.map(() => [] as { text: string; kind: "closed" | "alert" }[]);
    try {
      if (!key()) return empty;
      const list = await getParks();
      if (!list.length) return empty;
      const matched = points.map((p) => nearestPark(list, p.lat, p.lng));
      const codes = matched.flatMap((m) => (m ? [m.parkCode] : []));
      if (!codes.length) return empty;
      const all = await getAlerts(codes);
      return matched.map((m) => {
        if (!m) return [];
        const seen = new Set<string>();
        return all
          .filter((a) => a.parkCode === m.parkCode)
          .flatMap((a) => {
            const kind = classifyAlert(a);
            const text = kind ? noticeText(m.name, a.title) : null;
            if (!kind || !text || seen.has(text)) return [];
            seen.add(text);
            return [{ kind, text }];
          });
      });
    } catch {
      return empty;
    }
  }

  return { alertsForPoints, getParks, getAlerts };
}

export const npsClient = createNpsClient();
