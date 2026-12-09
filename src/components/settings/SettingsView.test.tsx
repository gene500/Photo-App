// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage, type MemoryStorage } from "../../../tests/helpers/memory-storage";
import { listTripCopies, saveTripCopy } from "@/lib/offline-store";
import { SETTINGS_KEY } from "@/lib/settings";

vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

let storage: MemoryStorage;
async function setup(email: string | null = "me@example.com") {
  vi.resetModules();
  const { SettingsProvider } = await import("./SettingsProvider");
  const { SettingsView } = await import("./SettingsView");
  render(<SettingsProvider><SettingsView email={email} /></SettingsProvider>);
}
const saved = () => JSON.parse(storage.getItem(SETTINGS_KEY) ?? "{}");

beforeEach(() => {
  storage = installMemoryStorage();
  storage.setItem("rtpp.offline.owner", "u1");
  for (const a of ["data-theme", "data-text-size", "data-reduce-motion"]) document.documentElement.removeAttribute(a);
});

describe("SettingsView", () => {
  it("O9-5: says appearance settings are saved on this device and account actions change the server", async () => {
    await setup();
    expect(screen.getByText(/saved on this device only\. Account actions below change your account on the server/)).toBeTruthy();
  });

  it("O9-1: segment labels never break mid-word (normal overflow-wrap, keep-all) and wrap whole options instead", async () => {
    await setup();
    const label = screen.getByText("Extra large");
    expect(label.className).toContain("[overflow-wrap:normal]");
    expect(label.className).toContain("[word-break:keep-all]");
    expect(label.className).not.toContain("anywhere");
    expect(label.closest("label")?.className).toContain("min-w-fit");
  });

  it("Back returns to the previous page when the user came from inside the app", async () => {
    await setup();
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    vi.spyOn(window.history, "length", "get").mockReturnValue(3);
    window.sessionStorage.setItem("rtpp.inapp.v1", "1");
    await userEvent.click(screen.getByRole("link", { name: "‹ Back" }));
    expect(back).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("Back falls back to the trips list on a direct visit", async () => {
    await setup();
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    window.sessionStorage.removeItem("rtpp.inapp.v1");
    const link = screen.getByRole("link", { name: "‹ Back" });
    expect(link.getAttribute("href")).toBe("/trips");
    await userEvent.click(link);
    expect(back).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("shows the account email and a sign out button", async () => {
    await setup();
    expect(screen.getByText("me@example.com")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("has an Optimize route section where priority focus is the default and time priority can be picked", async () => {
    await setup();
    expect(document.getElementById("optimize")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Priority focus" })).toHaveProperty("checked", true);
    await userEvent.click(screen.getByRole("radio", { name: "Time focus" }));
    expect(saved().optimizeFocus).toBe("time");
  });

  it("Re-optimize when I tick a stop is a checkbox: on by default, saves when off, reset turns it back on", async () => {
    await setup();
    const box = screen.getByRole("checkbox", { name: /Re-optimize when I tick a stop/ });
    expect(box).toHaveProperty("checked", true);
    await userEvent.click(box);
    expect(saved().autoReoptimize).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByRole("checkbox", { name: /Re-optimize when I tick a stop/ })).toHaveProperty("checked", true);
  });

  it("Start from my location: off by default, saves, notes privacy, and reset turns it off", async () => {
    Object.defineProperty(navigator, "geolocation", { value: { getCurrentPosition: vi.fn() }, configurable: true });
    await setup();
    const box = screen.getByRole("checkbox", { name: /Start from my location/ });
    expect(box).toHaveProperty("checked", false);
    expect(screen.getByText(/not saved/)).toBeTruthy();
    await userEvent.click(box);
    expect(saved().startFromLocation).toBe(true);
    // Setting it never asks the browser for the position.
    expect(vi.mocked(navigator.geolocation.getCurrentPosition)).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByRole("checkbox", { name: /Start from my location/ })).toHaveProperty("checked", false);
    Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true });
  });

  it("Start from my location is disabled with a reason where location is not available", async () => {
    Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true });
    await setup();
    expect(screen.getByRole("checkbox", { name: /Start from my location/ })).toHaveProperty("disabled", true);
    expect(screen.getByText(/Not available here/)).toBeTruthy();
  });

  it("Show hikes is a labelled checkbox: on by default, saves when switched off, and reset turns it back on", async () => {
    await setup();
    const box = screen.getByRole("checkbox", { name: /Show hikes/ });
    expect(box).toHaveProperty("checked", true);
    box.focus();
    await userEvent.keyboard(" ");
    expect(box).toHaveProperty("checked", false);
    expect(saved().showHikes).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByRole("checkbox", { name: /Show hikes/ })).toHaveProperty("checked", true);
    expect(saved().showHikes).not.toBe(false);
  });

  it("restores a saved Show hikes off after a reload", async () => {
    storage.setItem(SETTINGS_KEY, JSON.stringify({ showHikes: false, version: 2 }));
    await setup();
    expect(screen.getByRole("checkbox", { name: /Show hikes/ })).toHaveProperty("checked", false);
  });

  it("segmented controls are labelled radio groups that save immediately", async () => {
    await setup();
    expect(screen.getByRole("radio", { name: "System" })).toHaveProperty("checked", true);
    await userEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(saved().theme).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await userEvent.click(screen.getByRole("radio", { name: "Large" }));
    expect(document.documentElement.getAttribute("data-text-size")).toBe("large");
    await userEvent.click(screen.getByRole("radio", { name: "Metric" }));
    await userEvent.click(screen.getByRole("radio", { name: "24-hour" }));
    expect(saved()).toMatchObject({ distanceUnit: "km", timeFormat: "24h" });
    expect(screen.getByRole("group", { name: "Theme" })).toBeTruthy();
  });

  it("reduce motion toggles the attribute", async () => {
    await setup();
    await userEvent.click(screen.getByRole("checkbox", { name: /Reduce motion/ }));
    expect(document.documentElement.getAttribute("data-reduce-motion")).toBe("true");
  });

  it("clamps the default dwell minutes and snaps back on blur", async () => {
    await setup();
    const input = screen.getByLabelText(/Time at each new stop/);
    await userEvent.clear(input);
    expect(saved().defaultDwellMinutes).toBeUndefined();
    await userEvent.type(input, "9999");
    expect(saved().defaultDwellMinutes).toBe(480);
    await userEvent.tab();
    expect((input as HTMLInputElement).value).toBe("480");
  });

  it("clears saved offline copies and confirms", async () => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    await setup();
    const before = screen.getAllByRole("status");
    expect(before.map((s) => s.textContent).join("")).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "Clear saved offline copies" }));
    expect(listTripCopies()).toEqual([]);
    // The status was on the page before it was filled, so it is read out (F21-51).
    expect(before).toContain(screen.getByText("Saved offline copies cleared."));
  });

  it("says the settings were reset, again after a second reset (F21-51)", async () => {
    await setup();
    const before = screen.getAllByRole("status");
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    const region = screen.getByText("Settings reset to defaults.");
    expect(before).toContain(region);
    const first = region.textContent;
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(region.textContent!.trim()).toBe("Settings reset to defaults.");
    expect(region.textContent).not.toBe(first);
  });

  it("gives every segment the class the high contrast rule marks, right after its radio (F21-47)", async () => {
    await setup();
    for (const radio of screen.getAllByRole("radio")) expect(radio.nextElementSibling?.classList.contains("segment-option")).toBe(true);
  });

  it("reset restores the defaults", async () => {
    await setup();
    await userEvent.click(screen.getByRole("radio", { name: "Dark" }));
    await userEvent.click(screen.getByRole("radio", { name: "Extra large" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByRole("radio", { name: "System" })).toHaveProperty("checked", true);
    expect(screen.getByRole("radio", { name: "Default" , checked: true })).toBeTruthy();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });
});

