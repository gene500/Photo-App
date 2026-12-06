import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`); }) }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/components/invite/InviteAccept", () => ({ InviteAccept: () => null }));
import { getCurrentUserId } from "@/server/session";
import InvitePage, { metadata } from "./page";

const TOKEN = "a".repeat(43);
const props = (token: string) => ({ params: Promise.resolve({ token }) }) as never;

describe("invite page", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue(null));

  it("sends a signed-out visitor through login and back to the same invite", async () => {
    await expect(InvitePage(props(TOKEN))).rejects.toThrow(`REDIRECT:/login?callbackUrl=${encodeURIComponent(`/invite/${TOKEN}`)}`);
  });

  it("encodes an odd token in the path it returns to, so it cannot point at another page", async () => {
    await expect(InvitePage(props("../settings"))).rejects.toThrow(`REDIRECT:/login?callbackUrl=${encodeURIComponent(`/invite/${encodeURIComponent("../settings")}`)}`);
  });

  it("hands the token to the client component for a signed-in visitor, without looking the invitation up", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue("u1");
    const el = (await InvitePage(props(TOKEN))) as { props: { token: string } };
    expect(el.props.token).toBe(TOKEN);
  });

  it("is never indexed and never sends the address on as a referrer", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
    expect(String(metadata.title)).not.toContain(TOKEN);
  });
});
