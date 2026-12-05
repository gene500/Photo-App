// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ api: { createShare: vi.fn(), revokeShare: vi.fn(), shareStatus: vi.fn() } }));
import { api } from "@/lib/api-client";
import { ShareControl } from "./ShareControl";

const TOKEN = "t".repeat(43);

describe("ShareControl", () => {
  beforeEach(() => vi.clearAllMocks());

  it("explains the link, then creates it", async () => {
    vi.mocked(api.createShare).mockResolvedValue({ shareToken: TOKEN });
    const onChange = vi.fn();
    render(<ShareControl tripId="t1" shareToken={null} onChange={onChange} />);
    expect(screen.queryByText(/Anyone with the link/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(screen.getByText(/Anyone with the link can see this trip/)).toBeTruthy();
    // Everything the shared page shows is listed, and what it hides is said.
    const text = screen.getByText(/Anyone with the link can see this trip/).textContent ?? "";
    for (const shown of ["trip name and date", "start time", "stop names and locations", "parking spot or road end and trail line", "arrival and planned times", "light and priority", "shot notes and shot checklists", "ticked items"]) expect(text).toContain(shown);
    for (const hidden of ["Which stops you have visited", "stop photos", "Notes field"]) expect(text.toLowerCase()).toContain(hidden.toLowerCase());
    await userEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(api.createShare).toHaveBeenCalledWith("t1");
    expect(onChange).toHaveBeenCalledWith(TOKEN);
  });

  it("shows the link, copies it and revokes it", async () => {
    vi.mocked(api.revokeShare).mockResolvedValue(undefined);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onChange = vi.fn();
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    const url = `${window.location.origin}/s/${TOKEN}`;
    expect((screen.getByLabelText("Share link") as HTMLInputElement).value).toBe(url);
    await userEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith(url);
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    expect(api.revokeShare).not.toHaveBeenCalled(); // asks first
    await userEvent.click(screen.getByRole("button", { name: "Yes, revoke" }));
    expect(api.revokeShare).toHaveBeenCalledWith("t1");
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("Yes, revoke stays focusable while the request runs and ignores a second press", async () => {
    let finish!: () => void;
    vi.mocked(api.revokeShare).mockImplementation(() => new Promise<void>((r) => (finish = r)));
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await userEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    const yes = screen.getByRole("button", { name: "Yes, revoke" });
    await userEvent.click(yes);
    expect(yes.getAttribute("aria-disabled")).toBe("true");
    expect((yes as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(yes);
    await userEvent.click(yes);
    expect(api.revokeShare).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Yes, revoke" })).toBeNull());
  });

  it("says the link shows each stop's parking spot", async () => {
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(screen.getByText(/each stop.s parking spot/)).toBeTruthy();
  });

  it("Keep cancels the revoke, and the note says shot notes are shared", async () => {
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(screen.getByText(/shot notes and shot checklist/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.getByRole("button", { name: "Revoke link" })).toBeTruthy();
    expect(api.revokeShare).not.toHaveBeenCalled();
  });

  it.each([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    ["an outside press", () => userEvent.click(screen.getByText("outside"))],
    ["the Share button", () => userEvent.click(screen.getByRole("button", { name: "Share" }))],
  ])("forgets an unanswered Revoke link question when the panel is closed by %s (F27)", async (_how, close) => {
    render(<div><p>outside</p><ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} /></div>);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await userEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    await close();
    expect(screen.queryByRole("group", { name: "Share trip" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(screen.getByRole("button", { name: "Revoke link" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Yes, revoke" })).toBeNull();
    expect(api.revokeShare).not.toHaveBeenCalled();
  });

  it("moves focus to the link after Create link", async () => {
    vi.mocked(api.createShare).mockResolvedValue({ shareToken: TOKEN } as never);
    function Host() {
      const [t, setT] = useState<string | null>(null);
      return <ShareControl tripId="t1" shareToken={t} onChange={setT} />;
    }
    render(<Host />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await userEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Share link")));
  });

  it("shows an error when creating fails", async () => {
    vi.mocked(api.createShare).mockRejectedValue(new Error("Trip not found"));
    const onChange = vi.fn();
    render(<ShareControl tripId="t1" shareToken={null} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await userEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Trip not found");
    expect(onChange).not.toHaveBeenCalled();
  });

  describe("popover behaviour", () => {
    it("uses aria-expanded and aria-controls, moves focus in, and Escape returns it to the trigger", async () => {
      render(<ShareControl tripId="t1" shareToken={null} onChange={vi.fn()} />);
      const btn = screen.getByRole("button", { name: "Share" });
      expect(btn.getAttribute("aria-expanded")).toBe("false");
      await userEvent.click(btn);
      expect(btn.getAttribute("aria-expanded")).toBe("true");
      expect(document.getElementById(btn.getAttribute("aria-controls")!)).toBe(screen.getByRole("group", { name: "Share trip" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create link" }));
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("group", { name: "Share trip" })).toBeNull();
      expect(document.activeElement).toBe(btn);
    });

    it("closes on an outside press but not inside", async () => {
      render(<div><p>outside</p><ShareControl tripId="t1" shareToken={null} onChange={vi.fn()} /></div>);
      await userEvent.click(screen.getByRole("button", { name: "Share" }));
      await userEvent.click(screen.getByText(/Anyone with the link/));
      expect(screen.getByRole("group", { name: "Share trip" })).toBeTruthy();
      await userEvent.click(screen.getByText("outside"));
      expect(screen.queryByRole("group", { name: "Share trip" })).toBeNull();
    });
  });
});

describe("ShareControl announcements (F21-51)", () => {
  it("says the link was copied, in a status that was already there", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe("Link copied.");
  });
});

describe("ShareControl tells the owner when the link has used its daily amounts (T21 L9)", () => {
  beforeEach(() => vi.clearAllMocks());
  const quiet = { mapLoadsUsedUp: false, liveMapShown: true, mapImagesUsedUp: false };
  const open = async (answer: typeof quiet) => {
    vi.mocked(api.shareStatus).mockResolvedValue(answer);
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    expect(api.shareStatus).not.toHaveBeenCalled(); // only asked once the panel is open
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(api.shareStatus).toHaveBeenCalledWith("t1"));
  };

  it("says nothing for a quiet link", async () => {
    await open(quiet);
    expect(screen.queryByText(/has used its map/)).toBeNull();
  });

  it("says the map loads are used up while visitors still get the live map", async () => {
    await open({ ...quiet, mapLoadsUsedUp: true });
    expect(await screen.findByText(/This link has used its map loads for today\. People who open it still get the live map for now/)).toBeTruthy();
  });

  it("says visitors see the stop list instead, and that PDFs get a drawn map", async () => {
    await open({ mapLoadsUsedUp: true, liveMapShown: false, mapImagesUsedUp: true });
    expect(await screen.findByText(/This link has used its map loads for today, so people who open it see the stop list without a live map/)).toBeTruthy();
    expect(screen.getByText(/This link has used its map images for today, so PDFs downloaded from it get a simple drawn map/)).toBeTruthy();
  });

  it("stays quiet when the answer cannot be had", async () => {
    vi.mocked(api.shareStatus).mockRejectedValue(new Error("offline"));
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(api.shareStatus).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
