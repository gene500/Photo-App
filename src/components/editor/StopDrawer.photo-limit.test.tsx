// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/use-weather", () => ({ useWeatherLine: () => null }));
import { PHOTO_LIMIT_MESSAGE } from "@/lib/photo-rules";
import type { Stop } from "@/lib/types";
import { StopDrawer } from "./StopDrawer";

const stop: Stop = {
  id: "s1", tripId: "t1", order: 0, name: "Tunnel View", lat: 37.7156, lng: -119.6773,
  notes: null, source: "suggested", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null, shotChecklist: [], access: null, accessResolvedAt: null,
};

describe("uploading a photo at the storage limit", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the server's message in the drawer", async () => {
    // The real upload client: only the network answer is faked, as the server sends it at the limit.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: PHOTO_LIMIT_MESSAGE }, { status: 413 })));
    const onPhotoChange = vi.fn();
    render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onPhotoChange={onPhotoChange} />);
    await userEvent.upload(screen.getByLabelText("Upload photo"), new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" }));
    expect((await screen.findByRole("alert")).textContent).toContain("You have reached your 2 GB photo storage limit. Remove a photo to make room.");
    expect(onPhotoChange).not.toHaveBeenCalled();
  });
});

describe("an upload that fails after the drawer closed", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hands the error to onSaveError instead of losing it", async () => {
    let answer!: () => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { answer = () => r(Response.json({ error: PHOTO_LIMIT_MESSAGE }, { status: 413 })); })));
    const onSaveError = vi.fn();
    const { unmount } = render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={vi.fn()} onSaveError={onSaveError} onPhotoChange={vi.fn()} />);
    await userEvent.upload(screen.getByLabelText("Upload photo"), new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" }));
    unmount();
    await act(async () => { answer(); });
    expect(onSaveError).toHaveBeenCalledWith(expect.stringContaining("2 GB photo storage limit"));
  });
});
