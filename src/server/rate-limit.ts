import { HttpError } from "./http-error";

/**
 * Small fixed-window rate limiter, no dependencies.
 *
 * Tradeoff: counters live in this server instance's memory. On serverless each warm instance has its own counters
 * and a cold start resets them, so the effective limit is "per instance" (a determined attacker spread across many
 * instances gets a multiple of it). That is still enough to stop a single client hammering signup/login or the
 * costly upstream-API routes, and it adds no latency and no database writes. A shared (Turso) counter would make
 * the limit exact but costs a write round trip on every guarded request plus a migration; put Vercel's WAF rate
 * limiting in front if exact global limits are ever needed.
 */

type Bucket = { count: number; resetAt: number };
/** One map per policy, so flooding one (say signup from many addresses) cannot push another's counters (login failures) out. */
const maps = new Map<string, Map<string, Bucket>>();
const MAX_BUCKETS = 10_000;
const mapFor = (name: string): Map<string, Bucket> => {
  let m = maps.get(name);
  if (!m) maps.set(name, (m = new Map()));
  return m;
};

const MINUTE = 60_000;

/** name -> allowed hits per window. Keys are scoped by the caller (user id, IP, email). */
export const POLICIES = {
  "signup-ip": { limit: 5, windowMs: 60 * MINUTE, message: "Too many sign-up attempts. Try again later." },
  "signup-email": { limit: 3, windowMs: 60 * MINUTE, message: "Too many sign-up attempts. Try again later." },
  "login-ip": { limit: 30, windowMs: 15 * MINUTE, message: "Too many login attempts. Try again later." },
  /** Counts failed logins only, keyed by email plus hashed client address, so one address's failures never lock the real owner out from another. */
  "login-email-failures": { limit: 8, windowMs: 15 * MINUTE, message: "Too many login attempts. Try again later." },
  /** Failed logins for an email from all addresses. Once over, only addresses that already failed are refused; a clean one still gets in. */
  "login-email-global": { limit: 50, windowMs: 60 * MINUTE, message: "Too many login attempts. Try again later." },
  geocode: { limit: 60, windowMs: MINUTE, message: "Too many searches. Slow down a little." },
  "geocode-retrieve": { limit: 60, windowMs: MINUTE, message: "Too many searches. Slow down a little." },
  locate: { limit: 20, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  "reverse-geocode": { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** The owner creating, listing or revoking invitations, and members leaving or being removed (per account). */
  "invite-write": { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** New email invitations per inviting account per day (an unwanted invitation is shown to its recipient). */
  "invite-email-day": { limit: 20, windowMs: 24 * 60 * MINUTE, message: "You have sent the most email invitations allowed for one day. Try again tomorrow, or send a link." },
  /** Accepting or declining an invitation: per account, and per address for accept (guessing tokens). */
  "invite-accept": { limit: 10, windowMs: MINUTE, message: "Too many attempts. Try again later." },
  "invite-accept-ip": { limit: 20, windowMs: MINUTE, message: "Too many attempts. Try again later." },
  /** The editor of a shared trip asking whether anyone else changed it (GET /api/trips/[id]/version), per account; it polls every 10 s, so 30 a minute leaves room for several tabs. */
  "trip-version": { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** The "who did what" list of a shared trip (GET /api/trips/[id]/activity), per account. */
  "trip-activity": { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** The owner reading the security-event list (GET /api/owner/security-events), per account. */
  "owner-security-events": { limit: 20, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  "trip-write": { limit: 60, windowMs: MINUTE, message: "Too many changes. Slow down a little." },
  /** The owner's share panel asking whether the link has used its daily amounts. */
  "share-status": { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  "photo-read": { limit: 300, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Photo reads per account counted in the database, so a client spread over instances still has one cap (R3-I1). */
  "photo-read-shared": { limit: 150, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Photos served to one account in a day, in units of 100 KB (4000 = 400 MB; every view revalidates with an ETag and a 304 charges no bytes, so ordinary use stays far below). */
  "photo-read-bytes": { limit: 4000, windowMs: 24 * 60 * MINUTE, message: "You have viewed a lot of photos today. Try again tomorrow." },
  suggestions: { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** The same searches counted in the database (suggestions read the 200,000-row place table, so one account must not multiply the per-instance cap). */
  "suggestions-shared": { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  popularity: { limit: 10, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Client usage pings (POST /api/usage/ping), per address. */
  "usage-ping": { limit: 30, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Usage pings per address in a day, whatever pass they carry (a new page load gets a new pass). */
  "usage-ping-day": { limit: 300, windowMs: 24 * 60 * MINUTE, message: "Too many requests from this network today. Try again tomorrow." },
  /** Usage pings per signed-in pass (one page load); the pass lives 12 hours (see usage-pass.ts). */
  "usage-ping-pass": { limit: 40, windowMs: 12 * 60 * MINUTE, message: "Too many requests. Reload the page to continue." },
  /** Moves of a stop (a change of lat or lng) and new stops, counted in the database (hitShared), per account per trip: each one makes every open copy of the trip look the position up again. */
  "stop-move": { limit: 20, windowMs: MINUTE, message: "Too many changes. Slow down a little." },
  /** Map-load pings per signed-in account in a day, whatever the pass or address (the key is a keyed hash of the user id). A real user starts the editor map a few times a day. */
  "usage-ping-user-day": { limit: 30, windowMs: 24 * 60 * MINUTE, message: "Too many map loads reported for this account today. Try again tomorrow." },
  /** Usage pings per anonymous pass (a share page load): a real visitor starts the map once or twice. */
  "usage-ping-pass-anon": { limit: 5, windowMs: 12 * 60 * MINUTE, message: "Too many requests. Reload the page to continue." },
  /** Map-load pings per share link in a day, whatever the pass or address (the key is a keyed hash of the token). Pings past it are still counted; the share page reads it. */
  "usage-ping-token-day": { limit: 100, windowMs: 24 * 60 * MINUTE, message: "Too many requests for this shared trip today. Try again tomorrow." },
  /** Static images (the PDF map) of one share link, apart from its map loads, so using up one never switches off the other. */
  "usage-ping-token-static-day": { limit: 30, windowMs: 24 * 60 * MINUTE, message: "Too many requests. Slow down a little." },
  /** Static images asked for through one account's signed-in passes. */
  "usage-ping-user-static-day": { limit: 20, windowMs: 24 * 60 * MINUTE, message: "Too many requests. Slow down a little." },
  /** App-wide Flickr API calls (all users, key "all"); past it popularity falls back to Commons and place photos skip Flickr. */
  "flickr-app": { limit: 3000, windowMs: 60 * MINUTE, message: "Flickr budget spent." },
  /*
   * App-wide ceilings on the other free services (all users, key "all"), counted only for requests really sent (see
   * provider-limits.ts). Past one, the feature behaves as when the service is down. The terms behind the figures were not
   * checked live.
   */
  /** Open-Meteo's free (non-commercial) API allows 10,000 calls a day and 300,000 a month; one location of one request counts as a call here. */
  "openmeteo-app": { limit: 8000, windowMs: 24 * 60 * MINUTE, message: "Weather limit reached." },
  /**
   * The public Overpass servers are for light use (under 10,000 requests a day on the main one). Counted per search, which
   * can reach the main server twice (a retry), and the opening-hours lookup asks it too.
   */
  "overpass-app": { limit: 4000, windowMs: 24 * 60 * MINUTE, message: "Map data limit reached." },
  /** An NPS developer key allows 1,000 requests an hour. */
  "nps-app": { limit: 800, windowMs: 60 * MINUTE, message: "NPS limit reached." },
  /**
   * One account's share of the three ceilings above (same window), so no single account can use one up for everyone:
   * half of the two daily ones, so that ordinary use of one account (large trips, many searches) stays under it, and a
   * fifth of the hourly NPS one.
   */
  "openmeteo-user": { limit: 4000, windowMs: 24 * 60 * MINUTE, message: "Weather limit reached." },
  "overpass-user": { limit: 2000, windowMs: 24 * 60 * MINUTE, message: "Map data limit reached." },
  "nps-user": { limit: 160, windowMs: 60 * MINUTE, message: "NPS limit reached." },
  hike: { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Parking-lot lookups for stops (POST /api/stops/[id]/access); apart from `hike` so resolving a whole trip on open cannot starve the hike lines. */
  access: { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  weather: { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  "weather-batch": { limit: 20, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Wrong current-password proofs (password change, account delete) per account. Its own map, so a flood of junk login emails cannot fill it; not fail-closed. */
  "password-proof": { limit: 8, windowMs: 15 * MINUTE, message: "Too many attempts. Try again later, or use Sign out everywhere (Settings, Account) to end all sessions, including any you do not recognise." },
  "password-change": { limit: 5, windowMs: 15 * MINUTE, message: "Too many attempts. Try again later." },
  "account-delete": { limit: 5, windowMs: 15 * MINUTE, message: "Too many attempts. Try again later." },
  /** Route lookups made by anonymous visitors of one owner's share links, across all of them. */
  "share-directions": { limit: 120, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  /** Renders of the public /s/[token] page, per client address (enforced in src/proxy.ts). Generous: only stops a flood. */
  "share-view": { limit: 300, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  directions: { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  optimize: { limit: 10, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
  "photo-upload": { limit: 20, windowMs: 10 * MINUTE, message: "Too many uploads. Try again in a few minutes." },
  "place-photo": { limit: 60, windowMs: MINUTE, message: "Too many requests. Slow down a little." },
} as const;
export type PolicyName = keyof typeof POLICIES;

/** Tests set RATE_LIMIT_DISABLED=1 (never honoured in production). */
export function disabled(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.RATE_LIMIT_DISABLED === "1";
}

function sweep(buckets: Map<string, Bucket>, now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
}

/** Auth-sensitive policies fail closed when their map is full of live keys; the rest fail open. */
const FAIL_CLOSED: ReadonlySet<PolicyName> = new Set<PolicyName>([
  "login-email-failures",
  "login-ip",
  "signup-ip",
  "signup-email",
  "account-delete",
]);

/** True when a new key cannot be tracked because a fail-closed policy's map is full of live keys. */
function untrackable(name: PolicyName, key: string, now: number): boolean {
  if (!FAIL_CLOSED.has(name)) return false;
  const buckets = mapFor(name);
  const existing = buckets.get(key);
  if (existing && existing.resetAt > now) return false;
  sweep(buckets, now);
  return buckets.size >= MAX_BUCKETS;
}

const fullMapResult = (name: PolicyName): LimitResult => ({ ok: false, retryAfter: Math.ceil(POLICIES[name].windowMs / 1000) });

function slot(name: PolicyName, key: string, now: number): Bucket {
  const buckets = mapFor(name);
  const existing = buckets.get(key);
  if (existing && existing.resetAt > now) return existing;
  sweep(buckets, now);
  const fresh = { count: 0, resetAt: now + POLICIES[name].windowMs };
  // Full of live entries (an attack with many distinct keys): never evict them. The new key is counted for this one
  // request only, so existing keys keep their counters and the map cannot grow without bound.
  if (buckets.size < MAX_BUCKETS) buckets.set(key, fresh);
  return fresh;
}

export type LimitResult = { ok: true } | { ok: false; retryAfter: number };

const retryAfterSeconds = (b: Bucket, now: number): number => Math.max(1, Math.ceil((b.resetAt - now) / 1000));

function result(name: PolicyName, b: Bucket, now: number): LimitResult {
  return b.count <= POLICIES[name].limit ? { ok: true } : { ok: false, retryAfter: retryAfterSeconds(b, now) };
}

/** Counts one hit (or `units` at once) and reports whether it is still within the limit. */
export function hit(name: PolicyName, key: string, now = Date.now(), units = 1): LimitResult {
  if (disabled()) return { ok: true };
  if (untrackable(name, key, now)) return fullMapResult(name);
  const b = slot(name, key, now);
  b.count += units;
  return result(name, b, now);
}

/** Whether the next hit would be allowed, without counting it. */
export function isBlocked(name: PolicyName, key: string, now = Date.now()): LimitResult {
  if (disabled()) return { ok: true };
  // Read-only: looking up a key must not create a bucket (an attacker submitting endless emails would fill the map).
  const b = mapFor(name).get(key);
  if (!b || b.resetAt <= now) return untrackable(name, key, now) ? fullMapResult(name) : { ok: true };
  return b.count >= POLICIES[name].limit ? { ok: false, retryAfter: retryAfterSeconds(b, now) } : { ok: true };
}

/** Hits counted in the current window, without counting one. */
export function peek(name: PolicyName, key: string, now = Date.now()): number {
  const b = mapFor(name).get(key);
  return b && b.resetAt > now ? b.count : 0;
}

/** Takes back one counted hit (never below zero), for a hit that turned out not to count against the caller. */
export function unhit(name: PolicyName, key: string, now = Date.now()): void {
  const b = mapFor(name).get(key);
  if (b && b.resetAt > now && b.count > 0) b.count -= 1;
}

export function resetLimit(name: PolicyName, key: string): void {
  mapFor(name).delete(key);
}

export function clearAllLimits(): void {
  maps.clear();
}

/** Counts a hit and throws a 429 (with Retry-After) when over the limit. */
export function enforceLimit(name: PolicyName, key: string, now = Date.now()): void {
  const r = hit(name, key, now);
  if (!r.ok) throw new HttpError(429, POLICIES[name].message, r.retryAfter);
}

/** True where a proxy we trust sets the forwarding headers (Vercel, or TRUST_PROXY_HEADERS=1). */
export function isBehindTrustedProxy(): boolean {
  return Boolean(process.env.VERCEL) || process.env.TRUST_PROXY_HEADERS === "1";
}

/**
 * Client address for per-IP limits. Client-supplied headers are only believed where a trusted proxy sets them:
 * - on Vercel (VERCEL is set): x-vercel-forwarded-for, else the LAST x-forwarded-for entry (the one Vercel appends);
 * - elsewhere only with TRUST_PROXY_HEADERS=1: the x-forwarded-for entry TRUSTED_PROXY_DEPTH (default 1) from the right;
 * - otherwise every address header is ignored and all clients share one key (limits then apply to everyone together).
 * x-real-ip and the first x-forwarded-for entry are never used: a client can write both.
 */
export function clientIp(headers: Headers): string {
  const entries = () => (headers.get("x-forwarded-for") ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  let raw: string | undefined;
  if (process.env.VERCEL) {
    raw = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || entries().at(-1);
  } else if (process.env.TRUST_PROXY_HEADERS === "1") {
    const depth = Math.max(1, Math.floor(Number(process.env.TRUSTED_PROXY_DEPTH)) || 1);
    const list = entries();
    raw = list.length >= depth ? list[list.length - depth] : undefined;
  }
  if (!raw && !warnedNoProxy() && process.env.NODE_ENV === "production" && !process.env.VERCEL && process.env.TRUST_PROXY_HEADERS !== "1") {
    markWarnedNoProxy();
    console.warn("[rate-limit] No trusted proxy configured: every client shares one address key. Set TRUST_PROXY_HEADERS=1 (and TRUSTED_PROXY_DEPTH) when running behind a proxy.");
  }
  return raw ? ipKey(raw) : "unknown";
}

// The proxy and the route handlers are separate bundles that each load this module, so the flag lives on globalThis.
const WARNED_KEY = "__rtppWarnedNoProxy";
const warnedNoProxy = (): boolean => (globalThis as Record<string, unknown>)[WARNED_KEY] === true;
const markWarnedNoProxy = (): void => {
  (globalThis as Record<string, unknown>)[WARNED_KEY] = true;
};

/** A plain IPv4 without leading zeros per octet (07.7.7.16 and 7.7.7.16 are the same client); anything else as is. */
function normalizeDotted(ip: string): string {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return ip;
  const o = m.slice(1).map((x) => Number.parseInt(x, 10));
  return o.every((n) => n <= 255) ? o.join(".") : ip;
}

/** IPv4 as is. IPv6 collapses to its /64, because one customer controls a whole /64 and could otherwise rotate addresses past every per-IP limit. */
export function ipKey(raw: string): string {
  let text0 = raw.trim();
  // [::1]:443 and [::1] -> ::1; 1.2.3.4:5678 -> 1.2.3.4 (a port is never part of the client's identity).
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text0);
  if (bracketed) text0 = bracketed[1]!;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(text0)) text0 = text0.slice(0, text0.lastIndexOf(":"));
  const ip = normalizeDotted(text0.split("%")[0]!); // drop a zone id (fe80::1%eth0)
  if (!ip.includes(":")) return ip;
  let text = ip;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const prefix = dotted[1]!;
    const o = dotted.slice(2).map(Number);
    if (o.some((n) => n > 255)) return ip;
    if (/^(::ffff:|64:ff9b::)$/i.test(prefix)) return o.join(".");
    text = `${prefix}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const [head, tail = ""] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = text.includes("::") ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  if (groups.length !== 8) return ip;
  // IPv4-mapped / NAT64 in hex form: key on the embedded IPv4 address.
  const n = groups.map((g) => parseInt(g, 16));
  const embedded = `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`;
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return embedded;
  if (n[0] === 0x64 && n[1] === 0xff9b && n.slice(2, 6).every((x) => x === 0)) return embedded;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
