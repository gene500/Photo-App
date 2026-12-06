import { AsyncLocalStorage } from "node:async_hooks";
import type { WeatherForecast } from "@/lib/types";
import { HttpError } from "./http-error";
import { isOwner } from "./budget";
import { POLICIES, type PolicyName } from "./rate-limit";
import { takeShared } from "./shared-limit";

/**
 * The app-wide ceilings on the free services, and each account's share of them. A request is made "for" an account with
 * `forProviderUser`; the lookups below it charge that account without passing it around. Caches shared between accounts
 * run each upstream lookup in `tracked`, so they can tell whose limit refused it.
 */

type Provider = "openmeteo-app" | "overpass-app" | "nps-app";
const SHARE = { "openmeteo-app": "openmeteo-user", "overpass-app": "overpass-user", "nps-app": "nps-user" } as const;
const SERVICE = { "openmeteo-app": "weather", "overpass-app": "map data", "nps-app": "park" } as const;

/** `share`: this account's part is used up; `app`: the ceiling for everyone is; `unavailable`: the count could not be read. */
export type Refusal = { provider: Provider; cause: "share" | "app" | "unavailable"; userId?: string; retryAfter: number };
export type Outcome<T> = { value: T; refusals: Refusal[] };

type Scope = { userId?: string; refusals: Map<Provider, Refusal> };
const scopes = new AsyncLocalStorage<Scope>();

export const forProviderUser = <T>(userId: string, work: () => T): T => scopes.run({ userId, refusals: new Map() }, work);
/** The account the current work is being done for, if any. */
export const providerAsker = (): string | undefined => scopes.getStore()?.userId;
/** Why this service refused the current work, if it did. */
export const refusalFor = (provider: Provider): Refusal | undefined => scopes.getStore()?.refusals.get(provider);

/** Runs one lookup on its own record of refusals, so that other lookups of the same request do not see them. */
export async function tracked<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  const scope: Scope = { userId: providerAsker(), refusals: new Map() };
  const value = await scopes.run(scope, work);
  return { value, refusals: [...scope.refusals.values()] };
}

/** One account's used-up share is not a failure to remember: other accounts are served from the same caches. */
export const refusedByShare = (refusals: Refusal[]): boolean => refusals.some((r) => r.cause === "share");
/** A reached limit is not an answer about the places asked for, so a cache that can say why does not keep it. */
export const refusedByLimit = (refusals: Refusal[]): boolean => refusals.some((r) => r.cause !== "unavailable");
/** Refused by the share of an account other than the one asking now: the asker should make the lookup themselves. */
export const isForeignRefusal = (r: Refusal): boolean => r.cause === "share" && r.userId !== providerAsker();

/** Marks the current work as refused too, so that whoever started it can say why. */
export function inheritRefusals(refusals: Refusal[]): void {
  const scope = scopes.getStore();
  for (const r of refusals) scope?.refusals.set(r.provider, r);
}

/** Waits for a lookup that may have been started by someone else; if their share refused it, `again` asks for ourselves. */
export async function joinLookup<T>(pending: Promise<Outcome<T>>, again: () => Promise<T>): Promise<T> {
  const { value, refusals } = await pending;
  if (refusals.some(isForeignRefusal)) return again();
  inheritRefusals(refusals);
  return value;
}

/** `joinLookup` for several lookups at once: those another account's share refused are asked again together. */
export async function joinLookups<T, I>(pending: Promise<Outcome<T>>[], items: I[], again: (items: I[]) => Promise<T[]>): Promise<T[]> {
  const done = await Promise.all(pending);
  const redo: number[] = [];
  done.forEach((o, i) => (o.refusals.some(isForeignRefusal) ? redo.push(i) : inheritRefusals(o.refusals)));
  const values = done.map((o) => o.value);
  if (redo.length) (await again(redo.map((i) => items[i]!))).forEach((v, j) => (values[redo[j]!] = v));
  return values;
}

/**
 * One call (or `units` calls: Open-Meteo counts one per location) to a free service with an app-wide limit; false when it
 * must not be made. All users together are counted in the database, and each account has a share of that. Both are taken
 * together or not at all, so a refused request costs nobody anything. Cached answers never get here. Refused when the
 * count cannot be reached (fail closed). The owner has no share; the app's ceiling holds for them too.
 */
export async function providerCallAllowed(name: Provider, units = 1): Promise<boolean> {
  const scope = scopes.getStore();
  const userId = scope?.userId;
  const share = userId && !(await isOwner(userId).catch(() => false)) ? [{ name: SHARE[name], key: userId }] : [];
  const r = await takeShared([...share, { name, key: "all" }], units);
  if (r.ok) return true;
  const cause = "unavailable" in r ? "unavailable" : r.refusedBy === name ? "app" : "share";
  scope?.refusals.set(name, { provider: name, cause, userId, retryAfter: r.retryAfter });
  return false;
}

const about = (seconds: number): string => {
  if (seconds < 3600) return "within an hour";
  const hours = Math.ceil(seconds / 3600);
  return `in about ${hours} ${hours === 1 ? "hour" : "hours"}`;
};

/** What to tell the user about a reached limit; `paused` names what stops working ("new suggestions are"). */
function limitMessage(r: Refusal, paused: string): string {
  const service = SERVICE[r.provider];
  const policy: PolicyName = r.cause === "share" ? SHARE[r.provider] : r.provider;
  const period = POLICIES[policy].windowMs < 24 * 3600_000 ? "hourly" : "daily";
  const why = r.cause === "share" ? `You've used your ${period} share of the free ${service} service, so ${paused} paused for you.` : `The free ${service} service has reached the app's ${period} limit, so ${paused} paused for everyone.`;
  return `${why} Try again ${about(r.retryAfter)}.`;
}

/** The weather answer when no forecast could be had: it says so when a limit is the cause. */
export function unmetForecast(r: Refusal | undefined): WeatherForecast {
  return r && r.cause !== "unavailable" ? { available: false, reason: "limit", by: r.cause === "share" ? "account" : "app" } : { available: false, reason: "unavailable" };
}

export const TRAIL_LOOKUPS_PAUSED = "some trail and parking lookups are";

/** The `reason` of the 429 for a reached limit, which the client shows to the user. */
const PROVIDER_LIMIT_REASON = "provider-limit";

/** The 429 for a reached limit, or null when the refusal was not a limit (the count could not be read). */
export function limitError(r: Refusal | undefined, paused: string): HttpError | null {
  return r && r.cause !== "unavailable" ? new HttpError(429, limitMessage(r, paused), r.retryAfter, PROVIDER_LIMIT_REASON, r.cause !== "share") : null;
}
