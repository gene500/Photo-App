// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { UsagePass } from "./UsagePass";

describe("UsagePass", () => {
  it("renders the pass in a hidden element", () => {
    const { container } = render(<UsagePass pass="1.a.b" />);
    const el = container.querySelector("[data-usage-pass]") as HTMLElement;
    expect(el.getAttribute("data-usage-pass")).toBe("1.a.b");
    expect(el.hidden).toBe(true);
  });
});
