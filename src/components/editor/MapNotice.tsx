import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * A short notice about the map, kept clear of whatever floats over it. The editor gives a `slot` in its top card
 * column, under the search field (null until that element is on the page). Without one the notice sits on the map
 * to the right of the trip panel.
 */
export function MapNotice({ slot, children }: { slot?: HTMLElement | null; children: ReactNode }) {
  const pill = (
    <p role="status" className="pointer-events-none rounded-2xl bg-surface px-3 py-1 text-center text-xs text-muted shadow ring-1 ring-border">
      {children}
    </p>
  );
  if (slot !== undefined) return slot && createPortal(pill, slot);
  return (
    // Above the panel sheet on phones; from lg up and in short landscape the panel is on the left, so this starts after it.
    <div className="map-notice-free pointer-events-none absolute inset-x-12 top-[4.5rem] z-10 flex justify-center lg:bottom-3 lg:left-[25.25rem] lg:top-auto short-landscape:left-[calc(clamp(17.5rem,40%,23.75rem)+0.75rem)]">
      {pill}
    </div>
  );
}
