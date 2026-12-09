import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));
vi.mock("@/server/users", () => ({ deleteAccount: vi.fn(), setDisplayName: vi.fn(), REAUTH_REQUIRED: "reauth-required", ACCOUNT_GONE: "account-gone" }));
vi.mock("@/server/photos", () => ({ deletePhotoFile: vi.fn(async () => true) }));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
import { getServerSession } from "next-auth";
import { getAuthTime, getCurrentUserId } from "@/server/session";
import { deleteAccount, setDisplayName } from "@/server/users";
import { deletePhotoFile } from "@/server/photos";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { DELETE, PATCH } from "./route";

const del = (body: unknown) =>
  new Request("http://localhost/api/account", { method: "DELETE", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify(body) });

describe("DELETE /api/account", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue("u1"));
  afterEach(() => vi.clearAllMocks());

  it("requires sign-in", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    expect((await DELETE(del({ password: "x" }))).status).toBe(401);
    expect(deleteAccount).not.toHaveBeenCalled();
  });
  it("needs a password", async () => {
    expect((await DELETE(del({}))).status).toBe(400);
    expect(deleteAccount).not.toHaveBeenCalled();
  });
  it("refuses a wrong password", async () => {
    vi.mocked(deleteAccount).mockResolvedValue(null);
    expect((await DELETE(del({ password: "nope" }))).status).toBe(403);
    expect(deletePhotoFile).not.toHaveBeenCalled();
  });
  it("answers 204, like the first delete, when the account was already deleted by a concurrent request", async () => {
    vi.mocked(deleteAccount).mockResolvedValue("account-gone" as never);
    expect((await DELETE(del({ password: "x" }))).status).toBe(204);
    expect(deletePhotoFile).not.toHaveBeenCalled();
  });
  it("tells a stale Google session to sign in again", async () => {
    vi.mocked(deleteAccount).mockResolvedValue("reauth-required" as never);
    const res = await DELETE(del({ confirmEmail: "a@b.com" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Please sign in again to delete your account", reason: "reauth" });
    expect(deletePhotoFile).not.toHaveBeenCalled();
  });
  it("passes the sign-in time to the check", async () => {
    vi.mocked(getAuthTime).mockResolvedValue(1234);
    vi.mocked(deleteAccount).mockResolvedValue({ photoUrls: [] });
    await DELETE(del({ confirmEmail: "a@b.com" }));
    expect(deleteAccount).toHaveBeenCalledWith("u1", { confirmEmail: "a@b.com", authTime: 1234 });
  });
  it("deletes the account and its photo files", async () => {
    vi.mocked(deleteAccount).mockResolvedValue({ photoUrls: ["/api/uploads/a.jpg", "/api/uploads/b.jpg"] });
    expect((await DELETE(del({ password: "right" }))).status).toBe(204);
    expect(deleteAccount).toHaveBeenCalledWith("u1", expect.objectContaining({ password: "right" }));
    expect(deletePhotoFile).toHaveBeenCalledTimes(2);
  });
});

describe("DELETE /api/account attempt limit (F21-52)", () => {
  const signedInAs = (sessionKey: string) => vi.mocked(getServerSession).mockResolvedValue({ sessionKey } as never);
  let n = 0;
  let user = "";
  beforeEach(() => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    // The shared counter lives in the database and outlives clearAllLimits: a fresh user per case.
    user = `limit-delete-${Date.now()}-${n++}`;
    vi.mocked(getCurrentUserId).mockResolvedValue(user);
    vi.mocked(deleteAccount).mockResolvedValue(null);
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.clearAllMocks();
  });

  it("another session using up its attempts leaves this session's attempts alone", async () => {
    signedInAs("thief");
    for (let i = 0; i < POLICIES["account-delete"].limit; i++) expect((await DELETE(del({ password: "guess" }))).status).toBe(403);
    expect((await DELETE(del({ password: "guess" }))).status).toBe(429);
    signedInAs("owner");
    vi.mocked(deleteAccount).mockResolvedValue({ photoUrls: [] });
    expect((await DELETE(del({ password: "right" }))).status).toBe(204);
  });

  it("wrong passwords count against the account across sessions, so a copied cookie cannot rotate keys to keep guessing", async () => {
    const limit = POLICIES["login-email-failures"].limit;
    for (let i = 0; i < limit; i++) {
      signedInAs(`thief-${i}`);
      expect((await DELETE(del({ password: "guess" }))).status).toBe(403);
    }
    signedInAs("owner");
    vi.mocked(deleteAccount).mockResolvedValue({ photoUrls: [] });
    expect((await DELETE(del({ password: "right" }))).status).toBe(429);
    expect(deleteAccount).toHaveBeenCalledTimes(limit);
  });

  it("counts only well-formed attempts", async () => {
    signedInAs("owner");
    const plain = () => new Request("http://localhost/api/account", { method: "DELETE", headers: { "Content-Type": "text/plain" }, body: "{}" });
    for (let i = 0; i < 6; i++) {
      expect((await DELETE(plain())).status).toBe(415);
      expect((await DELETE(del({}))).status).toBe(400);
    }
    expect((await DELETE(del({ password: "guess" }))).status).toBe(403);
  });
});

const patch = (body: unknown) =>
  new Request("http://localhost/api/account", { method: "PATCH", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify(body) });

describe("PATCH /api/account (display name)", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue("u1"));
  afterEach(() => vi.clearAllMocks());

  it("requires sign-in", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    expect((await PATCH(patch({ name: "Ann" }))).status).toBe(401);
    expect(setDisplayName).not.toHaveBeenCalled();
  });
  it("saves the trimmed name and answers with it", async () => {
    const res = await PATCH(patch({ name: "  Ann  " }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "Ann" });
    expect(setDisplayName).toHaveBeenCalledWith("u1", "Ann");
  });
  it("an empty name clears it", async () => {
    expect(await (await PATCH(patch({ name: "" }))).json()).toEqual({ name: null });
    expect(setDisplayName).toHaveBeenCalledWith("u1", null);
  });
  it("cleans bidi and hidden characters, and an all-invisible name clears it", async () => {
    expect(await (await PATCH(patch({ name: "\u202Eabc" }))).json()).toEqual({ name: "abc" });
    expect(setDisplayName).toHaveBeenLastCalledWith("u1", "abc");
    expect(await (await PATCH(patch({ name: "\u200B" }))).json()).toEqual({ name: null });
    expect(setDisplayName).toHaveBeenLastCalledWith("u1", null);
  });
  it("refuses a long name and other fields", async () => {
    for (const body of [{ name: "x".repeat(61) }, { name: "a", email: "b@c.d" }, {}]) expect((await PATCH(patch(body))).status).toBe(400);
    expect(setDisplayName).not.toHaveBeenCalled();
  });
});
