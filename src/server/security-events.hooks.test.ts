import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { prisma } from "./db";
import { loginEmailKey } from "./auth";
import { clearOwnerCache, recordUsage, spendBudget, spendPaidCall } from "./budget";
import { guardAuthPost } from "./login-guard";
import { clearAllLimits, clientIp } from "./rate-limit";
import { hitShared } from "./shared-limit";
import { handle, HttpError, requireUserId } from "./http";
import { clearSecurityEventMemory } from "./security-events";
import { createTestUser, resetDb } from "../../tests/helpers/db";
import { POST as signup } from "../app/api/signup/route";
import { POST as accept } from "../app/api/invites/accept/route";
import { DELETE as signOutEverywhere } from "../app/api/account/sessions/route";

const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);
const events = () => prisma.securityEvent.findMany({ orderBy: { createdAt: "asc" } });
/** The notes are written in the background: wait for the expected number. */
const settle = async (n: number) => {
  await vi.waitFor(async () => expect(await prisma.securityEvent.count()).toBeGreaterThanOrEqual(n), { timeout: 3000 });
  await new Promise((r) => setTimeout(r, 30)); // let any extra (unwanted) write show up
  return events();
};
const none = async () => {
  await new Promise((r) => setTimeout(r, 80));
  return expect(await prisma.securityEvent.count()).toBe(0);
};

const login = (email: string) =>
  new Request("http://localhost:3000/api/auth/callback/credentials", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password: "x", csrfToken: "t" }),
  });
const post = (url: string, body: unknown = {}) =>
  new Request(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) });

/** Nothing a visitor typed or a network address may ever be in a row. */
const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}\b/;
const IPV6 = /[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,}/i;
async function expectClean() {
  for (const e of await events()) {
    // The time is excluded from the address patterns (it has colons); the other fields are ids and fixed words.
    const text = JSON.stringify({ kind: e.kind, userId: e.userId, detail: e.detail });
    expect(JSON.stringify(e)).not.toContain("@");
    expect(text).not.toMatch(IPV4);
    expect(text).not.toMatch(IPV6);
  }
}