describe("time format labels", () => {
  it("does not claim to follow the device locale (auto is the 12-hour clock)", async () => {
    await setup();
    expect(screen.queryByText("Device default")).toBeNull();
    expect(screen.getByText("System (12-hour)")).toBeTruthy();
  });

  it("has a skip link to the main content", async () => {
    await setup();
    expect(screen.getByRole("link", { name: "Skip to content" }).getAttribute("href")).toBe("#main-content");
    expect(screen.getByRole("main").id).toBe("main-content");
  });


  it("lets the title row wrap, so the Back link cannot push the page wider than a small screen at large text sizes", async () => {
    await setup();
    const row = screen.getByRole("heading", { name: "Settings" }).parentElement!;
    expect(row.className).toContain("flex-wrap");
  });
});


describe("SettingsView usage link", () => {
  it("shows the usage link only to the owner", async () => {
    vi.resetModules();
    const { SettingsProvider } = await import("./SettingsProvider");
    const { SettingsView } = await import("./SettingsView");
    const { unmount } = render(<SettingsProvider><SettingsView email="me@example.com" isOwner /></SettingsProvider>);
    expect(screen.getByRole("link", { name: /api usage/i }).getAttribute("href")).toBe("/settings/usage");
    unmount();
    render(<SettingsProvider><SettingsView email="me@example.com" /></SettingsProvider>);
    expect(screen.queryByRole("link", { name: /api usage/i })).toBeNull();
  });

  it("shows the security panel only to the owner", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ events: [], counts: { last24h: {}, last7d: {} } }), { status: 200 })));
    const { SettingsProvider } = await import("./SettingsProvider");
    const { SettingsView } = await import("./SettingsView");
    const { unmount } = render(<SettingsProvider><SettingsView email="me@example.com" isOwner /></SettingsProvider>);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/owner/security-events"), expect.anything());
    unmount();
    vi.mocked(fetch).mockClear();
    render(<SettingsProvider><SettingsView email="me@example.com" /></SettingsProvider>);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/api/owner/security-events"), expect.anything());
    vi.unstubAllGlobals();
  });
});

