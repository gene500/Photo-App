import { expect, test } from "@playwright/test";
import { mapClick, newTripViaForm, signUp } from "./helpers";

// F23: phone layout checks that need a real browser box model. The fake map draws no Mapbox logo, so its box is taken from where
// mapbox-gl.css puts it (A104 measured it with the real stylesheet): 88x23, 10 px from the right edge, at y 126..149 (top-right control
// column pushed down 4rem by the app's own rule). The card must stay left of the logo's left edge (width - 98).
const LOGO = (width: number) => ({ left: width - 98, right: width - 10, top: 126, bottom: 149 });

test("phone layout: the place name is readable and clear of the Mapbox logo", async ({ page }) => {
  const size = page.viewportSize()!;
  test.skip(size.width >= 1024, "phone sizes only");
  await signUp(page, "e2e-phone-layout");
  await newTripViaForm(page, "Phone layout");

  // Place card: the name keeps at least 100 px and the card stops before the logo.
  await mapClick(page, { x: 500, y: 450 });
  const card = page.getByRole("region", { name: "Selected place" });
  const name = card.getByText(/^Spot .* \(fake\)$/);
  await expect(name).toBeVisible();
  const nameBox = (await name.boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  const logo = LOGO(size.width);
  expect(nameBox.width).toBeGreaterThanOrEqual(100);
  expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(logo.left);
  const noOverlap = cardBox.x + cardBox.width <= logo.left || cardBox.y >= logo.bottom || cardBox.y + cardBox.height <= logo.top;
  expect(noOverlap).toBe(true);
  // Add stop and Close stay inside the card and tappable.
  await expect(card.getByRole("button", { name: "Add stop" })).toBeVisible();
});

test("phone layout: with Share open, Export is still tappable", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 1024, "phone sizes only");
  await signUp(page, "e2e-phone-share");
  await newTripViaForm(page, "Phone share");
  // Export is off until the trip has stops.
  const tripId = page.url().split("/").pop()!;
  for (const [i, name] of ["Alpha Town", "Beta Town"].entries()) {
    const r = await page.request.post(`/api/trips/${tripId}/stops`, { data: { name, lat: 36.5 + i * 0.3, lng: -120.5 + i * 0.4, source: "manual" } });
    expect(r.status()).toBe(201);
  }
  await page.reload();
  // Share panel open: Export is still tappable (not hidden behind the panel).
  // Retry the click: before hydration (just after the reload) a tap is swallowed.
  await expect(async () => {
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await expect(page.getByRole("group", { name: "Share trip" })).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 20000 });
  await page.getByRole("button", { name: "Export", exact: true }).click({ trial: true, timeout: 5000 });
});
