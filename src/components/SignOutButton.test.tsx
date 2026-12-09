// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMemoryStorage } from "../../tests/helpers/memory-storage";
import { enableOfflineSaving, listTripCopies, saveTripCopy } from "@/lib/offline-store";

const signOut = vi.fn();
const signIn = vi.fn();
vi.mock("next-auth/react", () => ({ signOut: (o: unknown) => signOut(o), signIn: (...a: unknown[]) => signIn(...a) }));
const signOutEverywhere = vi.fn();
const deleteAccount = vi.fn();
const changePassword = vi.fn();
vi.mock("@/lib/api-client", () => {
  class ApiError extends Error {
    constructor(readonly status: number, message: string, readonly reason?: string) { super(message); }
  }
  return { ApiError, api: { signOutEverywhere: () => signOutEverywhere(), deleteAccount: (p: unknown) => deleteAccount(p), changePassword: (a: string, b: string) => changePassword(a, b) } };
});
import { ApiError } from "@/lib/api-client";
import { ChangePasswordButton, DeleteAccountButton, SignOutButton, SignOutEverywhereButton } from "./SignOutButton";

beforeEach(() => {
  installMemoryStorage();
  localStorage.setItem("rtpp.offline.owner", "u1"); // a signed-in page has claimed the device
  signOut.mockReset();
});

describe("SignOutButton", () => {
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign } as unknown as Location);
    signOut.mockResolvedValue({ url: "/login" });
  });
  afterEach(() => { enableOfflineSaving(); vi.restoreAllMocks(); });

  it("signs out, then clears the offline copies and switches saving off", async () => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    expect(listTripCopies()).toHaveLength(1);
    let copiesAtSignOut = -1;
    signOut.mockImplementation(async () => { copiesAtSignOut = listTripCopies().length; return { url: "/login" }; });
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(signOut).toHaveBeenCalledWith({ callbackUrl: "/login", redirect: false });
    expect(copiesAtSignOut).toBe(1);
    expect(listTripCopies()).toEqual([]);
    expect(assign).toHaveBeenCalledWith("/login");
    expect(saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] })).toBe(false);
  });

  it("offline: says so and leaves the copies and saving untouched", async () => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toContain("offline");
    expect(signOut).not.toHaveBeenCalled();
    expect(listTripCopies()).toHaveLength(1);
    expect(saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] })).toBe(true);
  });

  it("a failed sign-out is caught and keeps the copies", async () => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    signOut.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't sign out");
    expect(listTripCopies()).toHaveLength(1);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("SignOutButton: the server did not sign us out", () => {
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign } as unknown as Location);
  });
  afterEach(() => { enableOfflineSaving(); vi.restoreAllMocks(); });

  it.each([
    ["a 500 body without a url", { message: "There is a problem with the server configuration." }],
    ["an error redirect", { url: "http://localhost/api/auth/error?error=Configuration" }],
    ["a bad-csrf redirect", { url: "http://localhost/api/auth/signout?csrf=true" }],
    ["no answer at all", undefined],
  ])("%s is not a success: copies stay, no redirect, a retry works", async (_label, answer) => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    signOut.mockResolvedValueOnce(answer);
    render(<SignOutButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't sign out");
    expect(listTripCopies()).toHaveLength(1);
    expect(assign).not.toHaveBeenCalled();
    expect(saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] })).toBe(true);
    signOut.mockResolvedValueOnce({ url: "/login" });
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(assign).toHaveBeenCalledWith("/login");
    expect(listTripCopies()).toEqual([]);
  });
});