describe("SettingsView account ID (A97)", () => {
  async function account(writeText: (text: string) => Promise<void>) {
    vi.resetModules();
    const { SettingsProvider } = await import("./SettingsProvider");
    const { SettingsView } = await import("./SettingsView");
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<SettingsProvider><SettingsView email="me@example.com" userId="cm123abc" /></SettingsProvider>);
    return user;
  }

  it("shows the signed-in account's ID with an explanation", async () => {
    await account(async () => {});
    expect(screen.getByText("cm123abc")).toBeTruthy();
    expect(screen.getByText(/tells your account apart/i)).toBeTruthy();
  });

  it("copies it with the keyboard and says so", async () => {
    const writeText = vi.fn(async () => {});
    const user = await account(writeText);
    screen.getByRole("button", { name: "Copy account ID" }).focus();
    await user.keyboard("{Enter}");
    expect(writeText).toHaveBeenCalledWith("cm123abc");
    expect(await screen.findByText("Account ID copied.")).toHaveProperty("role", "status");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy account ID" }));
  });

  it("says how to copy it by hand when the clipboard refuses", async () => {
    const user = await account(async () => { throw new Error("denied"); });
    await user.click(screen.getByRole("button", { name: "Copy account ID" }));
    expect(await screen.findByText("Couldn't copy. Select the ID and copy it by hand.")).toBeTruthy();
  });
});

describe("SettingsView account name and shared trips (A117)", () => {
  it("shows the name field with the saved name, and passes the shared-trip count to the delete prompt", async () => {
    vi.resetModules();
    const { SettingsProvider } = await import("./SettingsProvider");
    const { SettingsView } = await import("./SettingsView");
    render(<SettingsProvider><SettingsView email="me@example.com" userId="u1" name="Ann" sharedTrips={2} /></SettingsProvider>);
    expect((screen.getByLabelText("Your name") as HTMLInputElement).value).toBe("Ann");
    await userEvent.click(screen.getByRole("button", { name: /^Delete account/ }));
    expect(screen.getByTestId("shared-trips-warning").textContent).toContain("2 of your trips have other people on them.");
  });
});
