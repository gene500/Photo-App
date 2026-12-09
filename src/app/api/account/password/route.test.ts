import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/users", () => ({ changePassword: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/server/external/pwned-passwords", async (orig) => ({ ...(await orig<object>()), isBreachedPassword: vi.fn(async () => false) }));
import { isBreachedPassword } from "@/server/external/pwned-passwords";
import { getServerSession } from "next-auth";
import { getCurrentUserId } from "@/server/session";
import { changePassword } from "@/server/users";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { POST } from "./route";

const post = (body: unknown) =>
  new Request("http://localhost/api/account/password", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify(body) });

describe("POST /api/account/password", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue("u1"));
  afterEach(() => vi.clearAllMocks());

  it("requires sign-in", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    expect((await POST(post({ currentPassword: "a", newPassword: "long-enough-1" }))).status).toBe(401);
    expect(changePassword).not.toHaveBeenCalled();
  });
  it("rejects a short, unchanged or missing password", async () => {
    expect((await POST(post({ currentPassword: "old-password", newPassword: "short" }))).status).toBe(400);
    expect((await POST(post({ currentPassword: "same-password", newPassword: "same-password" }))).status).toBe(400);
    expect((await POST(post({ newPassword: "long-enough-1" }))).status).toBe(400);
    expect(changePassword).not.toHaveBeenCalled();
  });
  it("refuses a wrong current password", async () => {
    vi.mocked(changePassword).mockResolvedValue(false);
    expect((await POST(post({ currentPassword: "nope-nope", newPassword: "long-enough-1" }))).status).toBe(403);
  });
  it("answers 409 when another password change got in first", async () => {
    vi.mocked(changePassword).mockResolvedValue("conflict");
    expect((await POST(post({ currentPassword: "old-password", newPassword: "long-enough-1" }))).status).toBe(409);
  });
  it("refuses a breached new password with the plain-language 400 and changes nothing", async () => {
    vi.mocked(isBreachedPassword).mockResolvedValueOnce(true);
    const res = await POST(post({ currentPassword: "old-password", newPassword: "long-enough-1" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("This password has appeared in known data breaches. Please choose a different one.");
    expect(changePassword).not.toHaveBeenCalled();
  });
  it("does not look up a password that fails the cheap local checks", async () => {
    await POST(post({ currentPassword: "old-password", newPassword: "short" }));
    expect(isBreachedPassword).not.toHaveBeenCalled();
  });
  it("changes the password", async () => {
    vi.mocked(changePassword).mockResolvedValue(true);
    expect((await POST(post({ currentPassword: "old-password", newPassword: "long-enough-1" }))).status).toBe(204);
    expect(changePassword).toHaveBeenCalledWith("u1", "old-password", "long-enough-1");
  });
});

describe("POST /api/account/password attempt limit (F21-52)", () => {
  const signedInAs = (sessionKey: string) => vi.mocked(getServerSession).mockResolvedValue({ sessionKey } as never);
  const good = () => post({ currentPassword: "old-password", newPassword: "long-enough-1" });
  let n = 0;
  let user = "";
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    // The shared counter lives in the database and outlives clearAllLimits: a fresh user per case.
    user = `limit-password-${Date.now()}-${n++}`;
    vi.mocked(getCurrentUserId).mockResolvedValue(user);
    vi.mocked(changePassword).mockResolvedValue(false);
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.clearAllMocks();
  });

  it("another session using up its attempts leaves this session's attempts alone", async () => {
    signedInAs("thief");
    for (let i = 0; i < POLICIES["password-change"].limit; i++) expect((await POST(good())).status).toBe(403);
    expect((await POST(good())).status).toBe(429);
    signedInAs("owner");
    vi.mocked(changePassword).mockResolvedValue(true);
    expect((await POST(good())).status).toBe(204);
  });

  it("wrong passwords count against the account across sessions, so a copied cookie cannot rotate keys to keep guessing", async () => {
    const limit = POLICIES["login-email-failures"].limit;
    for (let i = 0; i < limit; i++) {
      signedInAs(`thief-${i}`);
      expect((await POST(good())).status).toBe(403);
    }
    signedInAs("owner");
    vi.mocked(changePassword).mockResolvedValue(true);
    expect((await POST(good())).status).toBe(429);
    expect(changePassword).toHaveBeenCalledTimes(limit);
  });

  it("counts only well-formed attempts", async () => {
    signedInAs("owner");
    const plain = () => new Request("http://localhost/api/account/password", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    for (let i = 0; i < 6; i++) {
      expect((await POST(plain())).status).toBe(415);
      expect((await POST(post({ newPassword: "short" }))).status).toBe(400);
    }
    expect((await POST(good())).status).toBe(403);
  });

  it("still limits tokens from before session ids, by user", async () => {
    vi.mocked(getServerSession).mockResolvedValue({} as never);
    for (let i = 0; i < POLICIES["password-change"].limit; i++) await POST(good());
    expect((await POST(good())).status).toBe(429);
  });
});
