import type mapboxgl from "mapbox-gl";

export const MOVE_STOPS_LABEL = "Move stops";
export const MOVE_STOPS_HINT = "Move stops is on: drag a stop's marker.";
/** A four-way arrow (the "move" symbol), drawn in currentColor so it follows the button's text colour. */
export const MOVE_STOPS_SVG =
  '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10 2.5v15M2.5 10h15M7.5 5 10 2.5 12.5 5M7.5 15l2.5 2.5 2.5-2.5M5 7.5 2.5 10 5 12.5M15 7.5l2.5 2.5-2.5 2.5"/></svg>';

/**
 * The "Move stops" toggle: stop markers can be dragged only while it is pressed. A Mapbox control added right after Zoom
 * to fit; globals.css lifts it into that button's row, on its left, so the control column grows no taller (on short
 * screens both buttons stand left of the zoom buttons instead).
 */
export class MoveStopsControl implements mapboxgl.IControl {
  private container: HTMLDivElement | null = null;
  private button: HTMLButtonElement | null = null;
  private visible = true;
  private pressed = false;
  constructor(private onToggle: () => void) {}
  onAdd(): HTMLElement {
    const el = document.createElement("div");
    el.className = "mapboxgl-ctrl move-stops-ctrl";
    el.hidden = !this.visible;
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", MOVE_STOPS_LABEL);
    b.setAttribute("aria-pressed", String(this.pressed));
    b.title = MOVE_STOPS_LABEL;
    b.innerHTML = MOVE_STOPS_SVG;
    b.addEventListener("click", (e) => { e.stopPropagation(); this.onToggle(); });
    el.appendChild(b);
    this.container = el;
    this.button = b;
    return el;
  }
  onRemove(): void {
    this.container?.remove();
    this.container = null;
    this.button = null;
  }
  setVisible(v: boolean): void {
    this.visible = v;
    if (this.container) this.container.hidden = !v;
  }
  setPressed(v: boolean): void {
    this.pressed = v;
    this.button?.setAttribute("aria-pressed", String(v));
  }
}
