export type PopoverFitInput = {
  triggerTop: number;
  triggerBottom: number;
  /** The panel's natural height. */
  height: number;
  /** The visible area the panel may use: the window, narrowed by the nearest ancestor that clips it. */
  boundsTop: number;
  boundsBottom: number;
};

const GAP = 4;
const MARGIN = 12;
const MIN_HEIGHT = 48;

/** Where a popover goes relative to its trigger: below if it fits, else whichever side has more room (capped, scrolling inside). */
export function fitPopover(i: PopoverFitInput): { placement: "below" | "above"; maxHeight: number | null } {
  const below = i.boundsBottom - (i.triggerBottom + GAP) - MARGIN;
  if (i.height <= below) return { placement: "below", maxHeight: null };
  const above = i.triggerTop - GAP - Math.max(i.boundsTop, 0) - MARGIN;
  if (above > below) return { placement: "above", maxHeight: Math.min(i.height, above) };
  return { placement: "below", maxHeight: Math.max(below, MIN_HEIGHT) };
}

export type FixedPanelInput = {
  panelTop: number;
  panelLeft: number;
  panelRight: number;
  /** The header's row of buttons (Edit, Share, Export ...): the panel must not sit on top of it. */
  rowTop: number;
  rowLeft: number;
  rowRight: number;
};

const ROW_GAP = 8;
const MIN_PANEL = 96;

/**
 * A panel fixed to the top right of the window on a phone can land on the very buttons that opened it (the header wraps at 320 px).
 * Returns the height that ends just above the button row, or null when the row is beside or above the panel, or so near that
 * no useful panel would be left (the panel then scrolls inside the room it has).
 */
export function fixedPanelMaxHeight(i: FixedPanelInput): number | null {
  const overlapsSideways = i.rowLeft < i.panelRight && i.rowRight > i.panelLeft;
  if (!overlapsSideways) return null;
  const room = i.rowTop - ROW_GAP - i.panelTop;
  return room >= MIN_PANEL ? room : null;
}
