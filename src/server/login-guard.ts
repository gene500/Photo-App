import { isBadCallbackUrl } from "./callback-url";
import { assertSameOrigin, HttpError, jsonError, readBodyBytes } from "./http";
import { clientIp, POLICIES } from "./rate-limit";
import { hitShared, isBlockedShared, releaseShared } from "./shared-limit";
import { loginRefused, RATE_LIMITED } from "./auth";
import { prisma } from "./db";
import { recordSecurityEvent } from "./security-events";

/** The auth forms are a few short fields; anything bigger is refused before NextAuth buffers it. */
const MAX_AUTH_BODY_BYTES = 16 * 1024;

/**
 * The path as NextAuth sees it: percent-decoded, lowercased, dot and empty segments resolved. Lowercasing and a single
 * decode are deliberately broader than NextAuth's own matching, so over-matching only throttles more, never less.
 */
function decodedSegments(pathname: string): string[] {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Malformed escapes: match on the raw path, which still catches the plain spelling.
  }
  const out: string[] = [];
  for (const seg of path.toLowerCase().split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out;
}

/** `params.nextauth` from the route: the segments NextAuth itself acts on (action first, then provider). */
type AuthSegments = readonly string[] | undefined;

/**
 * Every reading of which auth action a request is for. NextAuth picks it from the route parameters, which can differ
 * from the URL: a `/_next/data/….json` address keeps its own path, and encoded slashes are part of one parameter to
 * NextAuth but split the path once decoded. The route parameters and the URL are both read and either one is enough,
 * because over-matching only refuses or throttles more. Anything after the second segment is ignored, as NextAuth does.
 */
function authViews(pathname: string, segments: AuthSegments): string[][] {
  const views = segments ? [segments.map((seg) => seg.toLowerCase())] : [];
  const segs = decodedSegments(pathname);
  const at = segs.findIndex((seg, i) => seg === "api" && segs[i + 1] === "auth");
  if (at >= 0) views.push(segs.slice(at + 2));
  return views;
}

const isCredentialsCallback = (views: string[][]) =>
  views.some(([action, provider]) => action === "callback" && provider === "credentials");

/**
 * GET requests NextAuth cannot answer well here: the credentials callback is POST-only (NextAuth answers a GET with a plain-text
 * 500), and its built-in sign-out and verify-request pages are HTML that the API's locked-down CSP would show unstyled (the app
 * signs out with a POST and uses its own pages). Returns the response to send instead, or null to let NextAuth handle it.
 */
export function authGetRefusal(req: Request, segments?: AuthSegments): Response | null {
  const url = new URL(req.url);
  const views = authViews(url.pathname, segments);
  if (isCredentialsCallback(views)) {
    return Response.json({ error: "Use POST to sign in" }, { status: 405, headers: { Allow: "POST", "Cache-Control": "private, no-store" } });
  }
  if (views.some(([action]) => action === "signout" || action === "verify-request")) {
    return new Response(null, { status: 303, headers: { Location: new URL("/login", url).toString(), "Cache-Control": "private, no-store" } });
  }
  return null;
}

/** Tells the owner an email is locked out, naming the account when there is one (never the email itself). Not awaited by the caller. */
async function recordLoginLock(email: string): Promise<void> {
  try {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    await recordSecurityEvent("login_locked", { userId: user?.id, detail: "email_locked" });
  } catch {
    // Reporting only.
  }
}

/**
 * Runs before NextAuth handles a POST: cross-site check, the client-log endpoint, body size cap, then the per-IP (all
 * attempts) and per-email-and-address (failed attempts) login throttles. Returns the response to send when the request must not proceed.
 * The 429 body mimics NextAuth's JSON so `signIn(..., { redirect: false })` reports `error: "RateLimited"`.
 */
export async function guardAuthPost(req: Request, segments?: AuthSegments): Promise<Response | null> {
  try {
    assertSameOrigin(req);
  } catch {
    return jsonError(403, "Cross-site request refused");
  }
  const url = new URL(req.url);
  const views = authViews(url.pathname, segments);
  // NextAuth's client-log endpoint writes whatever it is sent to the server log (newlines and escape codes included),
  // with no sign-in, token or limit. The app does not need client logs, so the post is dropped here.
  if (views.some(([action]) => action === "_log")) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  }
  let body: Uint8Array;
  try {
    body = await readBodyBytes(req.clone(), MAX_AUTH_BODY_BYTES);
  } catch (e) {
    if (e instanceof HttpError) return jsonError(e.status, e.message);
    throw e;
  }
  const type = req.headers.get("content-type") ?? "";
  // NextAuth calls `req.json()` on every JSON POST under /api/auth and answers a bare 500 when it throws, so a body that is
  // not valid UTF-8 JSON is refused here with a 400 (before any limiter is touched, so junk does not spend a bucket).
  if (type.includes("application/json")) {
    try {
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return jsonError(400, "Invalid JSON body");
    }
  }
  if (!isCredentialsCallback(views)) return null;

  const limited = (retryAfter: number) =>
    Response.json(
      { url: `${url.origin}/login?error=${RATE_LIMITED}` },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  const ip = await hitShared("login-ip", clientIp(req.headers));
  if (!ip.ok) {
    void recordSecurityEvent("login_locked", { detail: "address_limit" });
    return limited(ip.retryAfter);
  }

  let email = "";
  try {
    if (type.includes("json")) {
      // NextAuth also accepts a JSON body, so the throttle key must come from it too.
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      const raw = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).email : "";
      email = (typeof raw === "string" ? raw : "").trim().toLowerCase();
    } else {
      const form = await new Response(body as BodyInit, { headers: { "content-type": type } }).formData();
      email = String(form.get("email") ?? "").trim().toLowerCase();
    }
  } catch {
    // Neither a form nor JSON post; NextAuth will reject it.
  }
  // An over-long email can never be a real account; authorize rejects it too, so it never becomes a limiter key.
  if (email && email.length <= 254) {
    const blocked = await loginRefused(email, clientIp(req.headers));
    if (!blocked.ok) {
      void recordLoginLock(email);
      return limited(blocked.retryAfter);
    }
  }
  return null;
}

