import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueUsagePass, USAGE_PASS_TTL_MS, verifyUsagePass } from "./usage-pass";

afterEach(() => vi.unstubAllEnvs());

const user = (id = "user-1") => ({ kind: "user", userId: id }) as const;
const share = (token = "t") => ({ kind: "share", token }) as const;

describe("usage pass", () => {
  it("accepts a pass it just issued and returns an id for the per-pass cap", () => {
    const now = 1_000_000;
    const r = verifyUsagePass(issueUsagePass(now, user()), now + 1000);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.id).toMatch(/^[A-Za-z0-9_-]{8,}$/);
  });

  it("gives two passes issued at the same moment different ids", () => {
    const a = verifyUsagePass(issueUsagePass(5, user()), 6);
    const b = verifyUsagePass(issueUsagePass(5, user()), 6);
    expect(a.ok && b.ok && a.id !== b.id).toBe(true);
  });

  it("rejects missing, malformed and forged passes", () => {
    expect(verifyUsagePass(undefined).ok).toBe(false);
    expect(verifyUsagePass("").ok).toBe(false);
    expect(verifyUsagePass("a.b").ok).toBe(false);
    const now = Date.now();
    const [exp, nonce, scope, mac] = issueUsagePass(now, user()).split(".");
    expect(verifyUsagePass(`${exp}.${nonce}.${scope}.${mac}x`).ok).toBe(false);
    expect(verifyUsagePass(`${exp}.${nonce}.${scope}.${mac}.extra`).ok).toBe(false);
    expect(verifyUsagePass(`${Number(exp) + 1000}.${nonce}.${scope}.${mac}`).ok).toBe(false);
    expect(verifyUsagePass(`${exp}.other.${scope}.${mac}`).ok).toBe(false);
  });

  it("rejects an expired pass and accepts it just before expiry", () => {
    const now = 2_000_000;
    const pass = issueUsagePass(now, user());
    expect(verifyUsagePass(pass, now + USAGE_PASS_TTL_MS - 1).ok).toBe(true);
    expect(verifyUsagePass(pass, now + USAGE_PASS_TTL_MS + 1).ok).toBe(false);
  });

  it("rejects a pass signed with another secret", () => {
    vi.stubEnv("NEXTAUTH_SECRET", "secret-one-for-test");
    const pass = issueUsagePass(Date.now(), user());
    vi.stubEnv("NEXTAUTH_SECRET", "secret-two-for-test");
    expect(verifyUsagePass(pass).ok).toBe(false);
  });

  it("holds only an expiry, a random value, a scope code and a signature", () => {
    expect(issueUsagePass(3_000_000, user())).toMatch(/^\d+\.[A-Za-z0-9_-]+\.u[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(issueUsagePass(3_000_000, share())).toMatch(/^\d+\.[A-Za-z0-9_-]+\.s[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
  });

  describe("who the pass was minted for (SEC-B-01)", () => {
    it("marks a signed-in pass, covered by the signature", () => {
      const pass = issueUsagePass(10, user());
      expect(verifyUsagePass(pass, 11)).toMatchObject({ ok: true, signedIn: true });
      const [exp, nonce, scope, mac] = pass.split(".");
      // Flipping the scope letter, or dropping the scope to a three-part pass, breaks the signature or the format.
      expect(verifyUsagePass(`${exp}.${nonce}.s${scope!.slice(1)}.${mac}`, 11).ok).toBe(false);
      expect(verifyUsagePass(`${exp}.${nonce}.${mac}`, 11).ok).toBe(false);
    });

    it("ties a signed-in pass to a keyed hash of the user id (96 bits), never the user id", () => {
      const id = "cmuserid1234567890abcdef";
      const pass = issueUsagePass(10, user(id));
      expect(pass).not.toContain(id);
      const a = verifyUsagePass(pass, 11);
      const b = verifyUsagePass(issueUsagePass(10, user(id)), 11);
      const other = verifyUsagePass(issueUsagePass(10, user("another-user-id")), 11);
      if (!a.ok || !b.ok || !other.ok) throw new Error("unreachable");
      expect(a.userKey).toMatch(/^[A-Za-z0-9_-]{16}$/); // 16 base64url chars = 96 bits
      expect(b.userKey).toBe(a.userKey);
      expect(other.userKey).not.toBe(a.userKey);
      expect(a.tokenKey).toBeUndefined();
    });

    it("keys the user code with its own prefix and the pass secret, so a share link code differs from a user code", () => {
      vi.stubEnv("NEXTAUTH_SECRET", "key-test-secret");
      const r = verifyUsagePass(issueUsagePass(10, user("same")), 11);
      const s = verifyUsagePass(issueUsagePass(10, share("same")), 11);
      if (!r.ok || !s.ok) throw new Error("unreachable");
      expect(r.userKey).toBe(createHmac("sha256", "key-test-secret").update("usage-pass-user:same").digest("base64url").slice(0, 16));
      expect(s.tokenKey).not.toBe(r.userKey);
    });

    it("cannot be changed between signed-in users by editing the scope", () => {
      const [exp, nonce, , mac] = issueUsagePass(10, user("a")).split(".");
      const otherScope = issueUsagePass(10, user("b")).split(".")[2];
      expect(verifyUsagePass(`${exp}.${nonce}.${otherScope}.${mac}`, 11).ok).toBe(false);
    });

    it("ties a share pass to a keyed hash of its token, which does not contain the token", () => {
      const token = "abcDEF123456tokenvalue";
      const pass = issueUsagePass(10, share(token));
      expect(pass).not.toContain(token);
      const r = verifyUsagePass(pass, 11);
      expect(r).toMatchObject({ ok: true, signedIn: false });
      if (!r.ok) throw new Error("unreachable");
      expect(r.tokenKey).toMatch(/^[A-Za-z0-9_-]{16}$/);
      expect(r.userKey).toBeUndefined();
      const again = verifyUsagePass(issueUsagePass(10, share(token)), 11);
      const other = verifyUsagePass(issueUsagePass(10, share("another-token-value")), 11);
      expect(again.ok && again.tokenKey).toBe(r.tokenKey);
      expect(other.ok && other.tokenKey).not.toBe(r.tokenKey);
    });

    it("accepts only four-part passes with scope u or s (SEC-RB01-06): no three-part pass, no `a` scope", () => {
      vi.stubEnv("NEXTAUTH_SECRET", "legacy-secret-for-test");
      const signWith = (body: string) => createHmac("sha256", "legacy-secret-for-test").update(`usage-pass:${body}`).digest("base64url");
      const exp = Date.now() + 60_000;
      const threePart = `${exp}.legacyNonce1`;
      expect(verifyUsagePass(`${threePart}.${signWith(threePart)}`).ok).toBe(false);
      for (const scope of ["a", "x", "u", "uShort", "s", `a${"A".repeat(16)}`]) {
        const body = `${exp}.legacyNonce1.${scope}`;
        expect(verifyUsagePass(`${body}.${signWith(body)}`).ok).toBe(false);
      }
      // A correctly signed, correctly shaped one is accepted (the helper above matches the real signing).
      const good = `${exp}.legacyNonce1.u${"A".repeat(16)}`;
      expect(verifyUsagePass(`${good}.${signWith(good)}`)).toMatchObject({ ok: true, signedIn: true });
    });
  });
});

describe("owner code (SEC-RB02-02)", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("matches only the OWNER_USER_ID account's code, and nothing when it is unset", async () => {
    const { isOwnerUserKey, userKeyOf, verifyUsagePass, issueUserPass } = await import("./usage-pass");
    vi.stubEnv("OWNER_USER_ID", "owner-1");
    const mine = verifyUsagePass(issueUserPass("owner-1"));
    const other = verifyUsagePass(issueUserPass("someone"));
    expect(mine.ok && isOwnerUserKey(mine.userKey)).toBe(true);
    expect(other.ok && isOwnerUserKey(other.userKey)).toBe(false);
    expect(isOwnerUserKey(undefined)).toBe(false);
    expect(isOwnerUserKey(userKeyOf("owner-1").slice(0, 10))).toBe(false);
    vi.stubEnv("OWNER_USER_ID", "");
    expect(mine.ok && isOwnerUserKey(mine.userKey)).toBe(false);
  });
});
