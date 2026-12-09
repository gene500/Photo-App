// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn(), getProviders: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { signup: vi.fn() },
}));
import { getProviders, signIn } from "next-auth/react";
import { api, ApiError } from "@/lib/api-client";
import { SignupForm } from "./SignupForm";

async function submit() {
  await userEvent.type(screen.getByLabelText("Email"), "ann@example.com");
  await userEvent.type(screen.getByLabelText("Password"), "correct-horse");
  await userEvent.click(screen.getByRole("button", { name: "Create account" }));
}

describe("SignupForm", () => {
  it("submits by POST if used before the page is interactive, so a password never lands in the URL", () => {
    const { container } = render(<SignupForm />);
    expect(container.querySelector("form")?.getAttribute("method")).toBe("post");
  });
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(getProviders).mockResolvedValue({ credentials: {} } as never); });

  it("shows the server's validation message", async () => {
    vi.mocked(api.signup).mockRejectedValue(new ApiError(409, "An account with that email already exists"));
    render(<SignupForm />);
    await submit();
    expect((await screen.findByRole("alert")).textContent).toBe("An account with that email already exists");
  });

  it("signs in and navigates after creating the account", async () => {
    vi.mocked(api.signup).mockResolvedValue({ user: { id: "u1", email: "ann@example.com" } });
    vi.mocked(signIn).mockResolvedValue({ ok: true, error: undefined, status: 200, url: "/trips" } as never);
    render(<SignupForm />);
    await submit();
    expect(signIn).toHaveBeenCalledWith("credentials", { email: "ann@example.com", password: "correct-horse", redirect: false });
    expect(push).toHaveBeenCalledWith("/trips");
  });

  it("goes back to the safe path it was given after signing up, and ignores a hostile one (N1-1)", async () => {
    vi.mocked(api.signup).mockResolvedValue({ user: { id: "u1", email: "ann@example.com" } });
    vi.mocked(signIn).mockResolvedValue({ ok: true, error: undefined, status: 200, url: "/trips" } as never);
    const { unmount } = render(<SignupForm returnTo="/invite/abc" />);
    await submit();
    expect(push).toHaveBeenCalledWith("/invite/abc");
    unmount();
    for (const bad of ["//evil.example", "https://evil.example"]) {
      push.mockClear();
      const r = render(<SignupForm returnTo={bad} />);
      await submit();
      expect(push).toHaveBeenCalledWith("/trips");
      expect(screen.getByRole("link", { name: "Log in" }).getAttribute("href")).toBe("/login");
      r.unmount();
    }
  });

  it("passes the return path to the Google button and the Log in link (N1-1)", async () => {
    render(<SignupForm google returnTo="/invite/abc" />);
    expect(screen.getByRole("link", { name: "Log in" }).getAttribute("href")).toBe("/login?callbackUrl=%2Finvite%2Fabc");
    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(signIn).toHaveBeenCalledWith("google", { callbackUrl: "/invite/abc" });
  });

  it("keeps keyboard focus on the submit button after a signup error", async () => {
    vi.mocked(api.signup).mockRejectedValue(new ApiError(400, "Email already in use"));
    render(<SignupForm />);
    await submit();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create account" }));
  });

  it("keeps the form and shows a message when the providers endpoint fails after signup", async () => {
    vi.mocked(api.signup).mockResolvedValue({ user: { id: "u1", email: "ann@example.com" } });
    vi.mocked(getProviders).mockResolvedValue(null as never);
    render(<SignupForm />);
    await submit();
    expect((await screen.findByRole("alert")).textContent).toMatch(/signing in failed/i);
    expect(signIn).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("ann@example.com");
  });

  it("asks for a fresh form token after a used one is refused, and sends it on the next try", async () => {
    vi.mocked(api.signup).mockRejectedValue(new ApiError(400, "This form has already been used. Please wait a moment and try again", "token-used"));
    const { rerender } = render(<SignupForm formToken="first" />);
    await submit();
    expect((await screen.findByRole("alert")).textContent).toMatch(/already been used/);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The refreshed page passes a new token; what was typed stays.
    rerender(<SignupForm formToken="second" />);
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("ann@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(vi.mocked(api.signup).mock.calls[1]![2]).toMatchObject({ formToken: "second" });
  });

  it("asks for a fresh form token when the account was created but signing in failed", async () => {
    vi.mocked(api.signup).mockResolvedValue({ user: { id: "u1", email: "ann@example.com" } });
    vi.mocked(getProviders).mockResolvedValue(null as never);
    render(<SignupForm formToken="first" />);
    await submit();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not reload the page data after an ordinary refusal", async () => {
    vi.mocked(api.signup).mockRejectedValue(new ApiError(409, "An account with that email already exists"));
    render(<SignupForm formToken="first" />);
    await submit();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });
});
