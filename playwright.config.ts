import { defineConfig, devices } from "@playwright/test";

// E2E_PORT lets two checkouts run e2e side by side.
const PORT = Number(process.env.E2E_PORT ?? 3100);

// Layout-relevant specs that also run at phone sizes (A104). Specs that set their own viewport (layout-fill, empty-hint, popover-placement,
// short-landscape, keyboard-portrait, marker-fan, zoom-fit, a11y) are left out: the phone project size would be overridden anyway. Specs that
// need a mouse hover or mouse drag (suggestion-photo, reorder-visited, the drag tests in short-landscape) are left out too.
const toMatch = (names: string[]) => names.map((n) => new RegExp(`${n}\\.spec\\.ts$`));
const PHONE_SPECS = toMatch([
  "smoke", "golden-path", "share-link", "sky-preview", "first-stop-suggestions", "alternatives", "shot-list", "reopen-trip",
  "phone-layout", "route-flow", "keyboard-reorder", "suggestions-survive", "optimize-route", "settings", "delete-account",
]);
const phone = (width: number, height: number) => ({
  ...devices["Pixel 5"], // chromium, touch, mobile user agent
  viewport: { width, height },
});

// Screenshot comparison (A105). These projects run only with SCREENSHOTS=1 (npm run e2e:screenshots), never in `npm run e2e`: baselines
// come from CI's Linux (fonts differ from the Pi), made by the update-screenshots workflow. With SCREENSHOTS=1 ONLY these projects exist.
const SCREENSHOTS = process.env.SCREENSHOTS === "1";
const SHOTS_SPEC = /screenshots\.spec\.ts$/;

const regularProjects = [
  { name: "chromium", testIgnore: SHOTS_SPEC, use: { ...devices["Desktop Chrome"] } },
  { name: "phone", testMatch: PHONE_SPECS, use: phone(390, 844) },
  { name: "phone-small", testMatch: PHONE_SPECS, use: phone(320, 568) },
  { name: "phone-landscape", testMatch: PHONE_SPECS, use: phone(568, 320) },
];
const screenshotProjects = [
  { name: "screenshots", testMatch: SHOTS_SPEC, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, colorScheme: "light" as const, reducedMotion: "reduce" as const } },
  { name: "screenshots-phone", testMatch: SHOTS_SPEC, use: { ...phone(390, 844), colorScheme: "light" as const, reducedMotion: "reduce" as const } },
];

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  // The dev server compiles each page on first visit; a cold CI runner needs more room than a warm laptop.
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  // Default snapshot names (<name>-<project>-<platform>.png) are kept; only Linux baselines are made, in CI.
  expect: { timeout: process.env.CI ? 15_000 : 5_000, toHaveScreenshot: { animations: "disabled", caret: "hide", maxDiffPixelRatio: 0.01 } },
  use: { baseURL: `http://localhost:${PORT}`, trace: "retain-on-failure" },
  projects: SCREENSHOTS ? screenshotProjects : regularProjects,
  webServer: {
    command: "npm run e2e:server",
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
