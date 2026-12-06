import { AsyncLocalStorage } from "node:async_hooks";
import { after } from "next/server";
import { ZodError } from "zod";
import { formatZodError } from "@/lib/validation";
import { HttpError } from "./http-error";
import { getCurrentUserId } from "./session";
import { clientIp, ipKey, isBehindTrustedProxy } from "./rate-limit";
import { countBurst, recordSecurityEvent } from "./security-events";

/** 429s one account may collect in an hour before the owner is told. */
export const RATE_LIMIT_BURST = 20;

export { HttpError };

export function jsonError(status: number, message: string, retryAfter?: number, reason?: string): Response {
  return Response.json(
    { error: message, ...(reason ? { reason } : {}) },
    { status, headers: retryAfter === undefined ? undefined : { "Retry-After": String(retryAfter) } },
  );
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Refuses a request the browser itself marks as coming from another site, or a sibling of this one. */
export function refuseCrossSite(req: Request): void {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") throw new HttpError(403, "Cross-site request refused");
}

/**
 * Cross-site request guard for state-changing routes, on top of SameSite cookies. Browsers always send
 * Sec-Fetch-Site (and Origin on cross-origin POSTs); a request that says it came from another site is refused.
 * Requests with neither header (curl, server-to-server, tests) carry no ambient browser cookies, so they pass. That is by
 * design: browsers always send one of them, and the session cookie is SameSite=Lax as a second layer.
 * X-Forwarded-Host is only believed behind a trusted proxy (the same condition clientIp uses); otherwise a client could
 * name any host in it.
 */
export function assertSameOrigin(req: Request): void {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return;
  refuseCrossSite(req);
  const origin = req.headers.get("origin");
  if (origin === null) return;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new HttpError(403, "Cross-site request refused"); // includes the literal "null" origin
  }
  const hosts = new Set<string>([new URL(req.url).host]);
  const hostHeaders = [req.headers.get("host"), ...(isBehindTrustedProxy() ? [req.headers.get("x-forwarded-host")] : [])];
  for (const h of hostHeaders) if (h) hosts.add(h.split(",")[0]!.trim());
  if (!hosts.has(originHost)) throw new HttpError(403, "Cross-site request refused");
}

/** Prisma errors can carry query text and parameters (user data), so log only the error name and message for them; the stack for everything else. */
export function logUnexpected(e: unknown): void {
  if (!(e instanceof Error)) {
    console.error("Unexpected non-Error thrown:", typeof e);
    return;
  }
  const prismaLike = /^Prisma/.test(e.name) || /^Prisma/.test(e.constructor?.name ?? "") || "clientVersion" in e;
  if (prismaLike) {
    // Messages from Prisma can embed the failing query; keep only the first line.
    console.error(`${e.name}: ${e.message.split("\n").find((l) => l.trim()) ?? ""}`);
    return;
  }
  console.error(`${e.name}: ${e.message}`, e.stack);
}

/** API responses are per-user: unless a route chose its own caching, keep them out of shared caches. */
function withNoStore(res: Response): Response {
  try {
    if (!res.headers.has("Cache-Control")) res.headers.set("Cache-Control", "private, no-store");
  } catch {
    // Immutable headers (a proxied response): leave it as is.
  }
  return res;
}

/** What one request has learned about who is signed in, so a refusal does not read the session a second time. */
const requestUser = new AsyncLocalStorage<{ userId?: string }>();

/** Runs `work` in the background; inside a request Next keeps it alive until it ends, outside one (a script, a test) it just runs. */
function inBackground(work: () => Promise<void>): void {
  const p = work().catch(() => undefined);
  try {
    after(() => p);
  } catch {
    // Not inside a request.
  }
}

/**
 * Counts a 429 that was one account's own limit (not an app-wide ceiling) toward the "limited 20 times in an hour" note.
 * A handler that already knew the account (requireUserId) is counted per account with no further session read. Otherwise
 * the refusals are counted per connection in memory, and the session is read only once, when that count reaches the limit.
 */
function noteRateLimited(e: HttpError, req: Request | undefined, store: { userId?: string }): void {
  if (e.appWide) return;
  const known = store.userId;
  if (known) {
    if (countBurst("rate-limited", known, RATE_LIMIT_BURST)) inBackground(() => recordSecurityEvent("rate_limit_burst", { userId: known }));
    return;
  }
  const conn = req ? ipKey(clientIp(req.headers)) : "none";
  if (!countBurst("rate-limited-conn", conn, RATE_LIMIT_BURST)) return;
  inBackground(async () => {
    const userId = await getCurrentUserId();
    if (userId) await recordSecurityEvent("rate_limit_burst", { userId });
  });
}

/** Wraps a route handler so thrown errors become safe JSON responses. */
export function handle<A extends unknown[]>(
  fn: (...args: A) => Promise<Response>,
): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    const store: { userId?: string } = {}; // created outside run() so the catch below can read what requireUserId stored in it
    try {
      if (args[0] instanceof Request) assertSameOrigin(args[0]);
      return withNoStore(await requestUser.run(store, () => fn(...args)));
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) noteRateLimited(e, args[0] instanceof Request ? args[0] : undefined, store);
      if (e instanceof HttpError) return withNoStore(jsonError(e.status, e.message, e.retryAfter, e.reason));
      if (e instanceof ZodError) return withNoStore(jsonError(400, formatZodError(e)));
      logUnexpected(e);
      return withNoStore(jsonError(500, "Something went wrong"));
    }
  };
}

export async function requireUserId(): Promise<string> {
  const userId = await getCurrentUserId();
  if (!userId) throw new HttpError(401, "Not signed in");
  const store = requestUser.getStore();
  if (store) store.userId = userId;
  return userId;
}

const MAX_JSON_BYTES = 1024 * 1024;

/**
 * Reads the request body with a hard size cap: a declared Content-Length over the cap is refused before any
 * byte is read, and a body that lies about (or omits) its length is cut off as soon as it exceeds the cap.
 */
export async function readBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => new HttpError(413, "Request body is too large");
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: on a cloned request (tee) the cancel only settles once the other branch is cancelled too.
      void reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** `application/json` or a structured-syntax type such as `application/vnd.api+json`, parameters (charset) ignored. */
const JSON_MEDIA_TYPE = /^application\/(?:[a-z0-9.!#$&^_-]+\+)?json$/i;

export async function readJson(req: Request, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  // Checked before any body is read. Every browser call in the app sends application/json, so this refuses nothing legitimate;
  // it keeps a cross-site "simple" request (text/plain, a form) from ever being parsed as JSON, on top of the same-origin check.
  if (!JSON_MEDIA_TYPE.test((req.headers.get("content-type") ?? "").split(";")[0]!.trim())) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const bytes = await readBodyBytes(req, maxBytes);
  try {
    // fatal: a body that is not valid UTF-8 is refused instead of being stored with U+FFFD replacement characters.
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

/** Route deadlines (ms): the client gives up after its timeout for that route (20 s; 60 s for suggestions), so no route may take longer than these to answer or fail. */
export const DEADLINE_FAST_MS = 12_000;
export const DEADLINE_SUGGESTIONS_MS = 25_000;

/**
 * Settles with `work` or, once `ms` have passed, with `onTimeout()` (which returns a value or throws).
 * Several sequential upstream timeouts can add up past the client's limit; this caps the total.
 * The abandoned work keeps its own per-call timeouts and is simply not waited for.
 */
export async function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(onTimeout()); } catch (e) { reject(e); }
    }, ms);
  });
  work.catch(() => undefined); // an abandoned rejection must not surface as unhandled
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
