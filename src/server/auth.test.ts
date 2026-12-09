import type { Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authLogger, authOptions, authorizeCredentials, LOGIN_EMAIL_CEILING } from "./auth";
import { clearAllLimits } from "./rate-limit";
import { clearRevocationCache } from "./session-revocation";
import * as users from "./users";
import { changePassword, clearSessionVersionCache, createUser, revokeAllSessions } from "./users";
import { prisma } from "./db";
import { resetDb } from "../../tests/helpers/db";

describe("auth", () => {
  beforeEach(resetDb);

  it("a failed sign-out record is logged by name and message only, never the raw Prisma error", async () => {
    const spy = vi.spyOn(prisma.rateLimitCounter, "upsert").mockRejectedValueOnce(Object.assign(new Error("PrismaClientKnownRequestError\nINSERT secret-query-text"), { name: "PrismaClientKnownRequestError", clientVersion: "x" }));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await authOptions.events!.signOut!({ token: { sid: "s1" } } as never);
      const logged = err.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("PrismaClientKnownRequestError");
      expect(logged).not.toContain("secret-query-text");
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
  });

  it("uses JWT sessions and the /login page", () => {
    expect(authOptions.session?.strategy).toBe("jwt");
    expect(authOptions.pages?.signIn).toBe("/login");
    expect(authOptions.pages?.error).toBe("/login");
  });

  it("authorizes valid credentials and rejects missing fields", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    expect(await authorizeCredentials({ email: "ann@example.com", password: "correct-horse" })).toEqual({ ...user, sessionVersion: 0 });
    expect(await authorizeCredentials({ email: "ann@example.com" })).toBeNull();
    expect(await authorizeCredentials(undefined)).toBeNull();
  });

  const sessionOf = (token: JWT) =>
    authOptions.callbacks!.session!({ session: { user: {}, expires: "x" } as Session, token } as never) as Promise<Session>;
  const tokenFor = async (id: string) =>
    authOptions.callbacks!.jwt!({ token: {}, user: { id } } as never) as Promise<JWT>;

  it("stamps authTime on sign-in only, and exposes it on the session", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const before = Date.now();
    const token = await tokenFor(user.id);
    expect(token.authTime).toBeGreaterThanOrEqual(before);
    // An ordinary token read (no `user`) must not refresh it.
    const reread = (await authOptions.callbacks!.jwt!({ token: { ...token, authTime: 5 } } as never)) as JWT;
    expect(reread.authTime).toBe(5);
    expect((await sessionOf(token) as Session & { authTime?: number }).authTime).toBe(token.authTime);
  });

  it("keeps no Google name or picture in the token, including tokens issued before", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const fresh = (await authOptions.callbacks!.jwt!({
      token: { sub: "g", name: "Ann Example", picture: "https://example.com/a.png", email: "ann@example.com" },
      user: { id: user.id },
      account: { provider: "google" },
    } as never)) as JWT;
    expect(fresh.name).toBeUndefined();
    expect(fresh.picture).toBeUndefined();
    expect(fresh.sub).toBe(user.id);
    // A cookie issued before this change still carries them; an ordinary read drops them.
    const old = (await authOptions.callbacks!.jwt!({
      token: { ...(await tokenFor(user.id)), name: "Ann Example", picture: "https://example.com/a.png" },
    } as never)) as JWT;
    expect("name" in old).toBe(false);
    expect("picture" in old).toBe(false);
    const session = (await authOptions.callbacks!.session!({
      session: { user: { name: "Ann Example", image: "https://example.com/a.png", email: "ann@example.com" }, expires: "x" } as Session,
      token: old,
    } as never)) as Session;
    expect(session.user?.name).toBeUndefined();
    expect(session.user?.image).toBeUndefined();
  });

  it("a token keeps working until the user's session version is bumped", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const token = await tokenFor(user.id);
    expect(token.sv).toBe(0);
    expect((await sessionOf(token)).user?.id).toBe(user.id);
    await revokeAllSessions(user.id);
    expect((await sessionOf(token)).user).toBeUndefined();
    // A fresh sign-in after the bump is valid again.
    expect((await sessionOf(await tokenFor(user.id))).user?.id).toBe(user.id);
  });

  it("treats tokens issued before versioning (no sv) as version 0", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    expect((await sessionOf({ sub: user.id })).user?.id).toBe(user.id);
  });

  it("a token for a deleted user yields no session", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const token = await tokenFor(user.id);
    await prisma.user.delete({ where: { id: user.id } });
    clearSessionVersionCache(); // what the 15 s expiry does on its own
    expect((await sessionOf(token)).user).toBeUndefined();
  });

  it("looks the session version up once per 15 s, not on every request, and a revoke on this instance shows at once", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const token = await tokenFor(user.id);
    const find = vi.spyOn(prisma.user, "findUnique");
    await sessionOf(token);
    await sessionOf(token);
    await sessionOf(token);
    expect(find).not.toHaveBeenCalled(); // already remembered from the sign-in above
    await revokeAllSessions(user.id);
    expect((await sessionOf(token)).user).toBeUndefined();
    find.mockRestore();
  });

  it("a sign-in with the old password that overlaps a password change gets no usable session (F21-28)", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const checked = (await authorizeCredentials({ email: "ann@example.com", password: "correct-horse" }))!;
    // The change commits after the old password was checked and before the token is made.
    expect(await changePassword(user.id, "correct-horse", "new-password-1")).toBe(true);
    const token = (await authOptions.callbacks!.jwt!({ token: {}, user: checked, account: { provider: "credentials" } } as never)) as JWT;
    expect(token.sv).toBe(0);
    expect((await sessionOf(token)).user).toBeUndefined();
  });

  it("accepts a token newer than the version this instance remembers (changed on another instance)", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const old = await tokenFor(user.id); // this instance now remembers version 0
    await prisma.user.update({ where: { id: user.id }, data: { sessionVersion: 1 } }); // another instance's change
    expect((await sessionOf({ sub: user.id, sv: 1 })).user?.id).toBe(user.id);
    expect((await sessionOf(old)).user).toBeUndefined();
  });

  it("checks the session version and the sign-out record at the same time", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const token = await tokenFor(user.id);
    clearSessionVersionCache();
    clearRevocationCache();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const version = vi.spyOn(prisma.user, "findUnique").mockImplementationOnce((() => gate.then(() => ({ sessionVersion: 0 }))) as never);
    const revoked = vi.spyOn(prisma.rateLimitCounter, "findUnique");
    const pending = sessionOf(token);
    try {
      await vi.waitFor(() => expect(revoked).toHaveBeenCalled(), { timeout: 2_000 });
    } finally {
      release();
      expect((await pending).user?.id).toBe(user.id);
      version.mockRestore();
      revoked.mockRestore();
    }
  });

  it("is signed out on an old version even when the sign-out record cannot be read", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const token = await tokenFor(user.id);
    await revokeAllSessions(user.id);
    clearRevocationCache();
    const revoked = vi.spyOn(prisma.rateLimitCounter, "findUnique").mockRejectedValue(new Error("down") as never);
    try {
      expect((await sessionOf(token)).user).toBeUndefined();
    } finally {
      revoked.mockRestore();
    }
  });

  it("gives each sign-in its own session key, without exposing the session id", async () => {
    const user = await createUser("ann@example.com", "correct-horse");
    const [a, b] = [await tokenFor(user.id), await tokenFor(user.id)];
    const keyA = (await sessionOf(a)).sessionKey;
    expect(keyA).toBeTruthy();
    expect(keyA).not.toBe(a.sid);
    expect((await sessionOf(a)).sessionKey).toBe(keyA);
    expect((await sessionOf(b)).sessionKey).not.toBe(keyA);
    expect((await sessionOf({ sub: user.id })).sessionKey).toBeUndefined(); // a token from before session ids
  });

  describe("credentials authorize, as NextAuth calls it (F21-30)", () => {
    // NextAuth puts the message of anything authorize throws into the redirect URL it sends the visitor.
    const authorize = (credentials: unknown) =>
      (authOptions.providers[0] as unknown as { options: { authorize: (c: unknown, req: unknown) => Promise<unknown> } }).options.authorize(credentials, { headers: {} });

    it("signs in a valid user", async () => {
      const user = await createUser("ann@example.com", "correct-horse");
      expect(await authorize({ email: "ann@example.com", password: "correct-horse" })).toEqual({ ...user, sessionVersion: 0 });
    });

    it.each([
      [123, "x"],
      ["ann@example.com", 1],
      [["ann@example.com"], "x"],
      [{ trim: 1 }, "x"],
      ["ann@example.com", { length: 1 }],
      ["ann@example.com", true],
    ])("refuses the non-string credentials %j / %j without an error", async (email, password) => {
      expect(await authorize({ email, password })).toBeNull();
    });

    it("replaces an unexpected error with a generic code and logs it", async () => {
      const verify = vi.spyOn(users, "verifyCredentials").mockRejectedValue(new Error("Invalid `prisma.user.findUnique()` invocation in /srv/app/server.js"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const error = await authorize({ email: "ann@example.com", password: "x" }).then(
          () => null,
          (e: Error) => e,
        );
        expect(error?.message).toBe("SignInFailed");
        expect(log).toHaveBeenCalled();
      } finally {
        verify.mockRestore();
        log.mockRestore();
      }
    });
  });

  // Each failed attempt runs a bcrypt compare; eight of them plus a final one can outlast the default 5 s on a busy machine.
  describe("per-email login throttle", { timeout: 15_000 }, () => {
    beforeEach(() => {
      process.env.RATE_LIMIT_DISABLED = "";
      clearAllLimits();
    });
    afterEach(() => {
      process.env.RATE_LIMIT_DISABLED = "1";
    });

    it("rejects an over-long email before touching the limiter or bcrypt", async () => {
      const verify = vi.spyOn(users, "verifyCredentials");
      const email = `${"a".repeat(300)}@example.com`;
      expect(await authorizeCredentials({ email: ` ${email} `, password: "whatever-1" })).toBeNull();
      expect(verify).not.toHaveBeenCalled();
      expect(await prisma.rateLimitCounter.count()).toBe(0);
      verify.mockRestore();
    });

    it("blocks after repeated failures, even with the right password, and a success clears the count", async () => {
      await createUser("ann@example.com", "correct-horse");
      for (let i = 0; i < 3; i++) await authorizeCredentials({ email: "ann@example.com", password: "nope-nope" });
      expect(await authorizeCredentials({ email: "ann@example.com", password: "correct-horse" })).not.toBeNull();
      for (let i = 0; i < 8; i++) await authorizeCredentials({ email: "Ann@Example.com", password: "nope-nope" });
      await expect(authorizeCredentials({ email: "ann@example.com", password: "correct-horse" })).rejects.toThrow("RateLimited");
      const provider = authOptions.providers[0] as unknown as { options: { authorize: (c: unknown, req: unknown) => Promise<unknown> } };
      await expect(provider.options.authorize({ email: "ann@example.com", password: "correct-horse" }, { headers: {} })).rejects.toThrow(/^RateLimited$/);
    });

    it("counts the attempt before checking the password, so parallel guesses cannot overshoot the limit", async () => {
      const verify = vi.spyOn(users, "verifyCredentials").mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 20)); // stands in for the slow bcrypt compare
        return null;
      });
      try {
        const results = await Promise.allSettled(
          Array.from({ length: 30 }, () => authorizeCredentials({ email: "ann@example.com", password: "nope-nope" })),
        );
        expect(verify).toHaveBeenCalledTimes(8);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(22);
        expect(results.filter((r) => r.status === "fulfilled" && r.value === null)).toHaveLength(8);
      } finally {
        verify.mockRestore();
      }
    });

    describe("lockout is per email and client address", () => {
      const from = (ip: string) => new Headers({ "x-forwarded-for": ip });
      const attempt = (password: string, ip: string, email = "ann@example.com") =>
        authorizeCredentials({ email, password }, from(ip));

      it("an attacker failing 20 times does not stop the victim from another address", async () => {
        await createUser("ann@example.com", "correct-horse");
        for (let i = 0; i < 20; i++) await attempt("nope-nope", "203.0.113.9").catch(() => null);
        await expect(attempt("correct-horse", "203.0.113.9")).rejects.toThrow("RateLimited");
        expect(await attempt("correct-horse", "198.51.100.7")).not.toBeNull();
      });

      it("keeps the lockout for the same address", async () => {
        for (let i = 0; i < 8; i++) await attempt("nope-nope", "203.0.113.9");
        await expect(attempt("nope-nope", "203.0.113.9")).rejects.toThrow("RateLimited");
      });

      it("past the global per-email cap, addresses with failures are refused but a clean one still logs in", async () => {
        const verify = vi.spyOn(users, "verifyCredentials").mockResolvedValue(null);
        try {
          for (let a = 0; a < 50; a++) await attempt("nope-nope", `203.0.113.${a + 1}`);
          await expect(attempt("nope-nope", "203.0.113.1")).rejects.toThrow("RateLimited");
          verify.mockResolvedValue({ id: "u", email: "ann@example.com", sessionVersion: 0 });
          expect(await attempt("correct-horse", "198.51.100.77")).not.toBeNull();
        } finally {
          verify.mockRestore();
        }
      });

      it("a hard ceiling of failures per email refuses every address, clean ones too", async () => {
        const verify = vi.spyOn(users, "verifyCredentials").mockResolvedValue(null);
        try {
          for (let a = 0; a < LOGIN_EMAIL_CEILING; a++) {
            await attempt("nope-nope", `10.${a >> 8}.${a & 255}.1`).catch(() => null);
          }
          verify.mockResolvedValue({ id: "u", email: "ann@example.com", sessionVersion: 0 });
          await expect(attempt("correct-horse", "198.51.100.77")).rejects.toThrow("RateLimited");
          // Other emails are unaffected.
          expect(await authorizeCredentials({ email: "bob@example.com", password: "ok" }, new Headers({ "x-forwarded-for": "198.51.100.77" }))).not.toBeNull();
        } finally {
          verify.mockRestore();
        }
      });

    });

    it("never runs the password check for a blocked email, and a success resets the count", async () => {
      const verify = vi.spyOn(users, "verifyCredentials").mockResolvedValue(null);
      try {
        for (let i = 0; i < 8; i++) await authorizeCredentials({ email: "ann@example.com", password: "x" });
        verify.mockClear();
        await expect(authorizeCredentials({ email: "ann@example.com", password: "x" })).rejects.toThrow("RateLimited");
        expect(verify).not.toHaveBeenCalled();
        clearAllLimits();
        await prisma.rateLimitCounter.deleteMany();
        for (let i = 0; i < 7; i++) await authorizeCredentials({ email: "ann@example.com", password: "x" });
        verify.mockResolvedValue({ id: "u", email: "ann@example.com", sessionVersion: 0 });
        expect(await authorizeCredentials({ email: "ann@example.com", password: "ok" })).not.toBeNull();
        verify.mockResolvedValue(null);
        for (let i = 0; i < 8; i++) expect(await authorizeCredentials({ email: "ann@example.com", password: "x" })).toBeNull();
      } finally {
        verify.mockRestore();
      }
    });
  });
});

describe("authLogger", () => {
  afterEach(() => vi.useRealTimers());

  it("logs an unreadable session cookie as one short line per minute, with no stack trace", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("Invalid Compact JWE");
      authLogger.error!("JWT_SESSION_ERROR", err);
      authLogger.error!("JWT_SESSION_ERROR", err);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]![0])).not.toContain("Invalid Compact JWE");
      vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
      authLogger.error!("JWT_SESSION_ERROR", err);
      expect(spy).toHaveBeenCalledTimes(2);
      authLogger.error!("OAUTH_CALLBACK_ERROR", { error: new Error("x") });
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});
