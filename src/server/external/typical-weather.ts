import { addDays, num } from "@/lib/weather";
import type { WeatherForecast, WeatherHour } from "@/lib/types";
import { joinLookups, providerCallAllowed, refusedByShare, tracked, unmetForecast, type Outcome, type Refusal } from "../provider-limits";
import { PHOTO_USER_AGENT } from "./photo-http";
import { JSON_CAPS, readJsonCapped } from "./read-json-capped";

// Fixed host, no key. Only numbers and validated dates are interpolated into the query.
const API = "https://archive-api.open-meteo.com/v1/archive";
const TYPICAL_TIMEOUT_MS = 8000;
export const TYPICAL_YEARS = 3;
/** Days either side of the calendar date that are averaged in, to smooth out single odd days. */
const TYPICAL_SPREAD_DAYS = 3;
export const TYPICAL_TTL_MS = 24 * 60 * 60_000;
/** A failed lookup is remembered briefly so a client looping over places cannot hammer the archive. */
export const TYPICAL_FAILURE_TTL_MS = 60_000;
const TYPICAL_CACHE_MAX = 1000;
/** A day with at least this much precipitation counts as a wet day. */
const WET_DAY_MM = 1;

type Point = { lat: number; lng: number };
const within = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n !== null && n >= lo && n <= hi ? n : null;
};
/** An upstream reading, or null when it is outside anything weather (or a time zone) can be. */
export const plausible = {
  percent: (v: unknown) => within(v, 0, 100),
  celsius: (v: unknown) => within(v, -100, 70),
  utcOffsetSeconds: (v: unknown) => within(v, -18 * 3600, 18 * 3600),
};

type TypicalProfile = { utcOffsetSeconds: number; cloud: (number | null)[]; temp: (number | null)[]; wetDayPct: number; thin?: boolean };

/** Same ~1 km grid as the cache keys, so every request that shares a key asks upstream for the same point. */
export const round2 = (n: number) => n.toFixed(2);

/** The same calendar day `years` earlier (29 Feb rolls to 1 Mar, which is close enough for an average). */
export function sameDayInYear(date: string, year: number): string {
  const [, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, m - 1, d)).toISOString().slice(0, 10);
}

const typicalCacheKey = (p: Point, date: string) => `${round2(p.lat)},${round2(p.lng)}|${date.slice(5)}`;

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Fold archive responses (one per past year, each holding ~7 days of hourly data) into hour-of-day averages. */
export function buildProfile(responses: unknown[]): TypicalProfile | null {
  const cloud: number[][] = Array.from({ length: 24 }, () => []);
  const temp: number[][] = Array.from({ length: 24 }, () => []);
  let wet = 0;
  let days = 0;
  let offset: number | null = null;
  for (const r of responses) {
    if (typeof r !== "object" || r === null) continue;
    const root = r as { utc_offset_seconds?: unknown; hourly?: Record<string, unknown> };
    const h = root.hourly;
    if (!h || !Array.isArray(h.time)) continue;
    offset ??= plausible.utcOffsetSeconds(root.utc_offset_seconds);
    const col = (k: string): unknown[] => (Array.isArray(h[k]) ? (h[k] as unknown[]) : []);
    const [c, p, t] = [col("cloud_cover"), col("precipitation"), col("temperature_2m")];
    const perDay = new Map<string, number>();
    h.time.forEach((time, i) => {
      if (typeof time !== "string" || time[10] !== "T") return;
      const hour = Number(time.slice(11, 13));
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;
      const cv = plausible.percent(c[i]);
      const tv = plausible.celsius(t[i]);
      if (cv !== null) cloud[hour].push(cv);
      if (tv !== null) temp[hour].push(tv);
      const day = time.slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + (num(p[i]) ?? 0));
    });
    for (const total of perDay.values()) {
      days++;
      if (total >= WET_DAY_MM) wet++;
    }
  }
  if (offset === null || days === 0 || cloud.every((x) => x.length === 0)) return null;
  return { utcOffsetSeconds: offset, cloud: cloud.map(mean), temp: temp.map(mean), wetDayPct: Math.round((wet / days) * 100) };
}

/** A forecast-shaped answer for `date` (and the days either side, for midnight edge cases) from a profile. */
export function profileToForecast(profile: TypicalProfile, date: string): WeatherForecast {
  const hours: WeatherHour[] = [];
  for (const day of [addDays(date, -1), date, addDays(date, 1)]) {
    for (let h = 0; h < 24; h++) {
      const cloud = profile.cloud[h];
      hours.push({
        time: `${day}T${String(h).padStart(2, "0")}:00`,
        cloudPct: cloud === null ? null : Math.round(cloud),
        rainPct: profile.wetDayPct,
        tempC: profile.temp[h] === null ? null : Math.round(profile.temp[h]! * 10) / 10,
      });
    }
  }
  return { available: true, utcOffsetSeconds: profile.utcOffsetSeconds, hours, typical: true };
}

