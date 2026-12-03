import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { signUp } from "./helpers";

/** axe checks (A102). Serious and critical violations fail; moderate and minor ones are only logged. */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const SIZES = [
  { label: "desktop", width: 1280, height: 800 },
  { label: "phone", width: 390, height: 844 },
];

async function audit(page: Page, screen: string, size: string) {
  const { violations, passes } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const summary = (v: (typeof violations)[number]) => `${v.id} [${v.impact}] ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`;
  console.log(`a11y ${screen} @${size}: ${violations.length} violation(s), ${passes.length} rules passed`);
  for (const v of violations.filter((x) => x.impact !== "serious" && x.impact !== "critical")) console.log(`a11y ${screen} @${size}: ${summary(v)}`);
  expect(violations.filter((x) => x.impact === "serious" || x.impact === "critical").map(summary), `${screen} @${size}`).toEqual([]);
}

async function auditBoth(page: Page, screen: string, open: () => Promise<void>) {
  for (const s of SIZES) {
    await page.setViewportSize({ width: s.width, height: s.height });
    await open();
    await audit(page, screen, `${s.width}x${s.height}`);
  }
}

test("a11y: sign-in, privacy and terms", async ({ page }) => {
  for (const [name, path] of [["sign-in", "/login"], ["privacy", "/privacy"], ["terms", "/terms"]] as const) {
    await auditBoth(page, name, async () => {
      await page.goto(path);
      await expect(page.locator("h1").first()).toBeVisible();
    });
  }
});

test("a11y: trip editor and share page", async ({ page, browser }) => {
  await signUp(page, "e2e-a11y");
  const res = await page.request.post("/api/trips", { data: { name: "A11y coast", plannedDate: "2026-07-01" } });
  expect(res.status()).toBe(201);
  const tripId = (await res.json()).trip.id as string;
  for (const [i, name] of ["Alpha Town", "Beta Town"].entries()) {
    const r = await page.request.post(`/api/trips/${tripId}/stops`, { data: { name, lat: 36.5 + i * 0.3, lng: -120.5 + i * 0.4, source: "manual" } });
    expect(r.status()).toBe(201);
  }
  await auditBoth(page, "trip editor", async () => {
    await page.goto(`/trips/${tripId}`);
    await expect(page.getByTestId("stop-row")).toHaveCount(2);
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/trips/${tripId}`);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: "Create link" }).click();
  const url = await page.getByLabel("Share link").inputValue();
  expect(url).toMatch(/\/s\/[A-Za-z0-9_-]{43}$/);

  const stranger = await browser.newContext();
  const shared = await stranger.newPage();
  try {
    await auditBoth(shared, "share page", async () => {
      await shared.goto(url);
      await expect(shared.getByTestId("shared-stop")).toHaveCount(2);
    });
  } finally {
    await stranger.close();
  }
});
