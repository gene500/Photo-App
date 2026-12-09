// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerSecurityPanel } from "./OwnerSecurityPanel";

const zero = { login_locked: 0, budget_80: 0 };
const payload = (events: unknown[], last24h = zero) => ({ events, counts: { last24h, last7d: last24h } });
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => vi.restoreAllMocks());

describe("OwnerSecurityPanel", () => {
  it("asks the owner route on mount and shows the summary and plain-language rows", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      ok(payload(
        [
          { id: "1", kind: "login_locked", detail: "email_locked", at: "2026-12-06T10:00:00.000Z" },
          { id: "2", kind: "budget_80", detail: "mapbox-directions", at: "2026-12-05T09:00:00.000Z" },
        ],
        { login_locked: 1, budget_80: 1 },
      )),
    );
    render(<OwnerSecurityPanel />);
    expect(await screen.findByText("2 events in the last 24 hours")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/owner/security-events", expect.objectContaining({ cache: "no-store" }));
    expect(screen.getByText("Sign-in locked after too many tries")).toBeTruthy();
    expect(screen.getByText("One email address was locked.")).toBeTruthy();
    expect(screen.getByText("A monthly provider allowance reached 80%")).toBeTruthy();
    expect(screen.getByText("Mapbox directions")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(document.querySelectorAll("time")).toHaveLength(2);
    expect(screen.getByRole("heading", { name: "Security events" })).toBeTruthy();
  });

  it("uses the singular for one event", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok(payload([{ id: "1", kind: "cron_failed", detail: null, at: "2026-12-06T10:00:00.000Z" }], { login_locked: 1, budget_80: 0 })));
    render(<OwnerSecurityPanel />);
    expect(await screen.findByText("1 event in the last 24 hours")).toBeTruthy();
  });

  it("shows an empty state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok(payload([])));
    render(<OwnerSecurityPanel />);
    expect(await screen.findByText("Nothing suspicious has been recorded.")).toBeTruthy();
    expect(screen.getByText("0 events in the last 24 hours")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("shows an error as an alert and recovers with Refresh", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 500 })).mockResolvedValue(ok(payload([])));
    render(<OwnerSecurityPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Nothing suspicious has been recorded.")).toBeTruthy();
  });

  it("treats a network failure as an error, and an unknown kind as a neutral label", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(ok(payload([{ id: "9", kind: "something_new", detail: "not-in-list", at: "2026-12-06T10:00:00.000Z" }])));
    render(<OwnerSecurityPanel />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Other event")).toBeTruthy();
    expect(screen.queryByText("not-in-list")).toBeNull();
  });

  it("disables Refresh while loading", async () => {
    let release: (r: Response) => void = () => undefined;
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise((r) => (release = r)));
    render(<OwnerSecurityPanel />);
    expect((screen.getByRole("button", { name: "Refreshing…" }) as HTMLButtonElement).disabled).toBe(true);
    release(ok(payload([])));
    await screen.findByText("0 events in the last 24 hours");
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("N8-1: a login_locked row with detail password_proof is labelled as the wrong current-password limit; 'account' keeps the old label", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok(payload([
      { id: "1", kind: "login_locked", detail: "password_proof", at: "2026-12-06T10:00:00.000Z" },
      { id: "2", kind: "login_locked", detail: "account", at: "2026-12-06T09:00:00.000Z" },
    ], { login_locked: 2, budget_80: 0 })));
    render(<OwnerSecurityPanel />);
    expect(await screen.findByText("Too many wrong current-password tries")).toBeTruthy();
    expect(screen.getByText("Sign-in locked after too many tries")).toBeTruthy();
    expect(screen.getAllByText("Counted for one account.")).toHaveLength(2);
  });

  it("N8-2: after a failed Refresh the count line stays and the old list is marked out of date", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(ok(payload([{ id: "1", kind: "cron_failed", detail: null, at: "2026-12-06T10:00:00.000Z" }], { login_locked: 1, budget_80: 0 })))
      .mockResolvedValue(new Response("{}", { status: 500 }));
    render(<OwnerSecurityPanel />);
    await screen.findByText("1 event in the last 24 hours");
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain("out of date");
    expect(screen.getByText(/1 event in the last 24 hours/)).toBeTruthy();
    expect(screen.getByRole("list", { name: /out of date/ })).toBeTruthy();
  });
});
