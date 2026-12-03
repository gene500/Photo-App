import { describe, expect, it } from "vitest";
import { fitPopover, fixedPanelMaxHeight } from "./popover-fit";

const base = { triggerTop: 100, triggerBottom: 140, height: 300, boundsTop: 0, boundsBottom: 800 };

describe("fitPopover", () => {
  it("opens below when it fits", () => {
    expect(fitPopover(base)).toEqual({ placement: "below", maxHeight: null });
  });
  it("opens above when there is more room there", () => {
    const r = fitPopover({ ...base, triggerTop: 600, triggerBottom: 640, boundsBottom: 700 });
    expect(r).toEqual({ placement: "above", maxHeight: 300 });
  });
  it("does not open above into space a clipping ancestor hides: caps below and scrolls", () => {
    // trigger 12 px under the sheet's top edge; the sheet runs to the window bottom
    const r = fitPopover({ triggerTop: 364, triggerBottom: 404, height: 340, boundsTop: 352, boundsBottom: 640 });
    expect(r.placement).toBe("below");
    expect(r.maxHeight).toBe(640 - 408 - 12);
  });
  it("never returns a cap under the minimum", () => {
    const r = fitPopover({ triggerTop: 10, triggerBottom: 50, height: 300, boundsTop: 0, boundsBottom: 60 });
    expect(r.maxHeight).toBe(48);
  });
});

describe("fixedPanelMaxHeight (F23: a fixed phone panel must not cover the header buttons)", () => {
  // 320x568: panel x 20..308 from y 116; the header's button row starts at y 324, x 112..200.
  const base = { panelTop: 116, panelLeft: 20, panelRight: 308, rowTop: 324, rowLeft: 112, rowRight: 200 };
  it("stops the panel above the button row it would otherwise cover", () => {
    expect(fixedPanelMaxHeight(base)).toBe(324 - 8 - 116);
  });
  it("leaves the panel alone when the row is beside it", () => {
    expect(fixedPanelMaxHeight({ ...base, panelLeft: 300, panelRight: 560, rowLeft: 12, rowRight: 200 })).toBeNull();
  });
  it("leaves the panel alone when the row is above it or too close to leave room for anything", () => {
    expect(fixedPanelMaxHeight({ ...base, rowTop: 40 })).toBeNull();
    expect(fixedPanelMaxHeight({ ...base, rowTop: 150 })).toBeNull();
  });
});
