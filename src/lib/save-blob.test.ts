// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveBlob } from "./save-blob";

describe("saveBlob", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clicks a temporary download link with the file name, removes it, and frees the URL a moment later", () => {
    vi.useFakeTimers();
    URL.createObjectURL = vi.fn(() => "blob:fake");
    URL.revokeObjectURL = vi.fn();
    const seen: { download: string; href: string; attached: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      seen.push({ download: this.download, href: this.href, attached: document.body.contains(this) });
    });
    const blob = new Blob(["x"]);
    saveBlob(blob, "trip-itinerary.pdf");
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
    expect(seen).toEqual([{ download: "trip-itinerary.pdf", href: "blob:fake", attached: true }]);
    expect(document.querySelector("a[download]")).toBeNull();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fake");
  });
});
