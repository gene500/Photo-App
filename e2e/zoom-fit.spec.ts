import { expect, test, type Page } from "@playwright/test";
import { newTripViaForm, signUp } from "./helpers";

async function newTrip(page: Page, label: string) {
  await signUp(page, `e2e-zfit-${label}`);
  await newTripViaForm(page, "Fit me");
}

test("Zoom to fit: absent with no stops, then counts presses with every stop in view", async ({ page }) => {
  await newTrip(page, "a");
  const fit = page.getByRole("button", { name: "Zoom to fit all stops" });
  await expect(fit).toHaveCount(0);
  let count = 0;
  for (const x of [500, 1000, 700]) {
    await page.getByTestId("map").click({ position: { x, y: 450 } });
    await expect(page.getByText(/^Spot .* \(fake\)$/)).toBeVisible();
    await page.getByRole("button", { name: "Add stop" }).click();
    await expect(page.getByTestId("stop-row")).toHaveCount(++count);
  }
  await expect(fit).toBeVisible();
  const map = page.getByTestId("map");
  await expect(map).toHaveAttribute("data-fit-count", "0");
  await fit.click();
  await expect(map).toHaveAttribute("data-fit-count", "1");
  await fit.focus();
  await page.keyboard.press("Enter");
  await expect(map).toHaveAttribute("data-fit-count", "2");
  const vp = page.viewportSize()!;
  for (const box of await page.getByRole("button", { name: /^Stop \d+:/ }).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))) {
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(vp.width);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(vp.height);
  }
});

// The selected-stop card used to run under the control column (phone portrait and short landscape).
for (const [label, width, height] of [["phone portrait", 375, 667], ["short landscape", 667, 375]] as const) {
  test(`Zoom to fit stays reachable while a stop card is open (${label})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signUp(page, `e2e-zfit-card-${width}`);
    await newTripViaForm(page, "Fit me");
    const tripId = page.url().split("/").pop()!;
    for (const [name, lat, lng] of [["Card A", 36.8, -119.8], ["Card B", 37.4, -119.0]] as const) {
      expect((await page.request.post(`/api/trips/${tripId}/stops`, { data: { name, lat, lng, source: "manual" } })).status()).toBe(201);
    }
    await page.reload();
    await expect(page.getByTestId("stop-row")).toHaveCount(2);
    const marker = page.getByTestId("map").getByRole("button", { name: /^Stop 1: Card A/ });
    await marker.focus(); // by keyboard: on a phone the marker can sit under the bottom sheet
    await page.keyboard.press("Enter");
    await expect(page.getByRole("region", { name: "Selected stop" })).toBeVisible();
    const fit = page.getByRole("button", { name: "Zoom to fit all stops" });
    const f = (await fit.boundingBox())!;
    const onTop = await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest(".zoom-fit-ctrl"), [f.x + f.width / 2, f.y + f.height / 2]);
    expect(onTop).toBe(true);
    await fit.click();
    await expect(page.getByTestId("map")).toHaveAttribute("data-fit-count", "1");
  });
}

async function openStopCard(page: Page, width: number, height: number, textSize: "large" | "xlarge") {
  await page.addInitScript((t) => localStorage.setItem("rtpp.settings.v1", JSON.stringify({ textSize: t })), textSize);
  await page.setViewportSize({ width, height });
  await signUp(page, `e2e-f26-${width}-${textSize}`);
  await newTripViaForm(page, "Layout");
  const tripId = page.url().split("/").pop()!;
  for (const [name, lat, lng] of [["Card A", 36.8, -119.8], ["Card B", 37.4, -119.0]] as const) {
    expect((await page.request.post(`/api/trips/${tripId}/stops`, { data: { name, lat, lng, source: "manual" } })).status()).toBe(201);
  }
  await page.reload();
  await expect(page.getByTestId("stop-row")).toHaveCount(2);
  await page.getByRole("button", { name: "Move stops" }).click();
  const marker = page.getByTestId("map").getByRole("button", { name: /^Stop 1: Card A/ });
  await marker.focus();
  await page.keyboard.press("Enter");
  const card = page.getByRole("region", { name: "Selected stop" });
  await expect(card).toBeVisible();
  return card;
}

for (const textSize of ["large", "xlarge"] as const) {
  test(`1024x768 with ${textSize} text: the search field and stop card stop short of Move stops`, async ({ page }) => {
    const card = await openStopCard(page, 1024, 768, textSize);
    const move = (await page.getByRole("button", { name: "Move stops" }).boundingBox())!;
    // 6px: the invisible ring that widens the button's hit area on touch screens.
    for (const box of [(await card.boundingBox())!, (await page.getByRole("combobox").boundingBox())!]) {
      expect(box.x + box.width).toBeLessThanOrEqual(move.x - 6);
    }
  });

  test(`568x320 with ${textSize} text: the open stop card ends on the screen`, async ({ page }) => {
    const card = await openStopCard(page, 568, 320, textSize);
    const box = (await card.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(320);
    // Nothing in the narrow card sticks out sideways.
    expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
}