/** Real NextAuth error codes are short ASCII words. */
const isErrorCode = (code: string | undefined) => code !== undefined && /^[A-Za-z]{1,64}$/.test(code);

/** The POST body NextAuth would read, minus a callbackUrl it cannot handle; null when the body can stay as it is. */
async function bodyWithoutBadCallbackUrl(req: Request): Promise<string | URLSearchParams | null> {
  const type = req.headers.get("content-type") ?? "";
  // The same order as NextAuth: JSON first, then a form.
  if (type.includes("application/json")) {
    let data: unknown;
    try {
      data = await req.clone().json();
    } catch {
      return null; // guardAuthPost has already refused this
    }
    if (!data || typeof data !== "object" || !Object.hasOwn(data, "callbackUrl")) return null;
    const fields = data as Record<string, unknown>;
    if (!isBadCallbackUrl(fields.callbackUrl)) return null;
    delete fields.callbackUrl;
    try {
      return JSON.stringify(fields);
    } catch {
      return "{}"; // too deeply nested to write back; no real request looks like that
    }
  }
  if (type.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(await req.clone().text());
    if (!form.getAll("callbackUrl").some(isBadCallbackUrl)) return null;
    form.delete("callbackUrl");
    return form;
  }
  return null;
}

/**
 * Returns the request NextAuth should handle, changed only where a value would make it answer a bare 500: a bad
 * `callbackUrl` (query, form or JSON body) is dropped so the default applies, and a bad code on the error route becomes
 * `Default`. Every repeated value is checked, because NextAuth uses the last one. Other requests are returned as they are.
 */
export async function sanitizeAuthRequest<T extends Request>(req: T, segments?: AuthSegments): Promise<Request | T> {
  const url = new URL(req.url);
  let urlChanged = false;
  if (url.searchParams.getAll("callbackUrl").some(isBadCallbackUrl)) {
    url.searchParams.delete("callbackUrl");
    urlChanged = true;
  }
  // NextAuth copies the error code (the query value, else the next path segment) raw into the Location header of its
  // error redirect; a non-Latin-1 character or a line break makes that header invalid, and no code at all reads
  // "undefined".
  const errorViews = authViews(url.pathname, segments).filter(([action]) => action === "error");
  if (errorViews.length > 0) {
    const query = url.searchParams.getAll("error");
    const codes = query.length > 0 ? query : errorViews.map(([, code]) => code);
    if (!codes.every(isErrorCode)) {
      url.searchParams.set("error", "Default");
      urlChanged = true;
    }
  }
  // Read first: building a new request from `req` takes its body with it.
  const body = req.method === "POST" ? await bodyWithoutBadCallbackUrl(req) : null;
  if (body !== null) {
    const headers = new Headers(req.headers);
    headers.delete("content-length");
    return new Request(url, { method: "POST", headers, body });
  }
  return urlChanged ? new Request(url, req) : req;
}

/** Limiter key of the password proofs (password change, account delete) for one account, whatever session they come from. */
const proofKey = (userId: string) => `account:${userId}`;

/**
 * Before a current-password check on an account route: reserves one of the account's attempts and refuses (429) when
 * none is left. The count is per account, not per session, so a copied session cookie cannot guess at the per-session
 * rate across many sessions or routes. The attempt is taken BEFORE the (slow) password check, so parallel requests see
 * each other and cannot all pass the check at once; use `guardPasswordProof`, which gives it back unless the password was wrong.
 */
export async function assertPasswordProofAllowed(userId: string): Promise<void> {
  const reserved = await hitShared("password-proof", proofKey(userId));
  if (!reserved.ok) throw new HttpError(429, POLICIES["password-proof"].message, reserved.retryAfter);
}

/** After a wrong current password: the attempt stays counted, and the owner is noted when it reaches the limit (the 8th failure). */
export async function recordPasswordProofFailure(userId: string): Promise<void> {
  const state = await isBlockedShared("password-proof", proofKey(userId));
  if (!state.ok) void recordSecurityEvent("login_locked", { userId, detail: "password_proof" });
}

/**
 * Runs a current-password check inside the account's attempt limit: reserves an attempt first (429 when none is left),
 * keeps it counted when `wrong(result)` says the password was wrong, and gives it back otherwise (success, another
 * outcome, or an error), so only wrong passwords count.
 */
export async function guardPasswordProof<T>(userId: string, check: () => Promise<T>, wrong: (result: T) => boolean): Promise<T> {
  await assertPasswordProofAllowed(userId);
  let failed = false;
  try {
    const result = await check();
    failed = wrong(result);
    return result;
  } finally {
    if (failed) await recordPasswordProofFailure(userId);
    else await releaseShared("password-proof", proofKey(userId));
  }
}
