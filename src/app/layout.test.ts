import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({ Geist: () => ({ variable: "g" }), Bricolage_Grotesque: () => ({ variable: "b" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/components/offline/ServiceWorkerRegister", () => ({ ServiceWorkerRegister: () => null }));
vi.mock("@/components/settings/InitScript", () => ({ InitScript: () => null }));
vi.mock("@/components/settings/SettingsProvider", () => ({ SettingsProvider: () => null }));
vi.mock("./globals.css", () => ({}));

describe("root layout head (O7-1)", () => {
  it("sets the browser theme colour and an apple-touch-icon that exists in public/", async () => {
    const { viewport, metadata } = await import("./layout");
    expect(viewport.themeColor).toBe("#d9c7a3");
    const apple = (metadata.icons as { apple: string }).apple;
    expect(apple).toBe("/icons/icon-192.png");
    const { existsSync } = await import("node:fs");
    expect(existsSync(`public${apple}`)).toBe(true);
  });
});