/** One archive request per past year for all points at once (Open-Meteo accepts comma-separated coordinates). */
async function fetchProfiles(points: Point[], date: string, today: string, fetchImpl: typeof fetch = fetch): Promise<(TypicalProfile | null)[]> {
  // All the years at once: an average over only some of them is not worth asking for.
  if (!(await providerCallAllowed("openmeteo-app", points.length * TYPICAL_YEARS))) return points.map(() => null); // the caller reads why from the refusal
  const lastYear = Number(today.slice(0, 4)) - 1;
  const perYear = await Promise.all(
    Array.from({ length: TYPICAL_YEARS }, async (_, i) => {
      try {
        const centre = sameDayInYear(date, lastYear - i);
        const params = new URLSearchParams({
          latitude: points.map((p) => round2(p.lat)).join(","),
          longitude: points.map((p) => round2(p.lng)).join(","),
          hourly: "cloud_cover,precipitation,temperature_2m",
          timezone: "auto",
          start_date: addDays(centre, -TYPICAL_SPREAD_DAYS),
          end_date: addDays(centre, TYPICAL_SPREAD_DAYS),
        });
        const res = await fetchImpl(`${API}?${params}`, {
          headers: { "User-Agent": PHOTO_USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(TYPICAL_TIMEOUT_MS),
          redirect: "error",
        });
        if (!res.ok) return null;
        const json: unknown = await readJsonCapped(res, JSON_CAPS.small);
        const list = Array.isArray(json) ? json : [json];
        return list.length === points.length ? list : null;
      } catch {
        return null;
      }
    }),
  );
  return points.map((_, j) => {
    const profile = buildProfile(perYear.flatMap((list) => (list ? [list[j]] : [])));
    // One surviving year is a thin average: flag it so it is only cached briefly.
    if (profile && perYear.filter((list) => list).length < 2) profile.thin = true;
    return profile;
  });
}

/** Profile lookup with a bounded 24 h cache (keyed by ~1 km and calendar day) and in-flight de-duplication. */
export function createTypicalLookup(opts: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  type Found = Outcome<TypicalProfile | null>;
  const store = new Map<string, Found & { expiresAt: number }>();
  const inFlight = new Map<string, Promise<Found>>();

  function many(points: Point[], date: string, today = new Date().toISOString().slice(0, 10)): Promise<WeatherForecast[]> {
    const result: Promise<Found>[] = new Array(points.length);
    const missing = new Map<string, { point: Point; slots: number[] }>();
    points.forEach((p, i) => {
      const key = typicalCacheKey(p, date);
      const hit = store.get(key);
      if (hit && hit.expiresAt > now()) {
        store.delete(key);
        store.set(key, hit);
        result[i] = Promise.resolve(hit);
        return;
      }
      const pending = inFlight.get(key);
      if (pending) {
        result[i] = pending;
        return;
      }
      const entry = missing.get(key) ?? { point: p, slots: [] };
      entry.slots.push(i);
      missing.set(key, entry);
    });
    if (missing.size > 0) {
      const entries = [...missing.entries()];
      const batch = tracked(() => fetchProfiles(entries.map(([, e]) => e.point), date, today, opts.fetchImpl).catch(() => entries.map(() => null)));
      entries.forEach(([key, e], j) => {
        const p = batch
          .then(({ value, refusals }): Found => {
            const found = { value: value[j] ?? null, refusals };
            if (!found.value && refusedByShare(refusals)) return found; // one account's share is used up: not a failure to remember
            store.set(key, { ...found, expiresAt: now() + (found.value && !found.value.thin ? TYPICAL_TTL_MS : TYPICAL_FAILURE_TTL_MS) });
            while (store.size > TYPICAL_CACHE_MAX) store.delete(store.keys().next().value as string);
            return found;
          })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, p);
        for (const slot of e.slots) result[slot] = p;
      });
    }
    const forecasts = result.map((found) =>
      found.then(({ value, refusals }) => ({ value: value ? profileToForecast(value, date) : unmetForecast(refusals.find((r: Refusal) => r.provider === "openmeteo-app")), refusals })),
    );
    return joinLookups(forecasts, points, (rest) => many(rest, date, today));
  }

  return Object.assign(many, { size: () => store.size, clear: () => (store.clear(), inFlight.clear()) });
}

export const sharedTypical = createTypicalLookup();
