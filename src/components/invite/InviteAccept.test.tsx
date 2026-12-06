// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.fn(); // the router's replace: opening the trip does not leave the invite page in the history

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: push, push: vi.fn() }) }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { acceptInvite: vi.fn() } }));
import { ApiError, api } from "@/lib/api-client";
import { InviteAccept } from "./InviteAccept";

const TOKEN = "z".repeat(43);

describe("InviteAccept", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows nothing about the trip, only a plain Join button", () => {
    render(<InviteAccept token={TOKEN} />);
    expect(screen.getByRole("heading", { name: "Join this trip" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join this trip" })).toBeTruthy();
    expect(screen.getByText(/can see and edit its stops/)).toBeTruthy();
    expect(api.acceptInvite).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("takes the token out of the address bar once loaded, and still sends it", async () => {
    window.history.replaceState(null, "", `/invite/${TOKEN}`);
    vi.mocked(api.acceptInvite).mockResolvedValue({ tripId: "t9", joined: true });
    render(<InviteAccept token={TOKEN} />);
    expect(window.location.pathname).toBe("/invite");
    expect(window.location.href).not.toContain(TOKEN);
    await userEvent.click(screen.getByRole("button", { name: "Join this trip" }));
    expect(api.acceptInvite).toHaveBeenCalledWith({ token: TOKEN });
  });

  it("posts the token (never in a URL) and goes to the trip", async () => {
    vi.mocked(api.acceptInvite).mockResolvedValue({ tripId: "t9", joined: true });
    render(<InviteAccept token={TOKEN} />);
    await userEvent.click(screen.getByRole("button", { name: "Join this trip" }));
    expect(api.acceptInvite).toHaveBeenCalledWith({ token: TOKEN });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/trips/t9"));
  });

  it("ignores a second press while the request runs", async () => {
    let done!: (v: { tripId: string; joined: boolean }) => void;
    vi.mocked(api.acceptInvite).mockImplementation(() => new Promise((r) => (done = r)));
    render(<InviteAccept token={TOKEN} />);
    const btn = screen.getByRole("button", { name: "Join this trip" });
    await userEvent.click(btn);
    await userEvent.click(btn);
    expect(api.acceptInvite).toHaveBeenCalledTimes(1);
    done({ tripId: "t9", joined: false });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/trips/t9"));
  });

  it("gives one friendly message, without a reason, for the generic not-valid answer", async () => {
    vi.mocked(api.acceptInvite).mockRejectedValue(new ApiError(404, "This invitation is not valid"));
    render(<InviteAccept token={TOKEN} />);
    await userEvent.click(screen.getByRole("button", { name: "Join this trip" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This invitation can't be used.");
    expect(alert.textContent).not.toMatch(/expired|used up|revoked|another account/i);
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Go to your trips" }).getAttribute("href")).toBe("/trips");
  });

  it("shows a full trip (409) and too many attempts (429) in the server's words", async () => {
    vi.mocked(api.acceptInvite).mockRejectedValueOnce(new ApiError(409, "A trip can have at most 10 editors"));
    render(<InviteAccept token={TOKEN} />);
    await userEvent.click(screen.getByRole("button", { name: "Join this trip" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at most 10 editors");
    vi.mocked(api.acceptInvite).mockRejectedValueOnce(new ApiError(429, "Too many attempts. Try again later."));
    await userEvent.click(screen.getByRole("button", { name: "Join this trip" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Too many attempts"));
  });

  it("an unusable token shape shows the same message without a request", () => {
    render(<InviteAccept token="short" />);
    expect(screen.getByRole("alert").textContent).toContain("This invitation can't be used.");
    expect(screen.queryByRole("button", { name: "Join this trip" })).toBeNull();
  });
});
