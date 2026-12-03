// @vitest-environment jsdom
// F21-46: keyboard focus must not fall to the page when the control that had it goes away.
import { useState } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => {
  class ApiError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
  }
  return { ApiError, api: { uploadPhoto: vi.fn(), removePhoto: vi.fn(), createShare: vi.fn(), revokeShare: vi.fn(), createTrip: vi.fn() } };
});
vi.mock("@/lib/use-weather", () => ({ useWeatherLine: () => null }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ signOut: vi.fn(), signIn: vi.fn() }));
import { api } from "@/lib/api-client";
import type { Stop } from "@/lib/types";
import { ErrorBanner } from "./ErrorBanner";
import { DeleteAccountButton, ChangePasswordButton } from "./SignOutButton";
import { ShareControl } from "./editor/ShareControl";
import { StartTimeControl } from "./editor/StartTimeControl";
import { StopDrawer } from "./editor/StopDrawer";
import { SuggestionsPanel, type SuggestionsStatus } from "./editor/SuggestionsPanel";
import { NewTripForm } from "./trips/NewTripForm";

const stop: Stop = {
  id: "s1", tripId: "t1", order: 0, name: "Tunnel View", lat: 37.7156, lng: -119.6773,
  notes: null, source: "suggested", photoUrl: null, visited: false, lightPref: "any", priority: "normal", dwellMinutes: 30, shotNotes: null,
  shotChecklist: [{ text: "one", done: false }, { text: "two", done: false }, { text: "three", done: false }], access: null, accessResolvedAt: null,
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const focused = () => document.activeElement as HTMLElement;
const press = async (el: HTMLElement) => {
  act(() => el.focus());
  await userEvent.keyboard("{Enter}");
};

beforeEach(() => vi.clearAllMocks());

describe("ErrorBanner dismiss", () => {
  function Harness({ before = true }: { before?: boolean }) {
    const [error, setError] = useState<string | null>("Routing failed");
    return (
      <div>
        {before && <button type="button">before</button>}
        <ErrorBanner message={error} onDismiss={() => setError(null)} />
        <button type="button">after</button>
      </div>
    );
  }

  it("hands focus to the control before the banner", async () => {
    render(<Harness />);
    await press(button("Dismiss error"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(focused()).toBe(button("before"));
  });

  it("hands focus to the next control when nothing comes before it", async () => {
    render(<Harness before={false} />);
    await press(button("Dismiss error"));
    expect(focused()).toBe(button("after"));
  });
});

describe("StopDrawer", () => {
  const drawer = (onSave: () => Promise<void> = vi.fn(async () => {})) => render(<StopDrawer plannedDate="2026-07-01" stop={stop} onClose={vi.fn()} onSave={onSave} onPhotoChange={vi.fn()} />);

  it("keeps focus inside after dismissing a save error, so Escape still works", async () => {
    drawer(vi.fn(async () => { throw new Error("Couldn't save"); }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "!");
    await userEvent.click(button("Save"));
    await press(await screen.findByRole("button", { name: "Dismiss error" }));
    expect(screen.getByRole("dialog").contains(focused())).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(screen.getByText("You have unsaved edits. Discard them and close?")).toBeTruthy();
  });

  it("moves focus to the neighbouring shot, then to Add a shot, as shots are deleted", async () => {
    drawer();
    await press(button("Delete shot two"));
    expect(focused()).toBe(button("Delete shot three"));
    await userEvent.keyboard("{Enter}");
    expect(focused()).toBe(button("Delete shot one"));
    await userEvent.keyboard("{Enter}");
    expect(focused()).toBe(screen.getByRole("textbox", { name: "Add a shot" }));
  });
});

describe("ShareControl", () => {
  const TOKEN = "t".repeat(43);

  it("moves focus to Keep when asking to revoke, and back to Revoke link", async () => {
    render(<ShareControl tripId="t1" shareToken={TOKEN} onChange={vi.fn()} />);
    await userEvent.click(button("Share"));
    await press(button("Revoke link"));
    expect(focused()).toBe(button("Keep"));
    await userEvent.keyboard("{Enter}");
    expect(focused()).toBe(button("Revoke link"));
  });

  it("keeps Create link focused through a failed attempt and after dismissing its error", async () => {
    let fail!: (e: unknown) => void;
    vi.mocked(api.createShare).mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    render(<ShareControl tripId="t1" shareToken={null} onChange={vi.fn()} />);
    await userEvent.click(button("Share"));
    await press(button("Create link"));
    const create = button("Create link") as HTMLButtonElement;
    expect(create.disabled).toBe(false); // a disabled button drops focus to the page
    expect(create.getAttribute("aria-disabled")).toBe("true");
    await userEvent.keyboard("{Enter}");
    expect(api.createShare).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("The server had a problem.")));
    expect(focused()).toBe(create);
    await press(button("Dismiss error"));
    expect(focused()).toBe(button("Create link"));
  });
});

describe("Reset to now", () => {
  const props = { plannedDate: "2026-07-01", departAt: "2026-07-01T15:00:00.000Z", defaultDepartAt: "2026-07-01T20:00:00.000Z", onChange: vi.fn() };
  function Harness({ hour24 = false }: { hour24?: boolean }) {
    const [departAt, setDepartAt] = useState<string>(props.departAt);
    return <StartTimeControl {...props} hour24={hour24} departAt={departAt} onReset={() => setDepartAt(props.defaultDepartAt)} />;
  }

  it("hands focus to the time field", async () => {
    render(<Harness />);
    await press(button("Reset to now"));
    expect(screen.queryByRole("button", { name: "Reset to now" })).toBeNull();
    expect(focused()).toBe(screen.getByLabelText("Start time"));
  });

  it("hands focus to the hour list in 24-hour mode", async () => {
    render(<Harness hour24 />);
    await press(button("Reset to now"));
    expect(focused()).toBe(screen.getByLabelText("Start time hour"));
  });
});

describe("Suggestions Retry", () => {
  it("hands focus to Find photo spots", async () => {
    function Harness() {
      const [status, setStatus] = useState<SuggestionsStatus>("error");
      const noop = () => {};
      return <SuggestionsPanel suggestions={[]} error="Search failed" status={status} canSearch onFind={() => setStatus("loading")} onAccept={noop} onDismiss={noop} onDismissError={noop} />;
    }
    render(<Harness />);
    await press(button("Retry"));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(focused()).toBe(button("Searching…"));
  });
});

describe("Settings account forms", () => {
  it.each([
    ["Delete account…", <DeleteAccountButton key="d" />],
    ["Change password…", <ChangePasswordButton key="c" />],
  ])("Cancel returns focus to %s", async (name, element) => {
    render(element);
    await userEvent.click(button(name));
    await press(button("Cancel"));
    expect(focused()).toBe(button(name));
  });

  it("does not take focus on first render", () => {
    render(<DeleteAccountButton />);
    expect(focused()).toBe(document.body);
  });
});

describe("Create trip", () => {
  it("keeps the button focused through a failed attempt and sends it once", async () => {
    let fail!: (e: unknown) => void;
    vi.mocked(api.createTrip).mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    render(<NewTripForm />);
    await userEvent.type(screen.getByLabelText("Trip name"), "Sierra loop");
    await press(button("Create trip"));
    const create = button("Create trip") as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    expect(create.getAttribute("aria-disabled")).toBe("true");
    await userEvent.keyboard("{Enter}");
    expect(api.createTrip).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("The server had a problem.")));
    await waitFor(() => expect(create.getAttribute("aria-disabled")).toBeNull());
    expect(focused()).toBe(create);
  });
});
