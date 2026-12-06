import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/users", () => ({
  createUser: vi.fn(),
  isSignupTicketUsed: vi.fn(async () => false),
  DuplicateEmailError: class extends Error {},
  SignupTokenUsedError: class extends Error {},
}));
vi.mock("@/server/shared-limit", () => ({ enforceSharedLimit: vi.fn(async () => {}) }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/external/pwned-passwords", async (orig) => ({ ...(await orig<object>()), isBreachedPassword: vi.fn(async () => false) }));
import { issueSignupToken } from "@/server/signup-guard";
import { isBreachedPassword } from "@/server/external/pwned-passwords";
import { enforceSharedLimit } from "@/server/shared-limit";
import { createUser } from "@/server/users";
import { POST } from "./route";

const post = (password: string) =>
  new Request("http://localhost/api/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "a@example.com", password, formToken: issueSignupToken(Date.now() - 60_000) }),
  });

beforeEach(() => {
  vi.mocked(createUser).mockReset();
  vi.mocked(createUser).mockResolvedValue({ id: "u1", email: "a@example.com" } as never);
  vi.mocked(isBreachedPassword).mockClear();
});
afterEach(() => vi.clearAllMocks());

describe("POST /api/signup breached-password check", () => {
  it("creates the account when the password is not breached", async () => {
    expect((await POST(post("long-enough-1"))).status).toBe(201);
    expect(isBreachedPassword).toHaveBeenCalledWith("long-enough-1");
  });
  it("refuses a breached password with the plain-language 400 and creates nothing", async () => {
    vi.mocked(isBreachedPassword).mockResolvedValueOnce(true);
    const res = await POST(post("long-enough-1"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("This password has appeared in known data breaches. Please choose a different one.");
    expect(createUser).not.toHaveBeenCalled();
  });
  it("does not look up a password that fails the cheap local checks", async () => {
    expect((await POST(post("short"))).status).toBe(400);
    expect(isBreachedPassword).not.toHaveBeenCalled();
  });
  it("does not look up when the rate limit refuses", async () => {
    vi.mocked(enforceSharedLimit).mockRejectedValueOnce(Object.assign(new Error("slow"), { status: 429 }));
    await POST(post("long-enough-1"));
    expect(isBreachedPassword).not.toHaveBeenCalled();
  });
});
