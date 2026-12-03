import { expect, test, type Page } from "@playwright/test";
import { signUp } from "./helpers";

// A105: screenshot comparison for key screens. Runs only in the `screenshots` and `screenshots-phone` projects (SCREENSHOTS=1, see
// playwright.config.ts). Baselines are made on CI's Linux by the update-screenshots workflow, never on the Pi. Light theme only.
// Anything that changes between runs is hidden: the map is full-bleed under the panels, so a mask box would cover the whole UI; instead
// settle() sets visibility:hidden on [data-testid=map] (panels stay visible). The sign-up email (has a timestamp) is masked.
const shot = { fullPage: false, animations: "disabled", caret: "hide", maxDiffPixelRatio: 0.01 } as const;

async function settle(page: Page, ready: () => Promise<void>) {
  await ready();
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: "*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}[data-testid=map]{visibility:hidden!important}" });
}

test("screenshots: public pages", async ({ page }, info) => {
  const n = (s: string) => `${s}.png`;
  for (const [name, path] of [["sign-in", "/login"], ["privacy", "/privacy"], ["terms", "/terms"]] as const) {
    await page.goto(path);
    await settle(page, () => expect(page.locator("h1").first()).toBeVisible());
    await expect.soft(page, `${name} (${info.project.name})`).toHaveScreenshot(n(name), { ...shot, mask: [page.getByText(/^Last updated/)] });
  }
});

test("screenshots: signed-in screens and share page", async ({ page, browser }, info) => {
  const email = await signUp(page, "e2e-shots");
  const who = page.getByText(email.split("@")[0]);
  await settle(page, () => expect(page).toHaveURL(/\/trips$/));

  const res = await page.request.post("/api/trips", { data: { name: "Coast shots", plannedDate: "2026-07-01" } });
  expect(res.status()).toBe(201);
  const tripId = (await res.json()).trip.id as string;
  for (const [i, name] of ["Alpha Town", "Beta Town"].entries()) {
    const r = await page.request.post(`/api/trips/${tripId}/stops`, { data: { name, lat: 36.5 + i * 0.3, lng: -120.5 + i * 0.4, source: "manual" } });
    expect(r.status()).toBe(201);
  }

  await page.goto("/trips");
  await settle(page, () => expect(page.getByText("Coast shots").first()).toBeVisible());
  await expect.soft(page, `trips list (${info.project.name})`).toHaveScreenshot("trips-list.png", { ...shot, mask: [who, page.getByLabel("Planned date")] });

  await page.goto(`/trips/${tripId}`);
  await settle(page, () => expect(page.getByTestId("stop-row")).toHaveCount(2));
  await expect.soft(page, `trip editor (${info.project.name})`).toHaveScreenshot("trip-editor.png", { ...shot, mask: [who] });

  await page.goto("/settings");
  await settle(page, () => expect(page.getByText(/Signed in as/)).toBeVisible());
  await expect.soft(page, `settings (${info.project.name})`).toHaveScreenshot("settings.png", { ...shot, mask: [page.getByText(/Signed in as/), page.getByText(/^Account ID/), who] });

  // Share page, opened by a signed-out visitor. The link is made through the API, as the editor's Share panel does.
  const link = await page.request.post(`/api/trips/${tripId}/share`);
  expect(link.ok()).toBe(true);
  const { shareToken } = (await link.json()) as { shareToken: string };
  const stranger = await browser.newContext({ ...info.project.use });
  const shared = await stranger.newPage();
  try {
    await shared.goto(`/s/${shareToken}`);
    await settle(shared, () => expect(shared.getByTestId("shared-stop")).toHaveCount(2));
    await expect.soft(shared, `share page (${info.project.name})`).toHaveScreenshot("share-page.png", { ...shot, mask: [] });
  } finally {
    await stranger.close();
  }
});
