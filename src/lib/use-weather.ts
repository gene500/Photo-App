"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { getSunWindows, solarDateAt } from "./best-time";
import { forecastInstant } from "./light-windows";
import type { LightPref, WeatherForecast } from "./types";
import { describeTypical, describeWeather, formatTemp, FORECAST_UNAVAILABLE_TEXT, inForecastRange, inTypicalRange, lightQuality, lightWarning, summarizeAt, type LightQuality, type WeatherLabel } from "./weather";
import { useSettings } from "@/components/settings/SettingsProvider";
import { loadForecast, loadForecastBatch } from "./weather-cache";

/**
 * `text` is the short temperature ("18°C", "Typical 18°C", or "" when unknown); `sky` picks the icon drawn beside it
 * (absent for "Forecast not available yet"); `label` is the same in words (tooltip and screen readers).
 */
export type WeatherLine = { text: string; sky?: WeatherLabel; label?: string; quality: LightQuality | null; warning?: string };
type Unit = "km" | "mi";

const LIMIT_TEXT = "Weather paused: daily limit";
const LIMIT_LABELS = {
  account: "You've used your daily share of the free weather service. Weather comes back within 24 hours.",
  app: "The free weather service has reached the app's daily limit. Weather comes back within 24 hours.",
};

/** The pure part: the hint text for an instant given the day's forecast (null = say nothing). */
export function weatherLine(forecast: WeatherForecast | null, pref: LightPref, at: Date, unit: Unit = "km"): WeatherLine | null {
  if (!forecast) return null;
  if (!forecast.available) {
    if (forecast.reason === "limit") return { text: LIMIT_TEXT, label: LIMIT_LABELS[forecast.by], quality: null };
    return forecast.reason === "out_of_range" ? { text: FORECAST_UNAVAILABLE_TEXT, quality: null } : null;
  }
  const w = summarizeAt(forecast, at.toISOString());
  if (!w) return null;
  const temp = formatTemp(w.tempC, unit) ?? "";
  const typical = forecast.typical === true;
  const warning = lightWarning(pref, w, typical);
  const line: WeatherLine = typical
    ? { text: `Typical ${temp}`.trim(), sky: w.label, label: describeTypical(w).replace(/^./, (c) => c.toUpperCase()), quality: lightQuality(pref, w) }
    : { text: temp, sky: w.label, label: describeWeather(w), quality: lightQuality(pref, w) };
  return warning ? { ...line, warning } : line;
}

/**
 * Where and when a stop's weather is read: the forecast instant (middle of the preferred light window), its solar
 * date at the stop, and whether that date is inside the forecast or typical-weather range. null with no arrival.
 */
export function forecastTarget(lat: number, lng: number, arrival: Date | null, pref: LightPref, today: string): { atMs: number; date: string; inRange: boolean } | null {
  if (!arrival) return null;
  const atMs = forecastInstant(pref, lat, lng, arrival).getTime();
  const date = solarDateAt(new Date(atMs), lng);
  return { atMs, date, inRange: inForecastRange(date, today) || inTypicalRange(date, today) };
}

/**
 * Lazily fetched weather for a stop: read at the middle of its preferred light window (see forecastInstant), or at
 * `arrival` itself when the preference is "any" or the sun gives no window. null while loading, when there is
 * no arrival, or when the lookup failed: weather is decorative and never blocks the UI. Dates outside the forecast
 * horizon answer "Forecast not available yet" without a request.
 */
export function useWeatherLine(lat: number, lng: number, arrival: Date | null, pref: LightPref = "any"): WeatherLine | null {
  const unit = useSettings().settings.distanceUnit;
  const today = new Date().toISOString().slice(0, 10);
  const target = forecastTarget(lat, lng, arrival, pref, today);
  const atMs = target?.atMs ?? null;
  const date = target?.date ?? null;
  const inRange = target?.inRange ?? false;
  const key = date === null ? null : `${lat.toFixed(2)},${lng.toFixed(2)}|${date}`;
  const [loaded, setLoaded] = useState<{ key: string; forecast: WeatherForecast | null } | null>(null);
  useEffect(() => {
    if (key === null || date === null || !inRange) return;
    let current = true;
    void loadForecast(lat, lng, date).then((forecast) => {
      if (current) setLoaded({ key, forecast });
    });
    return () => {
      current = false;
    };
  }, [key, date, inRange, lat, lng]);
  if (atMs === null || key === null) return null;
  if (date !== null && !inRange) {
    // Too far ahead is "not yet"; a day already gone has no forecast to wait for, so say nothing.
    return date > today ? { text: FORECAST_UNAVAILABLE_TEXT, quality: null } : null;
  }
  return loaded?.key === key ? weatherLine(loaded.forecast, pref, new Date(atMs), unit) : null;
}

