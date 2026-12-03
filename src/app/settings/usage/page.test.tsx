import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => { throw new Error("NOT_FOUND"); }),
  redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`); }),
}));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/budget", () => ({ getBudgetUsage: vi.fn(), isOwner: vi.fn(), mapLoadState: vi.fn() }));
import { getBudgetUsage, isOwner, mapLoadState } from "@/server/budget";
import { getCurrentUserId } from "@/server/session";
import UsagePage, { generateMetadata } from "./page";

const resetsAt = Date.UTC(2026, 11, 1);
const usage = [
  { product: "mapbox-geocoding", label: "Mapbox place search", used: 120, cap: 8000, allowance: 10000, confirmed: false, resetsAt },
  { product: "mapbox-directions", label: "Mapbox directions", used: 4000, cap: 8000, allowance: 10000, confirmed: true, resetsAt },
  { product: "flickr", label: "Flickr", used: 7, cap: null, allowance: null, confirmed: true, resetsAt },
] as const;

const render = async () => renderToStaticMarkup(await UsagePage());

describe("usage page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentUserId).mockResolvedValue("u1");
    vi.mocked(isOwner).mockResolvedValue(true);
    vi.mocked(getBudgetUsage).mockResolvedValue([...usage] as never);
    vi.mocked(mapLoadState).mockResolvedValue("ok");
  });

  it("gives a signed-out visitor not-found without reading usage", async () => {
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    await expect(UsagePage()).rejects.toThrow("NOT_FOUND");
    expect(getBudgetUsage).not.toHaveBeenCalled();
    expect(isOwner).not.toHaveBeenCalled();
  });

  it("gives a non-owner not-found without reading usage", async () => {
    vi.mocked(isOwner).mockResolvedValue(false);
    await expect(UsagePage()).rejects.toThrow("NOT_FOUND");
    expect(getBudgetUsage).not.toHaveBeenCalled();
  });

  it("gives not-found, not a 500, when the owner lookup throws", async () => {
    vi.mocked(isOwner).mockRejectedValue(new Error("db down"));
    await expect(UsagePage()).rejects.toThrow("NOT_FOUND");
    expect(getBudgetUsage).not.toHaveBeenCalled();
  });

  it("shows the owner one row per product with used, cap, percent, allowance, unconfirmed marker and reset date", async () => {
    const html = await render();
    expect(html).toContain("Mapbox place search");
    expect(html).toContain("Mapbox directions");
    expect(html).toContain("Flickr");
    expect(html).toContain("120");
    expect(html).toContain("8,000");
    expect(html).toContain("10,000");
    expect(html).toContain("50%");
    expect(html).toContain("(1%)");
    expect(html).toContain("December 1, 2026");
    expect(html.match(/unconfirmed/gi)).toHaveLength(1);
    expect(html).toContain("No cap");
  });

  it("shows the anonymous (shared-page) map-load row next to the signed-in one, labelled, with the combined total (SEC-RB01-05)", async () => {
    vi.mocked(getBudgetUsage).mockResolvedValue([
      { product: "mapbox-map-load", label: "Mapbox map loads", used: 1200, anonymousUsed: 345, cap: 4000, allowance: 5000, confirmed: true, resetsAt },
    ] as never);
    const html = await render();
    expect(html).toContain("Signed-in map loads");
    expect(html).toContain("1,200");
    expect(html).toContain("24% of the 5,000 allowance");
    expect(html).toContain("Shared-page map loads");
    expect(html).toContain("345");
    expect(html).toContain("Combined");
    expect(html).toContain("1,545");
    expect(html).toContain("30% of the 5,000 allowance");
  });

  it("labels the thresholds that act (70% warn, 80% shared pages off, 95% every map off) in loads (SEC-RB02-04)", async () => {
    vi.mocked(getBudgetUsage).mockResolvedValue([
      { product: "mapbox-map-load", label: "Mapbox map loads", used: 1200, anonymousUsed: 345, cap: 4000, allowance: 5000, confirmed: true, resetsAt },
    ] as never);
    const html = await render();
    expect(html).toContain("3,500");
    expect(html).toContain("4,000");
    expect(html).toContain("4,750");
    expect(html).toContain("70%");
    expect(html).toContain("80%");
    expect(html).toContain("95%");
    expect(html).toContain("State: OK");
  });

  it.each([
    ["warn", "Warning: map loads have passed 70%"],
    ["shared-off", "Shared trip pages are switched off"],
    ["all-off", "Every map is switched off"],
  ] as const)("shows a visible banner when the map-load state is %s", async (state, text) => {
    vi.mocked(mapLoadState).mockResolvedValue(state);
    vi.mocked(getBudgetUsage).mockResolvedValue([
      { product: "mapbox-map-load", label: "Mapbox map loads", used: 3600, anonymousUsed: 0, cap: 4000, allowance: 5000, confirmed: true, resetsAt },
    ] as never);
    const html = await render();
    expect(html).toContain('role="alert"');
    expect(html).toContain(text);
  });

  it("shows no banner when the state is ok", async () => {
    expect(await render()).not.toContain('role="alert"');
  });

  it("shows no shared-page row for other products", async () => {
    expect(await render()).not.toContain("Shared-page map loads");
  });

  it("never shows a percent for an uncapped product, and never Infinity or NaN for a zero cap", async () => {
    vi.mocked(getBudgetUsage).mockResolvedValue([
      { product: "flickr", label: "Flickr", used: 7, cap: null, allowance: null, confirmed: true, resetsAt },
      { product: "mapbox-static", label: "Mapbox static images", used: 3, cap: 0, allowance: 0, confirmed: true, resetsAt },
    ] as never);
    const html = await render();
    const flickr = html.split("Mapbox static images")[0]!;
    expect(flickr).not.toContain("%");
    expect(html).not.toMatch(/Infinity|NaN/);
  });

  it("gives only the owner the 'API usage' tab title, so a non-owner 404 looks like any missing page (F20-04)", async () => {
    expect(await generateMetadata()).toEqual({ title: "API usage · Photo Op Planner" });
    vi.mocked(isOwner).mockResolvedValue(false);
    expect(JSON.stringify(await generateMetadata())).not.toContain("API usage");
    vi.mocked(isOwner).mockRejectedValue(new Error("db down"));
    expect(JSON.stringify(await generateMetadata())).not.toContain("API usage");
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    expect(JSON.stringify(await generateMetadata())).not.toContain("API usage");
  });

  it("shows a short message instead of crashing when the store is down", async () => {
    vi.mocked(getBudgetUsage).mockRejectedValue(new Error("libsql://secret-host connect failed"));
    const html = await render();
    expect(html).toContain("Usage is unavailable right now");
    expect(html).not.toContain("secret-host");
  });
});
