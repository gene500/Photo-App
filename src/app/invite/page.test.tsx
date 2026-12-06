import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Page from "./page";

describe("/invite (no token)", () => {
  it("explains what to do and links to the trips list", () => {
    const html = renderToStaticMarkup(<Page />);
    expect(html).toContain("Open your invitation link again");
    expect(html).toContain('href="/trips"');
  });
});