/** Suggestion weather is requested for this many places at a time, from the top of the list down. */
const SUGGESTION_WEATHER_GROUP = 10;
/** Groups requested at once (a full 40-place list is 4 requests; the batch endpoint allows 20 a minute and 10 places each). */
const SUGGESTION_WEATHER_PARALLEL = 2;

type Spot = { osmId: string; lat: number; lng: number };

/**
 * Weather lines for suggestion cards, read at the middle of each place's golden hour on the trip date. Everything is
 * fetched in batches and only while `enabled`, which the editor turns on once the suggestions themselves (and their
 * popularity ranking) have finished loading: weather is the last thing fetched.
 */
export function useSuggestionWeather(spots: readonly Spot[], plannedDate: string | null, enabled: boolean): ReadonlyMap<string, WeatherLine> {
  const unit = useSettings().settings.distanceUnit;
  const today = new Date().toISOString().slice(0, 10);
  const targets = useMemo(() => {
    const out = new Map<string, { at: Date; date: string; spot: Spot }>();
    if (plannedDate === null) return out;
    for (const spot of spots) {
      const golden = getSunWindows(spot.lat, spot.lng, plannedDate).goldenHour;
      if (!(golden instanceof Date) || Number.isNaN(golden.getTime())) continue;
      const at = forecastInstant("golden", spot.lat, spot.lng, golden);
      const date = solarDateAt(at, spot.lng);
      if (inForecastRange(date, today) || inTypicalRange(date, today)) out.set(spot.osmId, { at, date, spot });
    }
    return out;
  }, [spots, plannedDate, today]);
  const [forecasts, setForecasts] = useState<ReadonlyMap<string, WeatherForecast | null>>(new Map());
  const requested = useRef(new Set<string>());
  useEffect(() => {
    if (!enabled) return;
    // In list order (best first), five at a time, one batch after another so the top cards fill in first.
    const pending: { fkey: string; date: string; spot: Spot }[] = [];
    for (const t of targets.values()) {
      const fkey = `${t.spot.lat.toFixed(2)},${t.spot.lng.toFixed(2)}|${t.date}`;
      if (!requested.current.has(fkey) && !pending.some((p) => p.fkey === fkey)) pending.push({ fkey, date: t.date, spot: t.spot });
    }
    let cancelled = false;
    const groups: typeof pending[] = [];
    for (let i = 0; i < pending.length; i += SUGGESTION_WEATHER_GROUP) groups.push(pending.slice(i, i + SUGGESTION_WEATHER_GROUP));
    const loadGroup = async (group: typeof pending) => {
      for (const date of new Set(group.map((g) => g.date))) {
        if (cancelled) return;
        const part = group.filter((g) => g.date === date);
        for (const g of part) requested.current.add(g.fkey);
        const list = await loadForecastBatch(part.map((g) => g.spot), date);
        // A failed answer is not final: forget it so the next change to the list asks again.
        part.forEach((g, j) => {
          const f = list[j];
          if (!f || (!f.available && f.reason !== "out_of_range")) requested.current.delete(g.fkey);
        });
        // Results are keyed by place and date, so they stay right even if the list changed meanwhile: keep them.
        setForecasts((prev) => {
          const next = new Map(prev);
          part.forEach((g, j) => next.set(g.fkey, list[j] ?? null));
          return next;
        });
      }
    };
    // Groups start strictly top-down, but SUGGESTION_WEATHER_PARALLEL of them are in flight, so one slow answer does not stall the rest.
    let nextGroup = 0;
    const worker = async () => {
      while (!cancelled && nextGroup < groups.length) await loadGroup(groups[nextGroup++]);
    };
    for (let w = 0; w < SUGGESTION_WEATHER_PARALLEL; w++) void worker();
    return () => {
      cancelled = true;
    };
  }, [targets, enabled]);
  return useMemo(() => {
    const lines = new Map<string, WeatherLine>();
    for (const [id, t] of targets) {
      const forecast = forecasts.get(`${t.spot.lat.toFixed(2)},${t.spot.lng.toFixed(2)}|${t.date}`);
      const line = forecast ? weatherLine(forecast, "golden", t.at, unit) : null;
      // "Not available yet" is left off the cards; a reached limit is said on them.
      if (line && forecast && (forecast.available || forecast.reason === "limit")) lines.set(id, line);
    }
    return lines;
  }, [targets, forecasts, unit]);
}
