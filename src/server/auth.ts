import type { NextAuthOptions, Session } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import { createHash, randomUUID } from "node:crypto";
import { logUnexpected } from "./http";
import { clientIp } from "./rate-limit";
import { isSessionRevoked, revokeSession, SESSION_MAX_AGE_S } from "./session-revocation";
import { hitShared, isBlockedShared, peekShared, resetShared } from "./shared-limit";
import { EMAIL_IN_USE, findOrCreateGoogleUser, getSessionVersion, verifyCredentials } from "./users";

declare module "next-auth" {
  interface Session {
    /** A short hash of this sign-in's `sid`, for limits that must be per sign-in. Absent on tokens from before `sid`. */
    sessionKey?: string;
  }
}

export const RATE_LIMITED = "RateLimited";
/** The only other error code a failed sign-in shows; the real error goes to the server log. */
const SIGN_IN_FAILED = "SignInFailed";

const shortHash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** Failure-counter key: the email plus a hash of the client address, so one address's failures stay with that address. */
export const loginEmailKey = (email: string, ip: string) => `${email}|${shortHash(ip)}`;

/**
 * Failures per hour (all addresses) after which an email refuses every login attempt until the window clears. Far above
 * normal use, so guesses against one account are bounded by the per-IP limit plus this ceiling. Trade-off: an attacker
 * who reaches it can lock the real owner out of password login for up to an hour (Google sign-in is unaffected).
 */
export const LOGIN_EMAIL_CEILING = 200;

/**
 * Whether a login for this email from this address must be refused without a password check: the email is over its hard
 * ceiling (everyone refused), the address is over its own failure limit, or the email is over its global soft limit and
 * this address has already failed. Below the ceiling an address with no recent failures is not refused by the soft
 * limit, so the owner's correct password usually works while someone else guesses.
 */
export async function loginRefused(email: string, ip: string): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  if ((await peekShared("login-email-global", email)) >= LOGIN_EMAIL_CEILING) {
    const over = await isBlockedShared("login-email-global", email);
    return over.ok ? { ok: false, retryAfter: 3600 } : over;
  }
  const pair = loginEmailKey(email, ip);
  const own = await isBlockedShared("login-email-failures", pair);
  if (!own.ok) return own;
  if ((await peekShared("login-email-failures", pair)) === 0) return { ok: true };
  return isBlockedShared("login-email-global", email);
}

const headerIp = (headers: Headers | Record<string, unknown> | undefined): string => {
  if (headers instanceof Headers) return clientIp(headers);
  const h = new Headers();
  for (const [k, v] of Object.entries(headers ?? {})) if (typeof v === "string") h.set(k, v);
  return clientIp(h);
};

export async function authorizeCredentials(
  credentials: Record<string, string> | undefined,
  headers?: Headers | Record<string, unknown>,
): Promise<{ id: string; email: string; sessionVersion: number } | null> {
  // A JSON sign-in body can put any type in these fields, whatever the parameter type says.
  if (typeof credentials?.email !== "string" || typeof credentials.password !== "string") return null;
  if (!credentials.email || !credentials.password) return null;
  const key = credentials.email.trim().toLowerCase();
  // No real address is longer; refuse before the limiter so an unbounded string never becomes a key or reaches bcrypt.
  if (key.length > 254) return null;
  const ip = headerIp(headers);
  const pair = loginEmailKey(key, ip);
  // Per-email-and-address throttle. The attempt is counted before the slow password check, so parallel guesses see
  // each other and cannot all slip past the limit; a successful login clears the count. (The per-IP limit is applied
  // in the route before NextAuth runs.) Keying by address means an attacker's failures cannot lock out the real owner.
  if (!(await loginRefused(key, ip)).ok) throw new Error(RATE_LIMITED);
  if (!(await hitShared("login-email-failures", pair)).ok) throw new Error(RATE_LIMITED);
  const user = await verifyCredentials(credentials.email, credentials.password);
  if (user) await resetShared("login-email-failures", pair);
  else await hitShared("login-email-global", key);
  return user;
}

/**
 * What NextAuth calls. It puts the message of anything thrown here into the URL it sends the visitor, so only the
 * rate-limit code passes through; anything else (a database error, say) is logged and replaced.
 */
async function authorizeForNextAuth(credentials: Record<string, string> | undefined, headers?: Headers | Record<string, unknown>) {
  try {
    return await authorizeCredentials(credentials, headers);
  } catch (e) {
    if (e instanceof Error && e.message === RATE_LIMITED) throw e;
    logUnexpected(e);
    throw new Error(SIGN_IN_FAILED);
  }
}

/** Google sign-in is offered only when both values are configured. */
export const googleConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/**
 * Runs after Google has authenticated someone: finds or creates the app account for that Google identity and puts
 * its id on `user`, so the token carries our id and not Google's. Returns false or a /login?error=… URL to refuse.
 */
