import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`); }) }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/trips", () => ({ listTrips: vi.fn(async () => [{ id: "t1" }]) }));
vi.mock("@/server/invites", () => ({ listMyInvitations: vi.fn(async () => [{ id: "i1", tripName: "Coast" }]) }));
import { getCurrentUserId } from "@/server/session";
import { listMyInvitations } from "@/server/invites";
import TripsPage from "./page";

/** Every element in the rendered tree whose props satisfy the test. */
function find(node: unknown, test: (props: Record<string, unknown>) => boolean, out: unknown[] = []): unknown[] {
  if (!node || typeof node !== "object") return out;
  const el = node as { props?: Record<string, unknown> };
  if (el.props) {
    if (test(el.props)) out.push(node);
    for (const child of [el.props.children].flat()) find(child, test, out);
  }
  return out;
}

describe("trips page", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue(null));

  it("sends a signed-out visitor to log in and back", async () => {
    await expect(TripsPage()).rejects.toThrow("REDIRECT:/login?callbackUrl=%2Ftrips");
  });

  it("loads the account's email invitations next to its trips", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue("u1");
    const tree = await TripsPage();
    expect(listMyInvitations).toHaveBeenCalledWith("u1");
    expect(find(tree, (p) => Array.isArray(p.invitations))).toHaveLength(1);
    expect(find(tree, (p) => Array.isArray(p.trips))).toHaveLength(1);
  });
});
