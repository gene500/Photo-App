// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", async (orig) => ({
  ...(await orig<typeof import("@/lib/api-client")>()),
  api: { getTrip: vi.fn(), tripInvites: vi.fn(), createInvite: vi.fn(), revokeInvite: vi.fn(), removeMember: vi.fn(), leaveTrip: vi.fn(), tripActivity: vi.fn() },
}));
import { ApiError, api } from "@/lib/api-client";
import type { TripMember } from "@/lib/types";
import { PeopleControl } from "./PeopleControl";

const members: TripMember[] = [
  { id: "u1", name: "Olive", email: "olive@example.com", role: "owner" },
  { id: "u2", name: "Ed", email: "ed@example.com", role: "editor" },
];
const TOKEN = "k".repeat(43);
const invite = { id: "i1", email: null, createdAt: "2026-12-06T00:00:00Z", expiresAt: "2026-12-13T00:00:00Z", maxUses: 5, uses: 1 };

async function open() {
  await userEvent.click(screen.getByRole("button", { name: "People" }));
  return screen.getByRole("group", { name: "People on this trip" });
}

describe("PeopleControl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getTrip).mockResolvedValue({ trip: { members } } as never);
    vi.mocked(api.tripInvites).mockResolvedValue({ invites: [] });
    vi.mocked(api.tripActivity).mockResolvedValue({ activity: [] });
  });

  it("marks an email that is not Google-verified, and only that one (SEC2-C1)", async () => {
    const mixed: TripMember[] = [{ ...members[0]!, emailVerified: true }, { ...members[1]!, emailVerified: false }];
    vi.mocked(api.getTrip).mockResolvedValue({ trip: { members: mixed } } as never);
    render(<PeopleControl tripId="t1" role="owner" members={mixed} onLeft={vi.fn()} />);
    const panel = await open();
    const items = within(panel).getAllByRole("listitem").filter((li) => li.getAttribute("data-member"));
    expect(items[0]!.textContent).not.toContain("not verified");
    expect(items[1]!.textContent).toContain("email not verified");
  });

  it("lists the owner first with name, email and role, and refreshes the list when opened", async () => {
    render(<PeopleControl tripId="t1" role="owner" members={[members[1]!, members[0]!]} onLeft={vi.fn()} />);
    const panel = await open();
    const items = within(panel).getAllByRole("listitem").filter((li) => li.getAttribute("data-member"));
    expect(items.map((li) => li.getAttribute("data-member"))).toEqual(["u1", "u2"]);
    expect(items[0]!.textContent).toContain("Olive");
    expect(items[0]!.textContent).toContain("olive@example.com");
    expect(items[0]!.textContent).toContain("Owner");
    expect(items[1]!.textContent).toContain("Editor");
    await waitFor(() => expect(api.getTrip).toHaveBeenCalledWith("t1"));
    expect(api.tripActivity).not.toHaveBeenCalled(); // only when "Recent changes" is opened
  });

  it("shows an editor the members and Leave, but no invite or remove controls, and asks the server nothing about invites", async () => {
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    expect(within(panel).getByRole("button", { name: "Leave this trip" })).toBeTruthy();
    expect(within(panel).queryByLabelText("Invite by email")).toBeNull();
    expect(within(panel).queryByRole("button", { name: /Create invite link/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(api.tripInvites).not.toHaveBeenCalled();
  });

  it("asks before leaving, then leaves and tells the page", async () => {
    vi.mocked(api.leaveTrip).mockResolvedValue(undefined);
    const onLeft = vi.fn();
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={onLeft} />);
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Leave this trip" }));
    expect(api.leaveTrip).not.toHaveBeenCalled();
    expect(screen.getByText(/You will lose access/)).toBeTruthy();
    expect(screen.queryByText(/photos/)).toBeNull(); // editors cannot upload photos
    await userEvent.click(screen.getByRole("button", { name: "Stay" }));
    expect(api.leaveTrip).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Leave this trip" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes, leave" }));
    expect(api.leaveTrip).toHaveBeenCalledWith("t1");
    await waitFor(() => expect(onLeft).toHaveBeenCalled());
  });

  it("invites by email, showing a server refusal as an alert", async () => {
    vi.mocked(api.createInvite).mockRejectedValueOnce(new ApiError(409, "A trip can have at most 20 pending invitations"));
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.type(within(panel).getByLabelText("Invite by email"), "new@example.com");
    await userEvent.click(within(panel).getByRole("button", { name: "Invite" }));
    expect(api.createInvite).toHaveBeenCalledWith("t1", { email: "new@example.com" });
    expect((await screen.findByRole("alert")).textContent).toContain("at most 20 pending invitations");
    vi.mocked(api.createInvite).mockResolvedValueOnce({ invite: { ...invite, email: "new@example.com", maxUses: 1, uses: 0 }, token: TOKEN });
    await userEvent.click(within(panel).getByRole("button", { name: "Invite" }));
    expect(await screen.findByText(/Invited new@example.com/)).toBeTruthy();
    expect((within(panel).getByLabelText("Invite by email") as HTMLInputElement).value).toBe("");
    // No email is sent, and the screen says so; the token of an email invitation is never shown.
    expect(panel.textContent).toContain("No email is sent");
    expect(panel.textContent).not.toContain(TOKEN);
  });

  it("checks the email in the form before asking the server, and ties the message to the field", async () => {
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    const field = within(panel).getByLabelText("Invite by email");
    await userEvent.type(field, "not-an-email");
    await userEvent.click(within(panel).getByRole("button", { name: "Invite" }));
    expect(api.createInvite).not.toHaveBeenCalled();
    const msg = within(panel).getByText("Enter a valid email address");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toContain(msg.id);
  });

  it("creates an invite link with the chosen limits, shows it once with a warning and a Copy button", async () => {
    vi.mocked(api.createInvite).mockResolvedValue({ invite, token: TOKEN });
    vi.mocked(api.tripInvites).mockResolvedValue({ invites: [invite] });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.selectOptions(within(panel).getByLabelText("Most people who can use it"), "10");
    await userEvent.selectOptions(within(panel).getByLabelText("Expires after"), "30");
    await userEvent.click(within(panel).getByRole("button", { name: "Create invite link" }));
    expect(api.createInvite).toHaveBeenCalledWith("t1", { maxUses: 10, expiresInDays: 30 });
    const url = `${window.location.origin}/invite/${TOKEN}`;
    expect((await within(panel).findByLabelText("Invite link") as HTMLInputElement).value).toBe(url);
    expect(panel.textContent).toMatch(/Anyone with this link can join this trip until it expires or runs out/);
    expect(panel.textContent).toMatch(/shown only once/);
    await userEvent.click(within(panel).getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith(url);
    expect(within(panel).getByRole("button", { name: "Copied" })).toBeTruthy();
    // Gone once dismissed.
    await userEvent.click(within(panel).getByRole("button", { name: "Done" }));
    expect(within(panel).queryByLabelText("Invite link")).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("forgets the link when the panel is closed", async () => {
    vi.mocked(api.createInvite).mockResolvedValue({ invite, token: TOKEN });
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.click(within(panel).getByRole("button", { name: "Create invite link" }));
    await within(panel).findByLabelText("Invite link");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "People on this trip" })).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "People" }));
  });

  it("lists pending invitations and revokes one", async () => {
    vi.mocked(api.tripInvites).mockResolvedValue({ invites: [{ ...invite, id: "i2", email: "wait@example.com", maxUses: 1, uses: 0 }, invite] });
    vi.mocked(api.revokeInvite).mockResolvedValue(undefined);
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    expect(await within(panel).findByText("wait@example.com")).toBeTruthy();
    expect(within(panel).getByText(/Link, 1 of 5 used/)).toBeTruthy();
    vi.mocked(api.tripInvites).mockResolvedValue({ invites: [invite] });
    await userEvent.click(within(panel).getByRole("button", { name: "Revoke invitation for wait@example.com" }));
    expect(api.revokeInvite).toHaveBeenCalledWith("t1", "i2");
    await waitFor(() => expect(within(panel).queryByText("wait@example.com")).toBeNull());
    expect(await within(panel).findByText("Invitation revoked.")).toBeTruthy();
  });

  it("removes an editor after asking", async () => {
    vi.mocked(api.removeMember).mockResolvedValue(undefined);
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    expect(within(panel).queryByRole("button", { name: "Remove Olive" })).toBeNull(); // not the owner
    await userEvent.click(within(panel).getByRole("button", { name: "Remove Ed" }));
    expect(api.removeMember).not.toHaveBeenCalled();
    expect(within(panel).getByText(/Every open invitation to this trip, links and emails, is cancelled/)).toBeTruthy();
    await userEvent.click(within(panel).getByRole("button", { name: "Yes, remove Ed" }));
    expect(api.removeMember).toHaveBeenCalledWith("t1", "u2");
    await waitFor(() => expect(within(panel).queryByText("ed@example.com")).toBeNull());
  });

  it("tells the owner an email invitation needs a Google sign-in with that address, and no longer offers sign-up", async () => {
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    const help = panel.textContent ?? "";
    expect(help).toMatch(/must sign in with Google using this address/);
    expect(help).toMatch(/Anyone else needs a link/);
    expect(help).not.toMatch(/sign up with it/);
  });

  it("isolates names with bdi in the people list and the recent changes", async () => {
    vi.mocked(api.tripActivity).mockResolvedValue({ activity: [{ id: "a1", userName: "Ed", kind: "stop_added", stopName: "Lake", createdAt: "2026-12-06T10:00:00Z" }] });
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    expect(Array.from(panel.querySelectorAll("li[data-member] bdi")).map((b) => b.textContent)).toEqual(["Olive", "Ed"]);
    await userEvent.click(within(panel).getByRole("button", { name: "Recent changes" }));
    const list = await within(panel).findByRole("list", { name: "Recent changes" });
    expect(list.querySelector("bdi")?.textContent).toBe("Ed");
  });

  it("R5C-4: the three member wordings; a removed person's name sits isolated inside the quotes", async () => {
    const evil = "Bob” from the trip. Carol deleted “Day 1";
    vi.mocked(api.tripActivity).mockResolvedValue({
      activity: [
        { id: "m1", userName: "Olive", kind: "member_removed", stopName: evil, createdAt: "2026-12-06T10:00:00Z" },
        { id: "m2", userName: "Ed", kind: "member_left", stopName: null, createdAt: "2026-12-06T09:00:00Z" },
        { id: "m3", userName: "Ann", kind: "member_joined", stopName: null, createdAt: "2026-12-06T08:00:00Z" },
        { id: "m4", userName: "Olive", kind: "member_removed", stopName: null, createdAt: "2026-12-06T07:00:00Z" },
      ],
    });
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.click(within(panel).getByRole("button", { name: "Recent changes" }));
    const list = await within(panel).findByRole("list", { name: "Recent changes" });
    const items = within(list).getAllByRole("listitem");
    expect(items[0]!.textContent).toContain(`Olive removed “${evil}” from the trip`);
    expect(Array.from(items[0]!.querySelectorAll("bdi")).map((b) => b.textContent)).toEqual(["Olive", evil]);
    expect(items[1]!.textContent).toContain("Ed left the trip");
    expect(items[2]!.textContent).toContain("Ann joined the trip");
    expect(items[3]!.textContent).toContain("Olive removed a person from the trip");
  });

  it("shows an error right under the invite form, before the link section (N2-1)", async () => {
    vi.mocked(api.createInvite).mockRejectedValueOnce(new ApiError(429, "Too many requests. Slow down a little."));
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.type(within(panel).getByLabelText("Invite by email"), "x@example.com");
    await userEvent.click(within(panel).getByRole("button", { name: "Invite" }));
    const alert = await screen.findByRole("alert");
    const linkHeading = within(panel).getByRole("heading", { name: "Invite with a link" });
    expect(alert.compareDocumentPosition(linkHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the remove confirmation buttons short, with the name in the accessible name (N3-1)", async () => {
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.click(within(panel).getByRole("button", { name: "Remove Ed" }));
    expect(within(panel).getByRole("button", { name: "Yes, remove Ed" }).textContent).toBe("Yes, remove");
  });

  it("says plainly when the server refuses (403, 404, 429)", async () => {
    vi.mocked(api.removeMember).mockRejectedValueOnce(new ApiError(404, "Member not found"));
    render(<PeopleControl tripId="t1" role="owner" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.click(within(panel).getByRole("button", { name: "Remove Ed" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Yes, remove Ed" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/no longer available/);
    vi.mocked(api.createInvite).mockRejectedValueOnce(new ApiError(429, "Too many requests. Slow down a little."));
    await userEvent.click(within(panel).getByRole("button", { name: "Create invite link" }));
    expect((await screen.findAllByRole("alert")).some((a) => /Slow down a little/.test(a.textContent ?? ""))).toBe(true);
  });

  it("loads Recent changes only when opened, once per opening, as plain sentences", async () => {
    vi.mocked(api.tripActivity).mockResolvedValue({
      activity: [
        { id: "a1", userName: "Ed", kind: "stop_added", stopName: "Lake", createdAt: "2026-12-06T10:00:00Z" },
        { id: "a2", userName: "Ed", kind: "stop_deleted", stopName: null, createdAt: "2026-12-06T09:00:00Z" },
        { id: "a3", userName: "Olive", kind: "stops_reordered", stopName: null, createdAt: "2026-12-06T08:00:00Z" },
        { id: "a4", userName: "Olive", kind: "stop_changed", stopName: "Pass", createdAt: "2026-12-06T07:00:00Z" },
        { id: "a5", userName: "Olive", kind: "trip_changed", stopName: null, createdAt: "2026-12-06T06:00:00Z" },
      ],
    });
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    const toggle = within(panel).getByRole("button", { name: "Recent changes" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(api.tripActivity).toHaveBeenCalledTimes(1);
    const list = await within(panel).findByRole("list", { name: "Recent changes" });
    const text = list.textContent ?? "";
    for (const s of ["Ed added “Lake”", "Ed deleted a stop", "Olive reordered the stops", "Olive changed “Pass”", "Olive changed the trip details"]) expect(text).toContain(s);
    await userEvent.click(toggle); // collapse, no more requests
    await userEvent.click(toggle);
    expect(api.tripActivity).toHaveBeenCalledTimes(2);
  });

  it("says when nothing has changed yet, and when the list cannot be loaded", async () => {
    render(<PeopleControl tripId="t1" role="editor" members={members} onLeft={vi.fn()} />);
    const panel = await open();
    await userEvent.click(within(panel).getByRole("button", { name: "Recent changes" }));
    expect(await within(panel).findByText("No changes yet.")).toBeTruthy();
    await userEvent.click(within(panel).getByRole("button", { name: "Recent changes" }));
    vi.mocked(api.tripActivity).mockRejectedValueOnce(new ApiError(429, "Too many requests. Slow down a little."));
    await userEvent.click(within(panel).getByRole("button", { name: "Recent changes" }));
    expect((await within(panel).findAllByRole("alert"))[0]!.textContent).toMatch(/Slow down a little/);
  });
});