export async function handleGoogleSignIn(
  user: { id?: string; email?: string | null },
  profile: { sub?: string; email?: string; email_verified?: boolean } | undefined,
): Promise<boolean | string> {
  if (!profile?.sub || !profile.email || profile.email_verified !== true) return "/login?error=GoogleUnverified";
  let account: Awaited<ReturnType<typeof findOrCreateGoogleUser>>;
  try {
    account = await findOrCreateGoogleUser(profile.sub, profile.email);
  } catch (e) {
    // NextAuth would put the thrown message (database details, say) into the redirect URL.
    logUnexpected(e);
    return `/login?error=${SIGN_IN_FAILED}`;
  }
  if (account === EMAIL_IN_USE) return "/login?error=GoogleEmailInUse";
  user.id = account.id;
  user.email = account.email;
  return true;
}

let lastBadTokenLog = 0;
/**
 * NextAuth logs a full stack trace for every request that carries an undecryptable session cookie (stale after a secret
 * change, or junk sent by anyone). That is unlimited log volume from unauthenticated requests, so it is cut to one
 * short line per minute. Every other error is logged as NextAuth would.
 */
export const authLogger: NonNullable<NextAuthOptions["logger"]> = {
  error(code, metadata) {
    if (code === "JWT_SESSION_ERROR") {
      const now = Date.now();
      if (now - lastBadTokenLog >= 60_000) {
        lastBadTokenLog = now;
        console.error("[next-auth] Ignored an unreadable session cookie (further ones are not logged for a minute).");
      }
      return;
    }
    console.error(`[next-auth][error][${code}]`, metadata);
  },
};

// The Credentials provider only supports the JWT strategy: an encrypted
// httpOnly cookie, verified server-side by getServerSession.
export const authOptions: NextAuthOptions = {
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE_S },
  logger: authLogger,
  secret: process.env.NEXTAUTH_SECRET,
  // Errors (a failed Google sign-in, say) go to the styled login page as ?error=..., not NextAuth's unstyled /api/auth/error.
  pages: { signIn: "/login", error: "/login" },
  providers: [
    CredentialsProvider({
      name: "Email and password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      authorize: (credentials, req) => authorizeForNextAuth(credentials, req?.headers),
    }),
    ...(googleConfigured()
      ? [GoogleProvider({ clientId: process.env.GOOGLE_CLIENT_ID!, clientSecret: process.env.GOOGLE_CLIENT_SECRET! })]
      : []),
  ],
  events: {
    // Runs on POST /api/auth/signout with the token from the cookie being signed out: record it so a copy stops working.
    async signOut({ token }) {
      if (typeof token?.sid !== "string") return;
      try {
        await revokeSession(token.sid, typeof token.exp === "number" ? token.exp : undefined);
      } catch (e) {
        console.error("[auth] Could not record the sign-out; the cookie is cleared but a copy of it stays valid until it expires.");
        logUnexpected(e);
      }
    },
  },
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider !== "google") return true;
      return handleGoogleSignIn(user, profile as { sub?: string; email?: string; email_verified?: boolean } | undefined);
    },
    async jwt({ token, user, account }) {
      // Nothing in the app uses the Google display name or photo address, so they are not kept in the sign-in cookie.
      // This runs on every token read, so cookies issued before this change lose them the next time they are read.
      delete token.name;
      delete token.picture;
      if (user) {
        token.sub = user.id;
        // When the user actually authenticated; set only here, never on ordinary token reads.
        token.authTime = Date.now();
        // Stamp the token with the user's session version; bumping it later revokes this token. A password sign-in uses
        // the version read together with the hash it checked: a second read could see a password change that committed
        // in between and keep an old-password sign-in alive. Google sign-ins check no password, so they look it up.
        token.sv =
          "sessionVersion" in user && typeof user.sessionVersion === "number"
            ? user.sessionVersion
            : ((await getSessionVersion(user.id)) ?? 0);
        // Unique per sign-in, so signing out can revoke this one token without touching the user's other sessions.
        token.sid = randomUUID();
      } else if (!account && typeof token.sid === "string" && (await isSessionRevoked(token.sid))) {
        // Make the revocation permanent inside the token too: next-auth re-encodes the cookie with a fresh exp on every
        // session read. sv -1 never matches a stored version.
        token.sv = -1;
      }
      return token;
    },
    async session({ session, token }) {
      if (!token.sub) return session;
      // Tokens from before versioning have no `sv` (= 0, the column default). A deleted user or a bumped
      // version yields a session without a user, which every caller treats as signed out (401).
      const revoked = typeof token.sid === "string" ? isSessionRevoked(token.sid) : Promise.resolve(false);
      revoked.catch(() => undefined); // read alongside the version; its failure only matters if the version passes
      const current = await getSessionVersion(token.sub, token.sv ?? 0);
      if (current === null || current !== (token.sv ?? 0)) return { expires: session.expires } as Session;
      if (await revoked) return { expires: session.expires } as Session;
      // next-auth builds session.user from the cookie as it was decoded, before the jwt callback ran, so drop the Google
      // name and picture here too (a cookie issued before they were stripped still carries them until it is re-encoded).
      const user = { ...session.user, id: token.sub };
      delete user.name;
      delete user.image;
      session.user = user;
      session.authTime = token.authTime;
      if (typeof token.sid === "string") session.sessionKey = shortHash(token.sid);
      return session;
    },
  },
};
