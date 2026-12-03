import { expect, test } from "@playwright/test";
import { mapClick, signUp } from "./helpers";

test("find alternatives for a stop and swap one in", async ({ page }) => {
  await signUp(page, "e2e-alt");
  await page.getByLabel("Trip name").fill("Alternatives");
  await page.getByLabel("Planned date").fill("2026-07-01");
  await page.getByRole("button", { name: "Create trip" }).click();
  await expect(page).toHaveURL(/\/trips\/[^/]+$/);

  const rows = page.getByTestId("stop-row");
  for (const [i, x] of [500, 700].entries()) {
    await mapClick(page, { x, y: 300 });
    await expect(page.getByText(/^Spot .* \(fake\)$/)).toBeVisible();
    await page.getByRole("button", { name: "Add stop" }).click();
    await expect(rows).toHaveCount(i + 1);
  }

  await rows.first().getByRole("button").first().click();
  const drawer = page.getByRole("dialog", { name: /^Edit / });
  await drawer.getByRole("button", { name: "Find alternatives" }).click();
  await expect(drawer.getByTestId("alternative-card")).toHaveCount(3);
  await drawer.getByRole("button", { name: "Swap in Fake Viewpoint" }).click();

  await expect(drawer).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Fake Viewpoint");
  // The swap note lives on My trip.
  await page.getByRole("tab", { name: "My trip" }).click();
  const note = page.getByTestId("swap-note");
  await expect(note).toContainText("for Fake Viewpoint");

  // The swap is saved, not just shown.
  await page.reload();
  // The panel reopens on the tab it was left on (My trip), so go back to the stop list.
  // Retry the tap: before hydration (just after the reload) it is swallowed.
  await expect(async () => {
    await page.getByRole("tab", { name: "Stops" }).click();
    await expect(page.getByRole("tab", { name: "Stops" })).toHaveAttribute("aria-selected", "true", { timeout: 2000 });
  }).toPass({ timeout: 20000 });
  await expect(rows.first()).toContainText("Fake Viewpoint");

  // The undo row is client-only, so a reload retires it.
  await page.getByRole("tab", { name: "My trip" }).click();
  await expect(page.getByTestId("swap-note")).toHaveCount(0);
});

test("undoing a swap restores the previous place", async ({ page }) => {
  await signUp(page, "e2e-alt-undo");
  await page.getByLabel("Trip name").fill("Alternatives undo");
  await page.getByLabel("Planned date").fill("2026-07-01");
  await page.getByRole("button", { name: "Create trip" }).click();
  await expect(page).toHaveURL(/\/trips\/[^/]+$/);

  const rows = page.getByTestId("stop-row");
  for (const [i, x] of [500, 700].entries()) {
    await mapClick(page, { x, y: 300 });
    await expect(page.getByText(/^Spot .* \(fake\)$/)).toBeVisible();
    await page.getByRole("button", { name: "Add stop" }).click();
    await expect(rows).toHaveCount(i + 1);
  }
  await rows.first().getByRole("button").first().click();
  const drawer = page.getByRole("dialog", { name: /^Edit / });
  await drawer.getByRole("button", { name: "Find alternatives" }).click();
  await drawer.getByRole("button", { name: "Swap in Fake Peak" }).click();
  await expect(rows.first()).toContainText("Fake Peak");
  await page.getByRole("tab", { name: "My trip" }).click();
  await page.getByRole("button", { name: "Undo swap" }).click();
  await page.getByRole("tab", { name: "Stops" }).click();
  await expect(rows.first()).not.toContainText("Fake Peak");
  await expect(rows.first()).toContainText(/Spot .* \(fake\)/);
  await expect(page.getByTestId("swap-note")).toHaveCount(0);
});
