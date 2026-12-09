// @vitest-environment jsdom
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { SignupForm } from "@/components/auth/SignupForm";

const userId = vi.hoisted(() => ({ current: null as string | null }));
vi.mock("@/server/session", () => ({ getCurrentUserId: async () => userId.current }));
vi.mock("@/server/auth", () => ({ googleConfigured: () => false }));
vi.mock("@/server/signup-guard", () => ({ issueSignupToken: () => "tok" }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`); } }));

function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) return node.map((n) => find(n, type)).find(Boolean) ?? null;
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<{ children?: ReactNode }>;
  return el.type === type ? (el as ReactElement<Record<string, unknown>>) : find(el.props.children, type);
}

describe("signup page", () => {
  it("hands the safe callbackUrl to the form and drops hostile ones (N1-1)", async () => {
    userId.current = null;
    const { default: SignupPage } = await import("./page");
    const ok = find(await SignupPage({ searchParams: Promise.resolve({ callbackUrl: "/invite/abc" }) } as never), SignupForm);
    expect(ok?.props.returnTo).toBe("/invite/abc");
    for (const bad of ["//evil.example", "https://evil.example", "/login"]) {
      const el = find(await SignupPage({ searchParams: Promise.resolve({ callbackUrl: bad }) } as never), SignupForm);
      expect(el?.props.returnTo).toBeNull();
    }
  });
  it("sends a signed-in visitor to the safe path, never an outside one", async () => {
    userId.current = "u1";
    const { default: SignupPage } = await import("./page");
    await expect(SignupPage({ searchParams: Promise.resolve({ callbackUrl: "/invite/abc" }) } as never)).rejects.toThrow("redirect:/invite/abc");
    await expect(SignupPage({ searchParams: Promise.resolve({ callbackUrl: "//evil.example" }) } as never)).rejects.toThrow("redirect:/trips");
  });
});
