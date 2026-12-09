// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ api: { uploadPhoto: vi.fn(), removePhoto: vi.fn() } }));
const useWeatherLine = vi.fn();
vi.mock("@/lib/use-weather", () => ({ useWeatherLine: (...a: unknown[]) => useWeatherLine(...a) }));
import { api } from "@/lib/api-client";
import { MAX_PHOTO_BYTES } from "@/lib/photo-rules";
import type { Stop } from "@/lib/types";
import { StopDrawer } from "./StopDrawer";

const stop: Stop = {
  id: "s1", tripId: "t1", order: 0, name: "Tunnel View", lat: 37.7156, lng: -119.6773,
  notes: null, source: "suggested", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null,
};

describe("StopDrawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWeatherLine.mockReturnValue(null);
  });

  it("shows the poor-light warning as plain text with no actions, and follows the Best light control", async () => {
    const arrival = new Date("2026-07-01T20:00:00Z");
    useWeatherLine.mockImplementation((_a, _b, _at, pref) => ({ text: "cloudy", quality: "poor", warning: `${pref}: 85% cloud, likely washed out` }));
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} arrival={arrival} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    const badge = screen.getByTestId("light-warning");
    expect(badge.textContent).toBe("any: 85% cloud, likely washed out");
    expect(badge.querySelector("button")).toBeNull();
    expect(badge.className).toContain("text-sand");
    await userEvent.selectOptions(screen.getByLabelText("Best light"), "sunset");
    expect(useWeatherLine).toHaveBeenLastCalledWith(37.7156, -119.6773, arrival, "sunset");
    expect(screen.getByTestId("light-warning").textContent).toBe("sunset: 85% cloud, likely washed out");
  });

  it("labels each text field with a separate for/id label, so a browser does not fold the typed text into the field's name (QA P3-004)", () => {
    const filled = { ...stop, notes: "hi", shotNotes: "wide angle" };
    render(<StopDrawer plannedDate="2026-07-01" stop={filled} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    for (const [role, name] of [["textbox", "Name"], ["textbox", "Notes"], ["textbox", "Shot notes"], ["spinbutton", "Time here (min)"]] as const) {
      const field = screen.getByRole(role, { name });
      expect(field.closest("label")).toBeNull();
      expect(field.id).not.toBe("");
      expect(document.querySelector(`label[for="${field.id}"]`)?.textContent).toBe(name);
    }
  });

  it("shows no warning badge when the line has no warning or there is no forecast", () => {
    useWeatherLine.mockReturnValue({ text: "clear", quality: "good" });
    const { rerender } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} arrival={new Date()} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.queryByTestId("light-warning")).toBeNull();
    useWeatherLine.mockReturnValue(null);
    rerender(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.queryByTestId("light-warning")).toBeNull();
  });

  it("limits the name to the server maximum and reports its own error once", async () => {
    const onErrorChange = vi.fn();
    const onSave = vi.fn(async () => { throw new Error("You're offline or the server can't be reached"); });
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onErrorChange={onErrorChange} onPhotoChange={vi.fn()} />);
    expect(screen.getByLabelText("Name").getAttribute("maxlength")).toBe("200");
    await userEvent.type(screen.getByLabelText("Name"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/You're offline/)).toBeTruthy();
    expect(onErrorChange).toHaveBeenLastCalledWith("You're offline or the server can't be reached");
  });

  it("saves edits (blank notes become null) and closes", async () => {
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Notes"), "   ");
    await userEvent.click(screen.getByLabelText("Visited"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    // notes stayed blank (null), so only the visited change is sent
    expect(onSave).toHaveBeenCalledWith({ visited: true });
    expect(onClose).toHaveBeenCalled();
  });

  it("R5C-1: saves with the updatedAt the drawer was opened with, not a newer one the list got later", async () => {
    const onSave = vi.fn(async () => {});
    const opened = { ...stop, updatedAt: "2026-12-06T10:00:00.000Z" };
    const { rerender } = render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    rerender(<StopDrawer plannedDate="2026-07-01" stop={{ ...opened, updatedAt: "2026-12-06T10:09:00.000Z" }} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Notes"), "mine");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ notes: "mine", base: { notes: null } }, "2026-12-06T10:00:00.000Z");
  });

  it("sends only the fields changed in the drawer, so a Visited tick made elsewhere is not undone", async () => {
    const onSave = vi.fn(async () => {});
    const { rerender } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    rerender(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, visited: true }} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />); // ticked in the list
    await userEvent.type(screen.getByLabelText("Notes"), "Golden light at 7");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ notes: "Golden light at 7", base: { notes: null } });
  });

  it("shows a Visited tick made on the stop card while the drawer is open, and saves nothing for it", async () => {
    const onSave = vi.fn(async () => {});
    const { rerender } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    expect((screen.getByLabelText("Visited") as HTMLInputElement).checked).toBe(false);
    rerender(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, visited: true }} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    expect((screen.getByLabelText("Visited") as HTMLInputElement).checked).toBe(true);
    await userEvent.type(screen.getByLabelText("Notes"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ notes: "x", base: { notes: null } });
  });

  it("is not dirty when the stop's dwell time changes elsewhere while the drawer is open", () => {
    const onDirtyChange = vi.fn();
    const props = { plannedDate: "2026-07-01", onClose: vi.fn(), onSave: vi.fn(), onPhotoChange: vi.fn(), onDirtyChange };
    const { rerender } = render(<StopDrawer {...props} stop={stop} />);
    rerender(<StopDrawer {...props} stop={{ ...stop, dwellMinutes: 45 }} />);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("treats a zero-width-space shot as blank, like names", async () => {
    const onSave = vi.fn(async () => {});
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    const input = screen.getByLabelText("Add a shot");
    await userEvent.type(input, "\u200B\u200B{Enter}");
    expect(screen.queryByLabelText(/Delete shot/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves a changed best light and time here", async () => {
    const onSave = vi.fn(async () => {});
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.selectOptions(screen.getByLabelText("Best light"), "sunset");
    const dwell = screen.getByLabelText("Time here (min)");
    await userEvent.clear(dwell);
    await userEvent.type(dwell, "75");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ lightPref: "sunset", dwellMinutes: 75, base: { lightPref: "any", dwellMinutes: 30 } });
  });

  it("rejects a time here outside 0 to 480 minutes", async () => {
    const onSave = vi.fn(async () => {});
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    const dwell = screen.getByLabelText("Time here (min)");
    await userEvent.clear(dwell);
    await userEvent.type(dwell, "500");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain("0 to 480");
  });

  it("adds checklist items with Enter, ticks and deletes them, and saves the whole list", async () => {
    const onSave = vi.fn(async () => {});
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    const add = screen.getByLabelText("Add a shot");
    await userEvent.type(add, "Wide from the rail{Enter}");
    await userEvent.type(add, "Detail of bark{Enter}");
    await userEvent.type(add, "Oops{Enter}");
    expect((add as HTMLInputElement).value).toBe("");
    await userEvent.click(screen.getByLabelText("Wide from the rail"));
    await userEvent.click(screen.getByRole("button", { name: "Delete shot Oops" }));
    await userEvent.type(screen.getByLabelText("Shot notes"), "Bring tripod");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({
      shotNotes: "Bring tripod",
      shotChecklist: [{ text: "Wide from the rail", done: true }, { text: "Detail of bark", done: false }],
      shotChecklistBase: [],
      base: { shotNotes: null },
    });
  });

  it("keeps a typed but unconfirmed shot on save and ignores blank ones", async () => {
    const onSave = vi.fn(async () => {});
    const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Add a shot"), "Last light");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ shotChecklist: [{ text: "Last light", done: false }], shotChecklistBase: [] });
    unmount();
    onSave.mockClear();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Add a shot"), "   {Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows existing shots and sends nothing when they are untouched", async () => {
    const onSave = vi.fn(async () => {});
    const withShots = { ...stop, shotNotes: "Golden hour", shotChecklist: [{ text: "Silhouette", done: true }] };
    render(<StopDrawer plannedDate="2026-07-01" stop={withShots} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    expect((screen.getByLabelText("Silhouette") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Shot notes") as HTMLTextAreaElement).value).toBe("Golden hour");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("stops accepting shots at 20", async () => {
    const full = { ...stop, shotChecklist: Array.from({ length: 20 }, (_, i) => ({ text: `s${i}`, done: false })) };
    render(<StopDrawer plannedDate="2026-07-01" stop={full} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect((screen.getByLabelText("Add a shot") as HTMLInputElement).disabled).toBe(true);
  });

  it("labels an existing photo as the reference photo", () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, photoUrl: "/api/uploads/x.png" }} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.getByText("Reference photo")).toBeTruthy();
    expect(screen.getByAltText("Reference for Tunnel View")).toBeTruthy();
  });

  it("closes without saving when nothing changed", async () => {
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("shows save errors and stays open", async () => {
    const onClose = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={vi.fn(async () => { throw new Error("Stop not found"); })} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Name"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Stop not found");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("rejects an oversized photo before uploading", async () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    const big = new File([new Uint8Array(MAX_PHOTO_BYTES + 1)], "big.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("Upload photo"), big);
    expect((await screen.findByRole("alert")).textContent).toContain("Photo must be 4 MB or smaller");
    expect(api.uploadPhoto).not.toHaveBeenCalled();
  });

  it("rejects a non-image type before uploading", async () => {
    const user = userEvent.setup({ applyAccept: false });
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    await user.upload(screen.getByLabelText("Upload photo"), new File(["x"], "a.txt", { type: "text/plain" }));
    expect((await screen.findByRole("alert")).textContent).toContain("JPEG, PNG, or WebP");
  });

  it("uploads a valid photo and reports the updated stop", async () => {
    const updated = { ...stop, photoUrl: "/api/uploads/x.png" };
    vi.mocked(api.uploadPhoto).mockResolvedValue({ stop: updated });
    const onPhotoChange = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={onPhotoChange} />);
    const file = new File([new Uint8Array([0x89, 0x50])], "a.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("Upload photo"), file);
    expect(api.uploadPhoto).toHaveBeenCalledWith("s1", file);
    expect(onPhotoChange).toHaveBeenCalledWith(updated);
  });

  describe("modal behaviour", () => {
    it("closes on Escape", async () => {
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      await userEvent.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("does not close on Escape while there are unsaved edits: it asks in the page, and the edits survive", async () => {
      const onClose = vi.fn();
      const onSave = vi.fn(async () => {});
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "bring a tripod");
      await userEvent.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();
      expect((await screen.findByRole("alert")).textContent).toContain("unsaved");
      // Escape again, or "Keep editing", goes back to the form with the text intact.
      await userEvent.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("bring a tripod");
      await userEvent.keyboard("{Escape}");
      await userEvent.click(screen.getByRole("button", { name: "Discard edits" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSave).not.toHaveBeenCalled();
    });

    it("asks before the Close button drops unsaved edits, like Escape", async () => {
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "bring a tripod");
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).not.toHaveBeenCalled();
      expect((await screen.findByRole("alert")).textContent).toContain("unsaved");
      await userEvent.click(screen.getByRole("button", { name: "Discard edits" }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes straight from the Close button when nothing was edited", async () => {
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("does not close on Escape while a save is running", async () => {
      const onClose = vi.fn();
      let finish: () => void = () => {};
      const onSave = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.click(screen.getByLabelText("Visited"));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await userEvent.keyboard("{Escape}");
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => finish());
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("a save that finishes after the drawer is gone does not close the drawer that replaced it", async () => {
      const onClose = vi.fn();
      let finish: () => void = () => {};
      const onSave = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.click(screen.getByLabelText("Visited"));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      unmount();
      await act(async () => finish());
      expect(onClose).not.toHaveBeenCalled();
    });

    it("reports a save that fails after the drawer is gone, instead of losing it", async () => {
      const onSaveError = vi.fn();
      let fail: () => void = () => {};
      const onSave = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(new Error("Network down")); }));
      const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onSaveError={onSaveError} onPhotoChange={vi.fn()} />);
      await userEvent.click(screen.getByLabelText("Visited"));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      unmount();
      await act(async () => fail());
      expect(onSaveError).toHaveBeenCalledWith("Network down");
    });

    it("moves focus into the dialog on open and back to the opener on close", () => {
      const opener = document.createElement("button");
      document.body.append(opener);
      opener.focus();
      const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
      unmount();
      expect(document.activeElement).toBe(opener);
      opener.remove();
    });

    it("returns focus into the drawer when a page-level confirm opened from outside is cancelled", async () => {
      const row = document.createElement("button");
      document.body.append(row);
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      const dialog = screen.getByRole("dialog");
      const name = screen.getByDisplayValue(stop.name);
      name.focus();
      // The row takes focus, then a confirm dialog opens and later hands focus back to the row (as Dialog.tsx does).
      row.focus();
      const ask = document.createElement("div");
      ask.setAttribute("role", "alertdialog");
      const keep = document.createElement("button");
      ask.append(keep);
      document.body.append(ask);
      keep.focus();
      ask.remove();
      row.focus();
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      expect(document.activeElement).toBe(name);
      expect(dialog.contains(document.activeElement)).toBe(true);
      row.remove();
    });

    it("leaves focus alone when no confirm dialog was involved", async () => {
      const row = document.createElement("button");
      document.body.append(row);
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      row.focus();
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      expect(document.activeElement).toBe(row);
      row.remove();
    });

    it("keeps Tab and Shift+Tab inside the drawer", async () => {
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
      const dialog = screen.getByRole("dialog");
      const close = screen.getByRole("button", { name: "Close" });
      const save = screen.getByRole("button", { name: "Save" });
      save.focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(close);
      await userEvent.tab({ shift: true });
      expect(document.activeElement).toBe(save);
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
  });
});

describe("StopDrawer sky card", () => {
  it("shows the sun and moon card for the stop and planned date", () => {
    useWeatherLine.mockReturnValue(null);
    render(<StopDrawer stop={stop} plannedDate="2026-07-01" onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.getByTestId("sky-card")).toBeTruthy();
  });

  it("keeps focus inside the drawer after a failed Save, so Escape still closes it", async () => {
    const onClose = vi.fn();
    const onSave = vi.fn(async () => { throw new Error("Couldn't save the stop"); });
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.click(screen.getByLabelText("Visited"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Couldn't save the stop")).toBeTruthy();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("returns focus to the drawer when the focused control was disabled by a busy upload", async () => {
    let finish!: () => void;
    vi.mocked(api.removePhoto).mockReturnValue(new Promise((r) => { finish = () => r({ stop: { ...stop, photoUrl: null } }); }));
    render(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, photoUrl: "/p.jpg" }} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    finish();
    await vi.waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
  });

  it("treats notes and shot notes holding only zero-width characters as empty", async () => {
    const onSave = vi.fn(async () => {});
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Notes"), "\u200B\u200B");
    await userEvent.type(screen.getByLabelText("Shot notes"), "\u200B");
    await userEvent.click(screen.getByLabelText("Visited"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ visited: true });
  });

  it("refuses an empty name before sending anything, with the message next to the field", async () => {
    const onSave = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.clear(screen.getByLabelText("Name"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("Stop name is required")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Name"), "X");
    expect(screen.queryByText("Stop name is required")).toBeNull();
  });

  it("puts the saved name back when the name field is left blank, and keeps the error visible", async () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    const name = screen.getByLabelText("Name") as HTMLInputElement;
    await userEvent.clear(name);
    await userEvent.type(name, "   ");
    await userEvent.tab();
    expect(name.value).toBe("Tunnel View");
    expect(screen.getByText("Stop name is required")).toBeTruthy();
  });

  it("reports unsaved edits to the page, and clears the report on close", async () => {
    const onDirtyChange = vi.fn();
    const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onDirtyChange={onDirtyChange} onPhotoChange={vi.fn()} />);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    await userEvent.type(screen.getByLabelText("Notes"), "x");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("sends the checklist as loaded (shotChecklistBase) with an edited one, so another tab's ticks are merged", async () => {
    const onSave = vi.fn();
    const loaded = { ...stop, shotChecklist: [{ text: "Silhouette", done: false }] };
    render(<StopDrawer plannedDate="2026-07-01" stop={loaded} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Add a shot"), "Detail{enter}");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({
      shotChecklist: [{ text: "Silhouette", done: false }, { text: "Detail", done: false }],
      shotChecklistBase: [{ text: "Silhouette", done: false }],
    });
  });
});

describe("StopDrawer announcements (F21-51)", () => {
  beforeEach(() => vi.clearAllMocks());
  const said = () => screen.getAllByRole("status").map((s) => s.textContent).join("");
  const png = () => new File([new Uint8Array([0x89, 0x50])], "a.png", { type: "image/png" });
  const drawer = (s: Stop = stop) => render(<StopDrawer plannedDate="2026-07-01" stop={s} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);

  it("says the photo was uploaded, in a status that was already there", async () => {
    vi.mocked(api.uploadPhoto).mockResolvedValue({ stop });
    drawer();
    expect(said()).toBe("");
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    await userEvent.upload(screen.getByLabelText("Upload photo"), png());
    expect(said()).toBe("Photo uploaded.");
  });

  it("says the photo was removed", async () => {
    vi.mocked(api.removePhoto).mockResolvedValue({ stop });
    drawer({ ...stop, photoUrl: "/api/uploads/x.png" });
    await userEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    expect(said()).toBe("Photo removed.");
  });

  it("does not claim success when the upload fails", async () => {
    vi.mocked(api.uploadPhoto).mockResolvedValueOnce({ stop }).mockRejectedValueOnce(new Error("Too many uploads"));
    drawer();
    await userEvent.upload(screen.getByLabelText("Upload photo"), png());
    await userEvent.upload(screen.getByLabelText("Upload photo"), png());
    expect((await screen.findByRole("alert")).textContent).toContain("Too many uploads");
    expect(said()).toBe("");
  });

  it("names who last changed the stop when that is known", () => {
    const { rerender } = render(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, updatedByName: "Bo" }} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.getByTestId("last-changed-by").textContent).toBe("Last changed by Bo");
    expect(screen.getByTestId("last-changed-by").querySelector("bdi")?.textContent).toBe("Bo");
    rerender(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.queryByTestId("last-changed-by")).toBeNull();
  });
});

describe("StopDrawer photos for editors", () => {
  it("hides the whole reference photo section when photos are not editable", () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={{ ...stop, photoUrl: "/api/uploads/x.png" }} canEditPhotos={false} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.queryByText("Reference photo")).toBeNull();
    expect(screen.queryByLabelText("Upload photo")).toBeNull();
    expect(screen.queryByText("Remove photo")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
  });

  it("shows it by default (the owner)", () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect(screen.getByLabelText("Upload photo")).toBeTruthy();
  });

  describe("conflicts (R6C-1, R6C-2)", () => {
    const opened = { ...stop, notes: "old", updatedAt: "2026-12-06T10:00:00.000Z" };
    const theirs = { ...opened, notes: "their note", name: "Their name", updatedAt: "2026-12-06T10:05:00.000Z" };
    const conflict = () => Object.assign(new Error("Someone else changed this stop. Reload to see it"), { status: 409, stop: theirs });

    it("sends the opened-with value of each field it changes as the base", async () => {
      const onSave = vi.fn(async () => {});
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.clear(screen.getByLabelText("Time here (min)"));
      await userEvent.type(screen.getByLabelText("Time here (min)"), "45");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(onSave).toHaveBeenCalledWith({ notes: "old!", dwellMinutes: 45, base: { notes: "old", dwellMinutes: 30 } }, "2026-12-06T10:00:00.000Z");
    });

    it("after a 409 offers to keep mine: it re-bases on their stop and resends, once", async () => {
      const onSave = vi.fn().mockRejectedValueOnce(conflict()).mockResolvedValue(undefined);
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText(/Someone else changed this stop/)).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();
      expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("old!");
      await userEvent.click(screen.getByRole("button", { name: "Keep mine" }));
      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenLastCalledWith({ notes: "old!", base: { notes: "their note" } }, "2026-12-06T10:05:00.000Z");
      expect(onClose).toHaveBeenCalled();
    });

    it("after a 409 offers to take theirs: the form shows their stop and nothing is sent", async () => {
      const onSave = vi.fn().mockRejectedValueOnce(conflict());
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await userEvent.click(await screen.findByRole("button", { name: "Use theirs" }));
      expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("their note");
      expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Their name");
      expect(onSave).toHaveBeenCalledTimes(1);
      // The next edit is based on their stop.
      onSave.mockResolvedValue(undefined);
      await userEvent.type(screen.getByLabelText("Notes"), "?");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(onSave).toHaveBeenLastCalledWith({ notes: "their note?", base: { notes: "their note" } }, "2026-12-06T10:05:00.000Z");
    });

    it("R7A-2: Keep mine resends the checklist against the list the drawer opened with, so their added shot and tick are merged, not wiped", async () => {
      const O = [{ text: "X", done: false }, { text: "T", done: false }];
      const open = { ...opened, shotChecklist: O };
      const their = { ...open, notes: "their note", updatedAt: "2026-12-06T10:05:00.000Z", shotChecklist: [{ text: "X", done: false }, { text: "T", done: true }, { text: "S", done: false }] };
      const onSave = vi.fn().mockRejectedValueOnce(Object.assign(new Error("x"), { status: 409, stop: their })).mockResolvedValue(undefined);
      render(<StopDrawer plannedDate="2026-07-01" stop={open} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.click(screen.getByRole("checkbox", { name: "X" }));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await userEvent.click(await screen.findByRole("button", { name: "Keep mine" }));
      expect(onSave).toHaveBeenCalledTimes(2);
      const sent = onSave.mock.calls[1][0];
      expect(sent.shotChecklistBase).toEqual(O);
      expect(sent.shotChecklist).toEqual([{ text: "X", done: true }, { text: "T", done: false }]);
    });

    it("R7A-3: a 409 where none of the fields this save touches changed resends once with their stamp, without a prompt", async () => {
      const their = { ...opened, name: "Renamed by them", updatedAt: "2026-12-06T10:05:00.000Z" };
      const err = Object.assign(new Error("x"), { status: 409, stop: their });
      const onSave = vi.fn().mockRejectedValueOnce(err).mockResolvedValue(undefined);
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(screen.queryByText(/Someone else changed this stop/)).toBeNull();
      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenLastCalledWith({ notes: "old!", base: { notes: "old" } }, "2026-12-06T10:05:00.000Z");
    });

    it("R7A-3: the quiet resend happens only once (a second 409 shows the prompt)", async () => {
      const their = { ...opened, name: "Renamed by them", updatedAt: "2026-12-06T10:05:00.000Z" };
      const onSave = vi.fn().mockRejectedValue(Object.assign(new Error("x"), { status: 409, stop: their }));
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText(/Someone else changed this stop/)).toBeTruthy();
      expect(onSave).toHaveBeenCalledTimes(2);
    });

    it("R8-1: a shot typed but not added counts as an edited checklist: their changed list shows the prompt, no quiet resend", async () => {
      const O = [{ text: "X", done: false }, { text: "S", done: false }];
      const open = { ...opened, shotChecklist: O };
      const their = { ...open, updatedAt: "2026-12-06T10:05:00.000Z", shotChecklist: [{ text: "X", done: false }] };
      const onSave = vi.fn().mockRejectedValue(Object.assign(new Error("x"), { status: 409, stop: their }));
      render(<StopDrawer plannedDate="2026-07-01" stop={open} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Add a shot"), "New shot");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText(/Someone else changed this stop/)).toBeTruthy();
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("R8-1: a 409 from the base check (their value of an edited field changed) never resends quietly", async () => {
      const their = { ...opened, notes: "their note", updatedAt: "2026-12-06T10:05:00.000Z" };
      const onSave = vi.fn().mockRejectedValue(Object.assign(new Error("x"), { status: 409, stop: their }));
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText(/Someone else changed this stop/)).toBeTruthy();
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("an upload whose answer carries another member's edit does not advance the stamp, and shows the conflict", async () => {
      const onSave = vi.fn(async () => {});
      vi.mocked(api.uploadPhoto).mockResolvedValue({ stop: { ...theirs, photoUrl: "/api/uploads/x.png" } });
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.upload(screen.getByLabelText("Upload photo"), new File([new Uint8Array([0x89, 0x50])], "a.png", { type: "image/png" }));
      expect(await screen.findByText(/Someone else changed this stop/)).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "Use theirs" }));
      expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("their note");
    });

    it("an upload that changed only the photo advances the stamp", async () => {
      const onSave = vi.fn(async () => {});
      vi.mocked(api.uploadPhoto).mockResolvedValue({ stop: { ...opened, photoUrl: "/api/uploads/x.png", updatedAt: "2026-12-06T10:02:00.000Z" } });
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.upload(screen.getByLabelText("Upload photo"), new File([new Uint8Array([0x89, 0x50])], "a.png", { type: "image/png" }));
      await userEvent.type(screen.getByLabelText("Notes"), "!");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(onSave).toHaveBeenCalledWith({ notes: "old!", base: { notes: "old" } }, "2026-12-06T10:02:00.000Z");
    });

    it("N6-2: a 409 where their value already equals my new value resends without a prompt", async () => {
      const their = { ...opened, name: "Zed", updatedAt: "2026-12-06T10:05:00.000Z" };
      const err = Object.assign(new Error("x"), { status: 409, stop: their });
      const onSave = vi.fn().mockRejectedValueOnce(err).mockResolvedValue(undefined);
      const onClose = vi.fn();
      render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={onClose} onSave={onSave} onPhotoChange={vi.fn()} />);
      await userEvent.clear(screen.getByLabelText("Name"));
      await userEvent.type(screen.getByLabelText("Name"), "Zed");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(screen.queryByText(/Someone else changed this stop/)).toBeNull();
      expect(onSave).toHaveBeenCalledTimes(2);
    });

    it("N6-1: the conflict prompt is scrolled into view and focus moves to Keep mine", async () => {
      const scroll = vi.fn();
      const original = HTMLElement.prototype.scrollIntoView;
      HTMLElement.prototype.scrollIntoView = scroll;
      try {
        const onSave = vi.fn().mockRejectedValueOnce(conflict());
        render(<StopDrawer plannedDate="2026-07-01" stop={opened} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);
        await userEvent.type(screen.getByLabelText("Notes"), "!");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        const keep = await screen.findByRole("button", { name: "Keep mine" });
        await vi.waitFor(() => expect(document.activeElement).toBe(keep));
        expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
      } finally {
        HTMLElement.prototype.scrollIntoView = original;
      }
    });
  });

  it("O3-1: the Notes box stops at the server's limit", () => {
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={vi.fn()} />);
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).maxLength).toBe(5000);
  });

  it("O3-1: the drawer's own error banner is scrolled into view when it appears", async () => {
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn(async () => { throw new Error("Couldn't save the stop"); })} onPhotoChange={vi.fn()} />);
      await userEvent.type(screen.getByLabelText("Notes"), "x");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("Couldn't save the stop");
      expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
