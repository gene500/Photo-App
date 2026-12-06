import { createHash } from "node:crypto";
import { isFakeExternal } from "./fake";

/**
 * Have I Been Pwned "range" lookup (k-anonymity): the password is hashed with SHA-1 here, only the first five hex
 * characters of the hash leave the server, and the remaining 35 are compared locally. The password and the full hash are
 * never sent, logged or stored. Checked only when a password is created or changed, never at sign-in.
 * Fails open: a slow, down or odd answer allows the password (and is not cached).
 */

export const BREACHED_PASSWORD_MESSAGE = "This password has appeared in known data breaches. Please choose a different one.";
/** Fake mode (EXTERNAL_APIS_FAKE=1) makes no network call; only this exact password counts as breached. */
export const FAKE_BREACHED_PASSWORD = "breached-password-for-tests";

// Fixed host; nothing about the account is sent.
const API = "https://api.pwnedpasswords.com/range/";
const TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 500;
/** A padded answer is about 40 KB; anything near this is not the service. */
const MAX_BYTES = 512 * 1024;
const USER_AGENT = "photo-op-planner";

const tooLarge = () => new Error("Password check response too large");

async function readTextCapped(res: Response): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) {
    const t = await res.text();
    if (t.length > MAX_BYTES) throw tooLarge();
    return t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The 35-character suffixes listed with a real count (padded rows have count 0), upper case. */
function parseRange(body: string): Set<string> {
  const found = new Set<string>();
  let rows = 0;
  for (const line of body.split("\n")) {
    const row = line.trim();
    if (!row) continue;
    const m = /^([0-9A-Fa-f]{35}):(\d{1,15})$/.exec(row);
    if (!m) throw new Error("Password check answer not understood");
    rows++;
    if (Number(m[2]) > 0) found.add(m[1]!.toUpperCase());
  }
  if (rows === 0) throw new Error("Password check answer was empty");
  return found;
}

export function createPwnedClient(
  opts: { fetchImpl?: typeof fetch; now?: () => number; fake?: () => boolean; maxEntries?: number } = {},
) {
  const now = opts.now ?? Date.now;
  const fake = opts.fake ?? isFakeExternal;
  const maxEntries = opts.maxEntries ?? CACHE_MAX_ENTRIES;
  const cache = new Map<string, { suffixes: Set<string>; expiresAt: number }>();

  async function fetchRange(prefix: string): Promise<Set<string>> {
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await doFetch(`${API}${prefix}`, {
      method: "GET",
      headers: { "User-Agent": USER_AGENT, "Add-Padding": "true" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(`Password check ${res.status}`);
    }
    return parseRange(await readTextCapped(res));
  }

  /** True only when the password is listed in known breaches. Any failure answers false (fail open). */
  async function isPwned(password: string): Promise<boolean> {
    if (fake()) return password === FAKE_BREACHED_PASSWORD;
    try {
      const hash = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
      const prefix = hash.slice(0, 5);
      const suffix = hash.slice(5);
      const t = now();
      let hit = cache.get(prefix);
      if (hit && hit.expiresAt <= t) {
        cache.delete(prefix);
        hit = undefined;
      }
      if (!hit) {
        hit = { suffixes: await fetchRange(prefix), expiresAt: now() + CACHE_TTL_MS };
        cache.set(prefix, hit);
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
      }
      return hit.suffixes.has(suffix);
    } catch (e) {
      // Name only the kind of failure: the message could in principle echo a URL, which carries part of a hash.
      console.error(`Password breach check unavailable (${e instanceof Error ? e.name : "error"}); allowing the password`);
      return false;
    }
  }

  return { isPwned };
}

const shared = createPwnedClient();
export const isBreachedPassword = (password: string): Promise<boolean> => shared.isPwned(password);
