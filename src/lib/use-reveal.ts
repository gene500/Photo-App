import { useEffect, useRef } from "react";

/**
 * Scroll an element into view and move keyboard focus to it (or to the first match of `focusSelector` inside it).
 * For messages that appear below the fold of a scrolling panel: a role=alert only reaches screen readers, so sighted
 * and keyboard users would otherwise never see it.
 */
export function revealAndFocus(el: HTMLElement | null, focusSelector?: string, focus = true) {
  if (!el || !el.isConnected) return;
  if (!focus) {
    el.scrollIntoView?.({ block: "nearest" });
    return;
  }
  const target = (focusSelector ? el.querySelector<HTMLElement>(focusSelector) : null) ?? el;
  if (target === el && el.tabIndex < 0 && !el.hasAttribute("tabindex")) el.tabIndex = -1;
  target.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: "nearest" });
}

/** Attach the returned ref to a message element: each time `active` turns true (or changes) it is scrolled into view and, unless `focus` is false, focused. */
export function useRevealOnShow<T extends HTMLElement = HTMLDivElement>(active: unknown, focusSelector?: string, focus = true) {
  const ref = useRef<T>(null);
  const on = Boolean(active);
  useEffect(() => {
    if (on) revealAndFocus(ref.current, focusSelector, focus);
  }, [on, active, focusSelector, focus]);
  return ref;
}
