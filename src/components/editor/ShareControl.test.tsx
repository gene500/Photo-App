// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ api: { createShare: vi.fn(), revokeShare: vi.fn() } }));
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
