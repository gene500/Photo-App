// @vitest-environment jsdom
import { useEffect } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/save-blob", () => ({ saveBlob: vi.fn() }));

import { saveBlob } from "@/lib/save-blob";
import { DownloadDialog } from "./DownloadDialog";
import { useItineraryDownload } from "./use-itinerary-download";

let api!: ReturnType<typeof useItineraryDownload>;
function Harness() {
  const hook = useItineraryDownload();
  useEffect(() => {
    api = hook;
  });
  return (
    <>
      <button type="button">Opener</button>
      <DownloadDialog download={hook} />
    </>
  );
}
const result = { blob: new Blob(["x"]), fileName: "t.pdf" };

describe("DownloadDialog", () => {
  afterEach(() => vi.clearAllMocks());

  it("renders nothing while idle", () => {
    render(<Harness />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("is busy and says so while preparing", () => {
    render(<Harness />);
    act(() => api.prepare(() => new Promise(() => {})));
    const dialog = screen.getByRole("alertdialog", { name: "Itinerary PDF" });
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(dialog.textContent).toContain("Preparing your PDF…");
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("focuses Download when ready, and saves synchronously inside the click", async () => {
    render(<Harness />);
    await act(async () => api.prepare(async () => result));
    const dl = screen.getByRole("button", { name: "Download" });
    expect(document.activeElement).toBe(dl);
    expect(screen.getByRole("alertdialog").textContent).toContain("Your PDF is ready.");
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy(); // not "Cancel" once there is nothing left to cancel
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    await userEvent.click(dl);
    expect(saveBlob).toHaveBeenCalledTimes(1); // no waitFor: the save is not deferred
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  describe("backdrop presses and the open time (F27)", () => {
    afterEach(() => vi.restoreAllMocks());
    /** A backdrop press made `pressedAfter` ms after the dialog opened and only handled `handledAfter` ms after it. */
    async function press(pressedAfter: number, handledAfter: number) {
      render(<Harness />);
      await act(async () => api.prepare(async () => result));
      const opened = new Event("probe").timeStamp;
      const now = Date.now();
      const backdrop = screen.getByTestId("dialog-backdrop");
      const events = ["pointerdown", "click"].map((type) => {
        const e = new MouseEvent(type, { bubbles: true });
        Object.defineProperty(e, "timeStamp", { value: opened + pressedAfter });
        return e;
      });
      vi.spyOn(Date, "now").mockReturnValue(now + handledAfter);
      for (const e of events) act(() => void backdrop.dispatchEvent(e));
    }

    it("ignores the second press of a double click even when a busy page handles it late", async () => {
      await press(200, 600);
      expect(screen.getByRole("alertdialog")).toBeTruthy();
    });

    it("ignores a press made before the dialog was on screen", async () => {
      await press(-50, 600);
      expect(screen.getByRole("alertdialog")).toBeTruthy();
    });

    it("still dismisses on a press made after the grace time", async () => {
      await press(1000, 1000);
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
  });

  describe("after Download (F27)", () => {
    afterEach(() => vi.useRealTimers());

    it("covers the page for a moment, so the second click of a double click reaches nothing under the dialog", async () => {
      render(<Harness />);
      await act(async () => api.prepare(async () => result));
      expect(screen.queryByTestId("click-shield")).toBeNull();
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(saveBlob).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      const shield = screen.getByTestId("click-shield");
      expect(shield.parentElement).toBe(document.body);
      expect(shield.className).toContain("fixed inset-0");
      act(() => void vi.advanceTimersByTime(300));
      expect(screen.queryByTestId("click-shield")).not.toBeNull();
      act(() => void vi.advanceTimersByTime(100));
      expect(screen.queryByTestId("click-shield")).toBeNull();
    });

    it("leaves the page uncovered when the dialog is closed without saving", async () => {
      render(<Harness />);
      await act(async () => api.prepare(async () => result));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByTestId("click-shield")).toBeNull();
    });
  });

  it("Escape cancels, and a ready PDF is not saved", async () => {
    render(<Harness />);
    await act(async () => api.prepare(async () => result));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it("Escape closes only the dialog, not a listener on the document underneath", async () => {
    const under = vi.fn();
    document.addEventListener("keydown", under);
    render(<Harness />);
    await act(async () => api.prepare(async () => result));
    await userEvent.keyboard("{Escape}");
    document.removeEventListener("keydown", under);
    expect(under).not.toHaveBeenCalled();
  });

  it("shows the error with Try again and Close", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Harness />);
    const make = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(result);
    await act(async () => api.prepare(make));
    expect(screen.getByRole("alertdialog").textContent).toContain("Could not create the PDF. Try again.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(make).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("Close dismisses the error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Harness />);
    await act(async () => api.prepare(() => Promise.reject(new Error("x"))));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("moves focus to Try again on error, back to Cancel on retry, and announces the error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Harness />);
    let release!: (r: typeof result) => void;
    const make = vi.fn().mockRejectedValueOnce(new Error("x")).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await act(async () => api.prepare(make));
    expect(screen.getByRole("alert").textContent).toBe("Could not create the PDF. Try again.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" }));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => release(result));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Download" }));
  });
});
