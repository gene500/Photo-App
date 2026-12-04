import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("forced colors (Windows high contrast)", () => {
  const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf("@media (forced-colors: active)"));
  it("gives ring-only surfaces a real border", () => {
    expect(block).toMatch(/\.ring-1\s*{\s*border:\s*1px solid CanvasText/);
  });
  it("marks Move stops, when on, with the system highlight colours", () => {
    expect(block).toMatch(/\.move-stops-ctrl button\[aria-pressed="true"\]:not\(:disabled\)\s*{\s*forced-color-adjust: none;\s*background: Highlight;\s*color: HighlightText;/);
    expect(block).toMatch(/\.move-stops-ctrl button\[aria-pressed="true"\]:focus-visible\s*{[^}]*CanvasText/);
  });
  it("marks the selected tab with the system highlight colours", () => {
    expect(block).toMatch(/\[role="tab"\]\[aria-selected="true"\][^}]*Highlight/);
  });
  // The pill's thumb and the settings segments show the choice by background only, which forced colours drop (F21-47).
  it("marks the selected stop priority with the system highlight colours", () => {
    expect(block).toMatch(/\[role="radio"\]\[aria-checked="true"\]\s*{\s*forced-color-adjust: none;\s*background: Highlight;\s*color: HighlightText;/);
    expect(block).toMatch(/\[role="radio"\]\[aria-checked="true"\]:focus-visible\s*{\s*outline-color: CanvasText;/);
  });
  it("marks the selected settings segment with the system highlight colours", () => {
    expect(block).toMatch(/input:checked \+ \.segment-option\s*{\s*forced-color-adjust: none;\s*background: Highlight;\s*color: HighlightText;/);
    expect(block).toMatch(/input:focus-visible \+ \.segment-option\s*{\s*outline-color: CanvasText;/);
  });
});

// Forced colours drop box shadows; a transparent outline is painted there and stays invisible otherwise (F21-48).
describe("map control focus rings under forced colors", () => {
  const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
  it.each([
    ["zoom and compass buttons", ":root .mapboxgl-map .mapboxgl-ctrl-group button:focus:focus-visible"],
    ["Zoom to fit all stops", ":root .zoom-fit-ctrl button:focus-visible"],
    ["Move stops", ":root .move-stops-ctrl button:focus-visible"],
  ])("keeps an outline on the %s", (_name, selector) => {
    const rule = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    expect(rule).toContain("outline: 2px solid transparent; outline-offset: -2px;");
    expect(rule).toContain("box-shadow: inset 0 0 0 2px var(--accent-strong)");
    expect(rule).not.toContain("outline: none");
  });
});

describe("browsers without :has()", () => {
  const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
  it("falls back to a definite height for the editor main", () => {
    expect(css).toMatch(/@supports not selector\(:has\(\*\)\)\s*{\s*main\[data-fill\]\s*{\s*height:\s*calc\(100dvh - 3\.25rem\)/);
  });
  it("is the only place the fallback is needed: the layout still uses has-[main[data-fill]]", () => {
    expect(readFileSync(new URL("./trips/layout.tsx", import.meta.url), "utf8")).toContain("has-[main[data-fill]]:h-dvh");
  });
});
