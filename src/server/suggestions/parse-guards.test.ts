import { describe, expect, it } from "vitest";
import { parseOverpassResponse } from "./parse";

describe("parseOverpassResponse guards", () => {
  it("skips malformed elements instead of throwing", () => {
    const good = { type: "node", id: 1, lat: 37, lon: -122, tags: { tourism: "viewpoint", name: "Ok" } };
    const out = parseOverpassResponse({ elements: [null, 5, "x", { type: "node", id: 2, lat: "a", lon: 1, tags: { tourism: "viewpoint" } }, { type: "node", id: 3, lat: 1, lon: 1, tags: { tourism: "viewpoint", name: 7 } }, good] });
    expect(out.map((s) => s.osmId)).toContain("node/1");
    expect(out.find((s) => s.osmId === "node/2")).toBeUndefined();
  });
});

describe("parseOverpassResponse upstream data limits", () => {
  const vp = (id: number, lat: number, lon: number, name = "N") => ({ type: "node", id, lat, lon, tags: { tourism: "viewpoint", name } });
  it("drops elements with out-of-range or non-finite positions", () => {
    const out = parseOverpassResponse({ elements: [vp(1, 95, 0), vp(2, 0, 500), vp(3, -91, 0), vp(4, 0, -180.5), vp(5, Infinity, 0), vp(6, 10, 10)] });
    expect(out.map((s) => s.osmId)).toEqual(["node/6"]);
  });
  it("trims names to the 200 character stop limit", () => {
    const [s] = parseOverpassResponse({ elements: [vp(1, 10, 10, `  ${"x".repeat(500)}  `)] });
    expect(s.name).toHaveLength(200);
  });
});

describe("parseOverpassResponse ids and names (F21-22)", () => {
  const el = (type: unknown, id: unknown, name = "N", lat = 10) => ({ type, id, lat, lon: 10, tags: { tourism: "viewpoint", name } });
  it.each([Infinity, -Infinity, NaN, -5, 0, 1.5, 2 ** 53, "7"])("drops an element whose id is %s", (id) => {
    expect(parseOverpassResponse({ elements: [el("node", id)] })).toEqual([]);
  });
  it.each(["a/b/c", "<script>", "", "Node", 3])("drops an element of type %s", (type) => {
    expect(parseOverpassResponse({ elements: [el(type, 1)] })).toEqual([]);
  });
  it("keeps node, way and relation elements with ordinary ids", () => {
    const out = parseOverpassResponse({ elements: [el("node", 1), el("way", 2000, "W", 11), el("relation", 4000, "R", 12)] });
    expect(out.map((s) => s.osmId).sort()).toEqual(["node/1", "relation/4000", "way/2000"]);
  });
  it("removes lone surrogates from names and keeps paired ones", () => {
    const [s] = parseOverpassResponse({ elements: [el("node", 1, "A\ud800B\udc00C \ud83c\udf04")] });
    expect(s.name).toBe("ABC \ud83c\udf04");
  });
  it("uses the default name when a name is only lone surrogates", () => {
    const [s] = parseOverpassResponse({ elements: [el("node", 1, "\udfff")] });
    expect(s.name).toBe("Viewpoint");
  });
});
