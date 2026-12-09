// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { acceptInvite: vi.fn(), declineInvite: vi.fn() } }));
import { ApiError, api } from "@/lib/api-client";
import type { MyInvitation } from "@/lib/types";
import { InvitationsList } from "./InvitationsList";

const inv = (id: string, tripName: string): MyInvitation => ({ id, tripId: `t-${id}`, tripName, from: { name: "Olive", email: "olive@example.com", emailVerified: true }, expiresAt: "2026-12-13T00:00:00Z" });

describe("InvitationsList", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders nothing when there are no invitations", () => {
    const { container } = render(<InvitationsList invitations={[]} />);
    expect(container.textContent).toBe("");
  });

  it("lists each invitation with the trip, who invited and Accept and Decline buttons named for the trip", () => {
    render(<InvitationsList invitations={[inv("a", "Coast"), inv("b", "Desert")]} />);
    expect(screen.getByRole("heading", { name: "Invitations" })).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain("Coast");
    expect(items[0]!.textContent).toContain("Invited by Olive");
    expect(items[0]!.textContent).toContain("olive@example.com");
    expect(items[0]!.textContent).toContain("Invited by Olive, olive@example.com");
    expect(items[0]!.textContent).not.toMatch(/\(.*\(/);
    expect(items[0]!.querySelector("bdi")?.textContent).toBe("Olive");
    expect(screen.getByRole("button", { name: "Accept invitation to Coast" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline invitation to Desert" })).toBeTruthy();
  });

  it("marks only the invitations whose inviter's email is not Google-verified", () => {
    const bad = { ...inv("b", "Desert"), from: { name: "Boss", email: "boss@corp.example", emailVerified: false } };
    render(<InvitationsList invitations={[inv("a", "Coast"), bad]} />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]!.textContent).not.toContain("not verified");
    expect(items[1]!.textContent).toContain("(email not verified)");
  });

  it("accepts by the invitation's id and opens the trip", async () => {
    vi.mocked(api.acceptInvite).mockResolvedValue({ tripId: "t-a", joined: true });
    render(<InvitationsList invitations={[inv("a", "Coast")]} />);
    await userEvent.click(screen.getByRole("button", { name: "Accept invitation to Coast" }));
    expect(api.acceptInvite).toHaveBeenCalledWith({ inviteId: "a" });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/trips/t-a"));
  });

  it("declines, removes the row, announces it, and leaves only the announcement when the last one goes", async () => {
    vi.mocked(api.declineInvite).mockResolvedValue(undefined);
    render(<InvitationsList invitations={[inv("a", "Coast")]} />);
    await userEvent.click(screen.getByRole("button", { name: "Decline invitation to Coast" }));
    expect(api.declineInvite).toHaveBeenCalledWith("a");
    await waitFor(() => expect(screen.queryByRole("button", { name: /Decline/ })).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("Declined the invitation to Coast.");
    expect(refresh).toHaveBeenCalled();
  });

  it("explains a refusal in plain words and keeps the row", async () => {
    vi.mocked(api.acceptInvite).mockRejectedValue(new ApiError(404, "This invitation is not valid"));
    render(<InvitationsList invitations={[inv("a", "Coast")]} />);
    await userEvent.click(screen.getByRole("button", { name: "Accept invitation to Coast" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/no longer available/);
    expect(within(screen.getByRole("list")).getByText("Coast")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it("shows a full trip (409) as the server says it", async () => {
    vi.mocked(api.acceptInvite).mockRejectedValue(new ApiError(409, "A trip can have at most 10 editors"));
    render(<InvitationsList invitations={[inv("a", "Coast")]} />);
    await userEvent.click(screen.getByRole("button", { name: "Accept invitation to Coast" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at most 10 editors");
  });
});
