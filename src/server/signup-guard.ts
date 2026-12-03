import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cheap bot deterrent that needs no external service. The signup page embeds a server-signed timestamp; the signup
 * request must carry it back and not arrive sooner than a human could fill the form (or implausibly late).
 * A hidden "website" field that only bots fill in is the second signal. Neither stops a determined script, they
 * just remove the laziest bots; the per-IP and per-email rate limits do the rest.
 * One token creates at most one account (see signupTokenRecord), so each account costs a page load of its own.
 */

const MAX_AGE_MS = 6 * 60 * 60 * 1000;
// A used token is remembered a little past its expiry, so a server whose clock runs slightly behind cannot accept it again.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
// If NEXTAUTH_SECRET is missing (never in production: NextAuth refuses to run), tokens last one process only.
const fallbackSecret = randomBytes(32).toString("hex");

const secret = () => process.env.NEXTAUTH_SECRET || fallbackSecret;
const sign = (body: string) => createHmac("sha256", secret()).update(`signup:${body}`).digest("base64url");
const minAgeMs = () => {
  const s = Number(process.env.SIGNUP_MIN_SECONDS ?? 3);
  return (Number.isFinite(s) && s >= 0 ? s : 3) * 1000;
};

/** `<time>.<random>.<signature>`: the random part keeps two page loads in the same millisecond apart. */
export function issueSignupToken(now = Date.now()): string {
  const body = `${now}.${randomBytes(12).toString("base64url")}`;
  return `${body}.${sign(body)}`;
}

export type SignupTokenCheck = "ok" | "invalid" | "too-fast" | "expired";

export function checkSignupToken(token: string | undefined, now = Date.now()): SignupTokenCheck {
  const [ts, nonce, mac, extra] = (token ?? "").split(".");
  if (!ts || !nonce || !mac || extra !== undefined || !/^\d{1,16}$/.test(ts)) return "invalid";
  const want = Buffer.from(sign(`${ts}.${nonce}`));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "invalid";
  const age = now - Number(ts);
  if (age < minAgeMs()) return "too-fast";
  if (age > MAX_AGE_MS) return "expired";
  return "ok";
}

/**
 * What is kept about a token once it has made an account: a one-way hash of it (never the token), until it would have
 * expired anyway. Only for a token that checkSignupToken accepted.
 */
export function signupTokenRecord(token: string): { key: string; expiresAt: number } {
  return {
    key: `signup-token:${createHash("sha256").update(token).digest("base64url")}`,
    expiresAt: Number(token.split(".")[0]) + MAX_AGE_MS + CLOCK_SLACK_MS,
  };
}
