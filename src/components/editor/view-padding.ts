import { isShortLandscape, sideViewPadding } from "@/lib/short-landscape";
import { sheetBottomPadding } from "./map-fit";

/** The root font size relative to 16px (text size in Settings): the left card is rem-wide, so the padding must follow. */
function rootScale(): number {
  const px = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(px) && px > 0 ? px / 16 : 1;
}

function isPhone(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(max-width: 1023px)").matches;
}

type Insets = { top: number; right: number; bottom: number; left: number };

// Keep fitted/flown-to points clear of what floats over the map: the bottom sheet on phones, the left card on desktop.
// The top clears the search bar that floats over the map plus a marker's radius (a stop at the edge was half hidden under it).
// The shared (read-only) page uses a taller sheet (55% of the height), so it needs more room below the points.
export function viewPadding(readOnly = false): Insets {
  // Short landscape: a side panel on the left and the whole height free, so frame the points in the map to its right.
  if (isShortLandscape()) return sideViewPadding(window.innerWidth, rootScale());
  return isPhone()
    // Bottom adds a marker radius (the sheet's top edge would otherwise cut the lowest stop in half).
    // The sheet's real top edge is measured, so the full snap is cleared as well as the half one; right leaves room for the map controls column.
    ? { top: 96, right: 64, left: 24, bottom: sheetBottomPadding({ height: window.innerHeight, sheetTop: document.querySelector('[aria-label="Trip panel"]')?.getBoundingClientRect().top ?? null, readOnly, top: 96 }) }
    : { top: 112, right: 64, bottom: 64, left: Math.round(400 * rootScale()) };
}

/** The same for the offline preview, with the parts of it that are hidden behind the trip panel or sheet. */
export function previewInsets(readOnly = false): { fit: Insets; covered: Insets } {
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  // In short landscape the preview itself sits to the right of the side panel, so nothing covers it.
  if (isShortLandscape()) return { fit: { top: 64, right: 24, bottom: 24, left: 24 }, covered: none };
  const fit = viewPadding(readOnly);
  // The padding clears the sheet by a marker radius (18px), and the left card by a small gap (8px).
  return { fit, covered: isPhone() ? { ...none, bottom: Math.max(0, fit.bottom - 18) } : { ...none, left: fit.left - 8 } };
}
