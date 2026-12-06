// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({ api: { tripVersion: vi.fn() } }));
import { api } from "@/lib/api-client";
import { removeTripCopy } from "@/lib/offline-store";
vi.mock("@/lib/offline-store", () => ({ removeTripCopy: vi.fn() }));
import { BACKOFF_MS, POLL_MS, SYNC_STOPPED_GONE, SYNC_STOPPED_SESSION, useTripSync } from "./use-trip-sync";

const version = vi.mocked(api.tripVersion);
const fail = (status: number) => Object.assign(new Error("nope"), { status });
const setVisibility = (state: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
};

function setup(over: Partial<Parameters<typeof useTripSync>[0]> = {}) {
  const refresh = vi.fn();
  const hasLocalChanges = vi.fn(() => false);
  const view = renderHook((p: Parameters<typeof useTripSync>[0]) => useTripSync(p), { initialProps: { tripId: "t1", enabled: true, hasLocalChanges, refresh, ...over } });
  return { ...view, refresh, hasLocalChanges };
}

/** Lets the pending promise callbacks run. */
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("useTripSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    version.mockReset();
    vi.mocked(removeTripCopy).mockClear();
    setVisibility("visible");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("makes no request for a solo trip", async () => {
    setup({ enabled: false });
    await advance(5 * POLL_MS);
    expect(version).not.toHaveBeenCalled();
  });

  it("checks at once, then every 10 seconds, and does nothing while the version is the same", async () => {
    version.mockResolvedValue({ version: "a" });
    const { refresh, result } = setup();
    await flush();
    expect(version).toHaveBeenCalledTimes(1);
    await advance(POLL_MS);
    await advance(POLL_MS);
    expect(version).toHaveBeenCalledTimes(3);
    expect(refresh).not.toHaveBeenCalled();
    expect(result.current.remoteChanged).toBe(false);
  });

  it("refreshes quietly when the version changes and there is nothing unsaved", async () => {
    version.mockResolvedValueOnce({ version: "a" }).mockResolvedValue({ version: "b" });
    const { refresh, result } = setup();
    await flush();
    await advance(POLL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.remoteChanged).toBe(false);
    await advance(POLL_MS); // the same new version again: no second refresh
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("raises the banner instead of refreshing when this tab has unsaved changes, and Reload then refreshes", async () => {
    version.mockResolvedValueOnce({ version: "a" }).mockResolvedValue({ version: "b" });
    const { refresh, result, hasLocalChanges } = setup();
    hasLocalChanges.mockReturnValue(true);
    await flush();
    await advance(POLL_MS);
    expect(refresh).not.toHaveBeenCalled();
    expect(result.current.remoteChanged).toBe(true);
    await advance(POLL_MS);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => { await result.current.reload(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.remoteChanged).toBe(false);
    await advance(POLL_MS); // the version Reload showed is now the one seen
    expect(result.current.remoteChanged).toBe(false);
  });

  it("does not announce a version change seen while this tab's own save is in flight", async () => {
    version.mockResolvedValueOnce({ version: "a" }).mockResolvedValue({ version: "b" });
    const writeInFlight = vi.fn(() => true);
    const { refresh, result, hasLocalChanges } = setup({ writeInFlight });
    hasLocalChanges.mockReturnValue(true);
    await flush();
    await advance(POLL_MS);
    expect(result.current.remoteChanged).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    writeInFlight.mockReturnValue(false); // the save finished and nothing else is unsaved
    hasLocalChanges.mockReturnValue(false);
    await advance(POLL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.remoteChanged).toBe(false);
  });

  it("clears the banner by itself when the unsaved change is gone and a quiet refresh runs", async () => {
    version.mockResolvedValueOnce({ version: "a" }).mockResolvedValue({ version: "b" });
    const { refresh, result, hasLocalChanges } = setup();
    hasLocalChanges.mockReturnValue(true);
    await flush();
    await advance(POLL_MS);
    expect(result.current.remoteChanged).toBe(true);
    hasLocalChanges.mockReturnValue(false);
    await advance(POLL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.remoteChanged).toBe(false);
  });

  it("pauses while the tab is hidden and checks at once when it is shown again", async () => {
    version.mockResolvedValue({ version: "a" });
    setup();
    await flush();
    setVisibility("hidden");
    await advance(5 * POLL_MS);
    expect(version).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    await flush();
    expect(version).toHaveBeenCalledTimes(2);
  });

  it("backs off to 60 seconds after an error and returns to 10 after a good answer", async () => {
    version.mockRejectedValueOnce(fail(500)).mockResolvedValue({ version: "a" });
    const { result } = setup();
    await flush();
    expect(version).toHaveBeenCalledTimes(1);
    await advance(POLL_MS * 2);
    expect(version).toHaveBeenCalledTimes(1);
    await advance(BACKOFF_MS - POLL_MS * 2);
    expect(version).toHaveBeenCalledTimes(2);
    await advance(POLL_MS);
    expect(version).toHaveBeenCalledTimes(3);
    expect(result.current.stopped).toBeNull();
  });

  it.each([[403, true], [404, true], [401, false], [500, false]])("on %i the offline copy of the trip is removed: %s", async (status, removed) => {
    version.mockRejectedValue(fail(status));
    setup();
    await flush();
    if (removed) expect(removeTripCopy).toHaveBeenCalledWith("t1");
    else expect(removeTripCopy).not.toHaveBeenCalled();
  });

  it.each([[401, SYNC_STOPPED_SESSION], [403, SYNC_STOPPED_GONE], [404, SYNC_STOPPED_GONE]])("stops for good on %i with a message", async (status, message) => {
    version.mockRejectedValue(fail(status));
    const { result } = setup();
    await flush();
    expect(result.current.stopped).toBe(message);
    await advance(10 * BACKOFF_MS);
    expect(version).toHaveBeenCalledTimes(1);
  });

  it("stops polling when the trip stops being shared, and leaves no timer or listener after unmount", async () => {
    version.mockResolvedValue({ version: "a" });
    const removed = vi.spyOn(document, "removeEventListener");
    const { rerender, unmount, hasLocalChanges, refresh } = setup();
    await flush();
    rerender({ tripId: "t1", enabled: false, hasLocalChanges, refresh });
    await advance(5 * POLL_MS);
    expect(version).toHaveBeenCalledTimes(1);
    rerender({ tripId: "t1", enabled: true, hasLocalChanges, refresh });
    await flush();
    expect(version).toHaveBeenCalledTimes(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    await advance(5 * POLL_MS);
    expect(version).toHaveBeenCalledTimes(2);
    removed.mockRestore();
  });

  it("ignores an answer that arrives after unmount", async () => {
    let resolve!: (v: { version: string }) => void;
    version.mockReturnValue(new Promise((r) => { resolve = r; }));
    const { unmount, refresh } = setup();
    unmount();
    await act(async () => resolve({ version: "late" }));
    await advance(POLL_MS);
    expect(refresh).not.toHaveBeenCalled();
    expect(version).toHaveBeenCalledTimes(1);
  });
});