describe("security event hook points", () => {
  beforeEach(async () => {
    await resetDb();
    clearOwnerCache();
    clearAllLimits();
    clearSecurityEventMemory();
    vi.clearAllMocks();
    vi.stubEnv("RATE_LIMIT_DISABLED", "");
    vi.stubEnv("OWNER_USER_ID", "");
    vi.stubEnv("OWNER_EMAIL", "");
    as(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  describe("login_locked", () => {
    it("is recorded for the account when its email is locked, without the email", async () => {
      const u = await createTestUser("victim@example.com");
      await hitShared("login-email-failures", loginEmailKey("victim@example.com", clientIp(login("a@b.c").headers)), Date.now(), { units: 9 });
      const res = await guardAuthPost(login("Victim@Example.com"));
      expect(res?.status).toBe(429);
      const rows = await settle(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "login_locked", userId: u.id, detail: "email_locked" });
      await expectClean();
    });

    it("is recorded without an account for an unknown email, and the address limit has its own detail", async () => {
      await hitShared("login-email-failures", loginEmailKey("nobody@example.com", clientIp(login("a@b.c").headers)), Date.now(), { units: 9 });
      expect((await guardAuthPost(login("nobody@example.com")))?.status).toBe(429);
      let rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "login_locked", userId: null, detail: "email_locked" });
      clearAllLimits();
      await prisma.rateLimitCounter.deleteMany();
      await hitShared("login-ip", clientIp(login("a@b.c").headers), Date.now(), { units: 31 });
      expect((await guardAuthPost(login("x@example.com")))?.status).toBe(429);
      rows = await settle(2);
      expect(rows.map((r) => r.detail).sort()).toEqual(["address_limit", "email_locked"]);
      await expectClean();
    });

    it("records nothing and changes nothing for a normal login", async () => {
      expect(await guardAuthPost(login("fine@example.com"))).toBeNull();
      await none();
    });
  });

  describe("signup_blocked", () => {
    it("is recorded when the address limit trips, the response is still the 429", async () => {
      for (let i = 0; i < 5; i++) await signup(post("/api/signup", { website: "bot" }));
      const res = await signup(post("/api/signup", { website: "bot" }));
      expect(res.status).toBe(429);
      expect((await res.json()).error).toBe("Too many sign-up attempts. Try again later.");
      const rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "signup_blocked", detail: "address_limit", userId: null });
      await expectClean();
    });
    it("is not recorded for a request within the limits", async () => {
      expect((await signup(post("/api/signup", { website: "bot" }))).status).toBe(201);
      await none();
    });
  });

  describe("invite_accept_burst", () => {
    const token = "A".repeat(43);
    beforeEach(() => vi.stubEnv("RATE_LIMIT_DISABLED", "1")); // the route's own per-minute limit is not what is tested here
    it("is recorded once after 10 invalid accepts in an hour, naming the account only", async () => {
      const u = await createTestUser();
      as(u.id);
      for (let i = 0; i < 9; i++) expect((await accept(post("/api/invites/accept", { token }))).status).toBe(404);
      await none();
      expect((await accept(post("/api/invites/accept", { token }))).status).toBe(404); // the 10th
      await settle(2); // written before the next request opens a transaction on the single test connection
      for (let i = 0; i < 5; i++) expect((await accept(post("/api/invites/accept", { token }))).status).toBe(404);
      const rows = await settle(2);
      // The same counts are kept for the account and for the address, so both trip together here (two details, one account).
      expect(rows.every((r) => r.kind === "invite_accept_burst" && r.userId === u.id)).toBe(true);
      expect(rows.map((r) => r.detail).sort()).toEqual(["account", "address"]);
      await expectClean();
    });
    it("a malformed token counts too, and 429s from the route's own limit do not", async () => {
      const u = await createTestUser();
      as(u.id);
      for (let i = 0; i < 9; i++) expect((await accept(post("/api/invites/accept", { token: "short" }))).status).toBe(404);
      await none();
      expect((await accept(post("/api/invites/accept", { token: "short" }))).status).toBe(404); // the 10th
      await settle(2);
      vi.stubEnv("RATE_LIMIT_DISABLED", "");
      let limited = 0;
      for (let i = 0; i < 15; i++) if ((await accept(post("/api/invites/accept", { token }))).status === 429) limited++;
      expect(limited).toBeGreaterThan(0);
      expect(await settle(2)).toHaveLength(2); // 429s from the route's own limit add nothing
    });
  });

  describe("sessions_revoked", () => {
    it("is recorded for sign out everywhere", async () => {
      const u = await createTestUser();
      as(u.id);
      expect((await signOutEverywhere()).status).toBe(204);
      const rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "sessions_revoked", userId: u.id, detail: "sign_out_everywhere" });
      await expectClean();
    });
    it("is not recorded when signed out (401)", async () => {
      expect((await signOutEverywhere()).status).toBe(401);
      await none();
    });
  });

  describe("password change", () => {
    it("records sessions_revoked only after a successful change", async () => {
      vi.resetModules();
      vi.doMock("@/server/users", () => ({ changePassword: vi.fn(async (_u: string, cur: string) => cur === "right-password") }));
      vi.doMock("../app/api/account/attempt-key", () => ({ accountAttemptKey: async () => "k" }));
      vi.doMock("@/server/session", () => ({ getCurrentUserId: vi.fn(async () => u.id) }));
      const u = await createTestUser();
      const { POST } = await import("../app/api/account/password/route");
      expect((await POST(post("/api/account/password", { currentPassword: "wrong-password", newPassword: "long-enough-1" }))).status).toBe(403);
      await none();
      expect((await POST(post("/api/account/password", { currentPassword: "right-password", newPassword: "long-enough-1" }))).status).toBe(204);
      const rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "sessions_revoked", userId: u.id, detail: "password_changed" });
      await expectClean();
      vi.doUnmock("../app/api/account/attempt-key");
      vi.doUnmock("@/server/users");
      vi.doUnmock("@/server/session");
    });
  });

  describe("rate_limit_burst", () => {
    const limited = handle(async (req: Request) => {
      void req;
      throw new HttpError(429, "Slow down", 5);
    });
    it("is recorded once when one account is limited 20 times in an hour; responses are unchanged", async () => {
      const u = await createTestUser();
      as(u.id);
      for (let i = 0; i < 19; i++) {
        const res = await limited(new Request("http://localhost/x"));
        expect(res.status).toBe(429);
        expect(res.headers.get("retry-after")).toBe("5");
      }
      await none();
      for (let i = 0; i < 5; i++) await limited(new Request("http://localhost/x"));
      const rows = await settle(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "rate_limit_burst", userId: u.id, detail: null });
    });
    it("ignores signed-out 429s and other errors", async () => {
      for (let i = 0; i < 25; i++) await limited(new Request("http://localhost/x"));
      const other = handle(async (req: Request) => {
        void req;
        throw new HttpError(403, "no");
      });
      as((await createTestUser()).id);
      for (let i = 0; i < 25; i++) await other(new Request("http://localhost/x"));
      await none();
    });
    it("app-wide refusals (a monthly allowance, an app-wide provider ceiling) are not counted against the account", async () => {
      const u = await createTestUser();
      as(u.id);
      const wide = handle(async (req: Request) => {
        void req;
        await requireUserId();
        throw new HttpError(429, "This month's limit is used up", 100, undefined, true);
      });
      const wideAnon = handle(async (req: Request) => {
        void req;
        throw new HttpError(429, "App ceiling", 100, "provider-limit", true);
      });
      for (let i = 0; i < 30; i++) {
        expect((await wide(new Request("http://localhost/x"))).status).toBe(429);
        await wideAnon(new Request("http://localhost/x"));
      }
      await none();
    });
    it("a handler that already knows the account causes no second session read per refusal", async () => {
      const u = await createTestUser();
      as(u.id);
      const known = handle(async (req: Request) => {
        void req;
        await requireUserId();
        throw new HttpError(429, "Slow down", 5);
      });
      vi.mocked(getCurrentUserId).mockClear();
      for (let i = 0; i < 10; i++) await known(new Request("http://localhost/x"));
      expect(getCurrentUserId).toHaveBeenCalledTimes(10);
    });
    it("a signed-in account is counted per account even when it rotates addresses, and its alert names that account", async () => {
      const u = await createTestUser();
      as(u.id);
      const known = handle(async (req: Request) => {
        void req;
        await requireUserId();
        throw new HttpError(429, "Slow down", 5);
      });
      for (let i = 0; i < 20; i++) await known(new Request("http://localhost/x", { headers: { "x-forwarded-for": `203.0.113.${i + 1}` } }));
      const rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "rate_limit_burst", userId: u.id });
    });
    it("a refusal before the account is known reads the session once, when the connection reaches the limit", async () => {
      const u = await createTestUser();
      as(u.id);
      vi.mocked(getCurrentUserId).mockClear();
      for (let i = 0; i < 19; i++) await limited(new Request("http://localhost/x"));
      expect(getCurrentUserId).not.toHaveBeenCalled();
      for (let i = 0; i < 5; i++) await limited(new Request("http://localhost/x"));
      await settle(1);
      expect(getCurrentUserId).toHaveBeenCalledTimes(1);
    });
    it("a failing lookup of the account never changes the response", async () => {
      vi.mocked(getCurrentUserId).mockRejectedValue(new Error("boom"));
      const res = await limited(new Request("http://localhost/x"));
      expect(res.status).toBe(429);
    });
  });

  describe("budget levels", () => {
    const NOV = Date.UTC(2026, 10, 15);
    it("records 70, 80 and 95 percent once each, on the increment that crosses them", async () => {
      const P = "mapbox-map-load"; // allowance 5000: 3500 / 4000 / 4750
      await recordUsage(P, 3499, NOV);
      await none();
      await recordUsage(P, 1, NOV);
      let rows = await settle(1);
      expect(rows.map((r) => r.kind)).toEqual(["budget_70"]);
      expect(rows[0]!.detail).toBe(P);
      await recordUsage(P, 600, NOV); // 4100: crosses 80
      await recordUsage(P, 700, NOV); // 4800: crosses 95
      await recordUsage(P, 100, NOV); // nothing new
      rows = await settle(3);
      expect(rows.map((r) => r.kind).sort()).toEqual(["budget_70", "budget_80", "budget_95"]);
      await expectClean();
    });
    it("one jump over several levels records each of them", async () => {
      await recordUsage("mapbox-map-load", 4800, NOV);
      expect((await settle(3)).map((r) => r.kind).sort()).toEqual(["budget_70", "budget_80", "budget_95"]);
    });
    it("spendBudget (directions, allowance 10000) records 70 and 80, never past its cap", async () => {
      await spendBudget("mapbox-directions", 7000, NOV);
      await spendBudget("mapbox-directions", 1000, NOV);
      await expect(spendBudget("mapbox-directions", 1, NOV)).rejects.toMatchObject({ status: 429 });
      expect((await settle(2)).map((r) => r.kind).sort()).toEqual(["budget_70", "budget_80"]);
    });
    it("a per-user paid call that moves the product counter across a level records it", async () => {
      const u = await createTestUser();
      await spendBudget("mapbox-geocoding", 6999, NOV);
      await none();
      await spendPaidCall("mapbox-geocoding", { userId: u.id, address: null }, 1, NOV);
      const rows = await settle(1);
      expect(rows[0]).toMatchObject({ kind: "budget_70", detail: "mapbox-geocoding", userId: null });
    });
    it("the anonymous map-load row does not count as the product total", async () => {
      await recordUsage("mapbox-map-load", 4900, NOV, { anonymous: true });
      await none();
    });
  });
});
