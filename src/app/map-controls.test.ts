import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const mapbox = readFileSync(new URL("../../node_modules/mapbox-gl/dist/mapbox-gl.css", import.meta.url), "utf8");

/** [ids, classes/attributes/pseudo-classes, elements] of a simple selector; `:not(x)` counts as x. */
function specificity(selector: string): number[] {
  const s = selector.replace(/:not\(([^()]*)\)/g, "$1");
  const classes = s.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g)?.length ?? 0;
  const elements = s.replace(/\[[^\]]*\]/g, "").match(/(^|[\s>+~])[a-z]+/g)?.length ?? 0;
  return [0, classes, elements];
}
const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Where the rule setting `property` for this selector starts, and its selector. */
function rule(pattern: RegExp, from = 0): { at: number; selector: string } {
  const m = pattern.exec(css.slice(from));
  expect(m, `no rule matches ${pattern}`).not.toBeNull();
  return { at: from + m!.index, selector: m![1].trim() };
}

// Mapbox's stylesheet loads after the app's, so on a tie its pale grey hover wins: a white icon on pale grey in dark mode,
// and no sign that Move stops is on.
describe("map button colours against mapbox-gl's hover rule", () => {
  const theirs = ".mapboxgl-ctrl button:not(:disabled):hover";
  const hoverZoom = () => rule(/(:root \.zoom-fit-ctrl button[^,{}]*:hover)\s*{\s*background:/);
  const hoverMove = () => rule(/(:root \.move-stops-ctrl button(?:(?!\[aria-pressed)[^,{}])*:hover)\s*{\s*background:/);
  const pressed = (from = 0) => rule(/(:root \.move-stops-ctrl button\[aria-pressed="true"\](?::not\(:disabled\))?)\s*{[^}]*background:/, from);
  const forced = () => css.indexOf("@media (forced-colors: active)");

  it("is the rule being outranked", () => {
    expect(mapbox).toContain(theirs);
    expect(specificity(theirs)).toEqual([0, 3, 1]);
  });
  it.each([["Zoom to fit hover", hoverZoom], ["Move stops hover", hoverMove], ["Move stops pressed", () => pressed()], ["Move stops pressed, forced colours", () => pressed(forced())]])("outranks it: %s", (_name, find) => {
    expect(compare(specificity(find().selector), specificity(theirs))).toBeGreaterThan(0);
  });
  it("keeps pressed above hover, and forced colours above both", () => {
    const hover = hoverMove(), on = pressed(), high = pressed(forced());
    expect(compare(specificity(on.selector), specificity(hover.selector))).toBeGreaterThanOrEqual(0);
    expect(on.at).toBeGreaterThan(hover.at);
    expect(compare(specificity(high.selector), specificity(on.selector))).toBeGreaterThanOrEqual(0);
    expect(high.at).toBeGreaterThan(on.at);
  });
});

// jsdom does no layout: this pins the rule that keeps the (i) off the bottom sheet at 320x568 with the largest text (checked in a real browser).
describe("attribution button on a small phone with the largest text (F26)", () => {
  it("lifts the control corner and tightens the gap above the (i), on short screens only", () => {
    const block = /@media \(max-width: 1023px\) and \(max-height: 374px\), \(orientation: portrait\)[^{]*\{\s*(html\[data-text-size="xlarge"\][\s\S]*?\})\s*\}/.exec(css)?.[1] ?? "";
    expect(block).toMatch(/\.mapboxgl-ctrl-top-right\s*{\s*top: calc\(4rem - 8px\)/);
    expect(block).toMatch(/\.mapboxgl-ctrl-attrib\.mapboxgl-compact\s*{\s*margin-top: 6px/);
  });
});