describe("SignOutEverywhereButton", () => {
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign } as unknown as Location);
    signOut.mockResolvedValue({ url: "/login" });
  });
  afterEach(() => { enableOfflineSaving(); vi.restoreAllMocks(); });

  it("revokes sessions on the server, clears copies, then signs this device out", async () => {
    saveTripCopy({ id: "t", name: "T", plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });
    signOutEverywhere.mockResolvedValue(undefined);
    render(<SignOutEverywhereButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out on all devices" }));
    expect(signOutEverywhere).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ callbackUrl: "/login?message=signed-out-everywhere", redirect: false });
    expect(listTripCopies()).toEqual([]);
  });

  it("Escape closes the change-password and delete-account forms (O1)", async () => {
    const { unmount } = render(<ChangePasswordButton />);
    await userEvent.click(screen.getByRole("button", { name: "Change password…" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Change password…" })).toBeTruthy();
    unmount();
    render(<DeleteAccountButton />);
    await userEvent.click(screen.getByRole("button", { name: "Delete account…" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Delete account…" })).toBeTruthy();
  });

  it("shows an error, and lets the user retry, when this device's sign-out fails afterwards", async () => {
    signOutEverywhere.mockReset();
    signOutEverywhere.mockResolvedValue(undefined);
    signOut.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<SignOutEverywhereButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out on all devices" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't sign out");
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(assign).toHaveBeenCalledWith("/login");
    expect(signOutEverywhere).toHaveBeenCalledTimes(1);
  });

  it("stays signed in and shows the error when the server call fails", async () => {
    signOutEverywhere.mockRejectedValue(new Error("Not signed in"));
    render(<SignOutEverywhereButton />);
    await userEvent.click(screen.getByRole("button", { name: "Sign out on all devices" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not signed in");
    expect(signOut).not.toHaveBeenCalled();
  });
});

describe("DeleteAccountButton (Google-only account)", () => {
  beforeEach(() => { signIn.mockReset(); deleteAccount.mockReset(); });

  it("does not print the email in the prompt", async () => {
    render(<DeleteAccountButton hasPassword={false} />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    expect(document.body.textContent).not.toContain("@");
    expect(document.body.textContent).toContain("Type your email address");
  });

  it("on a reauth answer shows the message and a button that forces a fresh Google login", async () => {
    deleteAccount.mockRejectedValue(new ApiError(403, "Please sign in again to delete your account", "reauth"));
    render(<DeleteAccountButton hasPassword={false} />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    await userEvent.type(screen.getByLabelText("Email address"), "me@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Please sign in again to delete your account");
    expect(signOut).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Sign in with Google again" }));
    expect(signIn).toHaveBeenCalledWith("google", { callbackUrl: window.location.href }, { prompt: "select_account" });
  });
});

describe("DeleteAccountButton and ChangePasswordButton finish with the awaited sign-out", () => {
  const assign = vi.fn();
  beforeEach(() => {
    assign.mockReset();
    deleteAccount.mockReset();
    changePassword.mockReset();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign } as unknown as Location);
    signOut.mockResolvedValue({ url: "/login" });
  });
  afterEach(() => { enableOfflineSaving(); vi.restoreAllMocks(); });

  it("delete account: signs out without a redirect, then navigates", async () => {
    deleteAccount.mockResolvedValue(undefined);
    render(<DeleteAccountButton />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/login"));
    expect(signOut).toHaveBeenCalledWith({ callbackUrl: "/login?message=account-deleted", redirect: false });
  });

  it("delete account: a failing sign-out is shown, not swallowed", async () => {
    deleteAccount.mockResolvedValue(undefined);
    signOut.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<DeleteAccountButton />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't sign out");
    expect(assign).not.toHaveBeenCalled();
  });

  it("change password: a failing sign-out is shown, not swallowed", async () => {
    changePassword.mockResolvedValue(undefined);
    signOut.mockResolvedValue({ message: "boom" });
    render(<ChangePasswordButton />);
    await userEvent.click(screen.getByRole("button", { name: /Change password/ }));
    await userEvent.type(screen.getByLabelText("Current password"), "oldpassword");
    await userEvent.type(screen.getByLabelText("New password"), "newpassword1");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't sign out");
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("Settings submit buttons keep keyboard focus while busy", () => {
  beforeEach(() => {
    deleteAccount.mockReset();
    changePassword.mockReset();
    signOutEverywhere.mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("change password: the submit button is aria-disabled, not disabled, while pending, and ignores a second press", async () => {
    changePassword.mockReturnValue(new Promise(() => {}));
    render(<ChangePasswordButton />);
    await userEvent.click(screen.getByRole("button", { name: /Change password/ }));
    await userEvent.type(screen.getByLabelText("Current password"), "oldpassword");
    await userEvent.type(screen.getByLabelText("New password"), "newpassword1");
    const submit = screen.getByRole("button", { name: "Change password" });
    submit.focus();
    await userEvent.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Changing…" });
    expect(busy.hasAttribute("disabled")).toBe(false);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(busy);
    await userEvent.keyboard("{Enter}");
    expect(changePassword).toHaveBeenCalledTimes(1);
  });

  it("delete account: not disabled while the password is empty, and empty submits do nothing", async () => {
    render(<DeleteAccountButton />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    const submit = screen.getByRole("button", { name: "Delete my account" });
    expect(submit.hasAttribute("disabled")).toBe(false);
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(submit);
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it("sign out everywhere: keeps focus while busy", async () => {
    signOutEverywhere.mockReturnValue(new Promise(() => {}));
    render(<SignOutEverywhereButton />);
    const b = screen.getByRole("button", { name: "Sign out on all devices" });
    b.focus();
    await userEvent.keyboard("{Enter}");
    expect(b.hasAttribute("disabled")).toBe(false);
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(b);
  });

  it("change password: a new password under 8 characters gets an inline reason and sends nothing", async () => {
    changePassword.mockReset();
    render(<ChangePasswordButton />);
    await userEvent.click(screen.getByRole("button", { name: /Change password/ }));
    await userEvent.type(screen.getByLabelText("Current password"), "oldpassword");
    await userEvent.type(screen.getByLabelText("New password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at least 8 characters");
    expect(changePassword).not.toHaveBeenCalled();
  });
});

// A class-level check: jsdom cannot measure that the forms fit a phone at 150-200% text (F21-50).
describe("account forms at large text", () => {
  it.each([
    ["Delete account…", <DeleteAccountButton key="d" />],
    ["Change password…", <ChangePasswordButton key="c" />],
  ])("lets the buttons of %s wrap and long words break instead of widening the page", async (trigger, element) => {
    const { container } = render(element);
    await userEvent.click(screen.getByRole("button", { name: trigger }));
    const form = container.querySelector("form")!;
    expect(form.className).toContain("min-w-0");
    expect(form.className).toContain("[overflow-wrap:anywhere]");
    expect(screen.getByRole("button", { name: "Cancel" }).parentElement!.className).toContain("flex-wrap");
  });
});

describe("DeleteAccountButton shared-trip warning (A117)", () => {
  it("says plainly that shared trips are deleted for everyone, and how many of the account's trips have other people", async () => {
    const { rerender } = render(<DeleteAccountButton sharedTrips={3} />);
    await userEvent.click(screen.getByRole("button", { name: /Delete account/ }));
    const text = screen.getByTestId("shared-trips-warning").textContent ?? "";
    expect(text).toContain("shared with other people are deleted for everyone");
    expect(text).toContain("3 of your trips have other people on them.");
    expect(text).toContain("Trips you only joined are not deleted");
    rerender(<DeleteAccountButton sharedTrips={1} />);
    expect(screen.getByTestId("shared-trips-warning").textContent).toContain("1 of your trips has other people on it.");
    rerender(<DeleteAccountButton sharedTrips={0} />);
    expect(screen.getByTestId("shared-trips-warning").textContent).toContain("None of your trips has other people on it right now.");
  });
});
