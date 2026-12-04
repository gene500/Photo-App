import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A signed pass for map usage reports (POST /api/usage/ping). The trip page and the shared trip page mint one when they
 * render; the ping must carry it back. It holds an expiry, a random value, who it was made for (a one-way code of the account or of the share link) and a signature, nothing else about the visitor, and
 * the random value is what the per-pass cap counts against. It stops a script from posting pings without having loaded a
 * page; it is not a login (anyone who opens a shared trip gets one).
 */

export const USAGE_PASS_TTL_MS = 12 * 60 * 60 * 1000;
// If NEXTAUTH_SECRET is missing (never in production: NextAuth refuses to run), passes last one process only.
const fallbackSecret = randomBytes(32).toString("hex");

const sign = (body: string) =>
  createHmac("sha256", process.env.NEXTAUTH_SECRET || fallbackSecret).update(`usage-pass:${body}`).digest("base64url");

/**
 * `<expiry ms>.<random>.<scope>.<signature>`. The scope says who the page was made for and is covered by the signature:
 * `u<16 chars>` a signed-in trip page (a keyed hash of the user id, 96 bits, never the id itself), `s<16 chars>` a share page
 * (a keyed hash of its share token). Nothing else is accepted: no three-part pass and no unscoped one.
 */
type UsagePassScope = { kind: "user"; userId: string } | { kind: "share"; token: string };

/** 16 base64url chars = 96 bits of a keyed hash, with a prefix of its own per kind so a user code never equals a link code. */
const keyed = (prefix: string, value: string) =>
  createHmac("sha256", process.env.NEXTAUTH_SECRET || fallbackSecret).update(`${prefix}:${value}`).digest("base64url").slice(0, 16);

/** The one-way link code a share-page pass carries (the same one `verifyUsagePass` returns as `tokenKey`). */
export const tokenKeyOf = (token: string): string => keyed("usage-pass-token", token);

/** The one-way account code a signed-in pass carries (the same one `verifyUsagePass` returns as `userKey`). */
export const userKeyOf = (userId: string): string => keyed("usage-pass-user", userId);

/**
 * Whether a pass's account code is the app owner's: OWNER_USER_ID hashed the same keyed way, compared in constant time.
 * Only OWNER_USER_ID is used (the pass holds no email); with it unset nobody is exempt.
 */
export function isOwnerUserKey(userKey: string | undefined): boolean {
  const ownerId = process.env.OWNER_USER_ID?.trim();
  if (!ownerId || !userKey) return false;
  const want = Buffer.from(userKeyOf(ownerId));
  const got = Buffer.from(userKey);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function issueUsagePass(now: number, scope: UsagePassScope): string {
  const tag = scope.kind === "user" ? `u${keyed("usage-pass-user", scope.userId)}` : `s${tokenKeyOf(scope.token)}`;
  const body = `${now + USAGE_PASS_TTL_MS}.${randomBytes(9).toString("base64url")}.${tag}`;
  return `${body}.${sign(body)}`;
}

/** Pass for a signed-in trip page of this account. */
export const issueUserPass = (userId: string): string => issueUsagePass(Date.now(), { kind: "user", userId });
/** Pass for the share page of this share token. */
export const issueSharePass = (token: string): string => issueUsagePass(Date.now(), { kind: "share", token });

/** `signedIn` is true only for a pass minted for a signed-in trip page (`userKey` is the keyed hash of the account); `tokenKey` is the keyed hash of a share token. */
type UsagePassCheck =
  | { ok: true; id: string; signedIn: boolean; userKey?: string; tokenKey?: string }
  | { ok: false };

export function verifyUsagePass(pass: string | undefined, now = Date.now()): UsagePassCheck {
  const parts = (pass ?? "").split(".");
  if (parts.length !== 4) return { ok: false };
  const [exp, nonce, tag, mac] = parts;
  if (!exp || !nonce || !tag || !mac || !/^\d{1,16}$/.test(exp) || !/^[A-Za-z0-9_-]{1,32}$/.test(nonce)) return { ok: false };
  if (!/^[us][A-Za-z0-9_-]{16}$/.test(tag)) return { ok: false };
  const want = Buffer.from(sign(`${exp}.${nonce}.${tag}`));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false };
  if (Number(exp) < now) return { ok: false };
  return tag.startsWith("u")
    ? { ok: true, id: nonce, signedIn: true, userKey: tag.slice(1) }
    : { ok: true, id: nonce, signedIn: false, tokenKey: tag.slice(1) };
}
