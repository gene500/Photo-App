// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stop } from "@/lib/types";

vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { resolveAccess: vi.fn() } }));
import { api, ApiError } from "@/lib/api-client";
import { useAccessResolver } from "./use-access-resolver";

const resolveAccess = vi.mocked(api.resolveAccess);

function stop(id: string, resolved: string | null = null): Stop {
  return { id, tripId: "t", order: 0, name: id, lat: 1, lng: 2, accessResolvedAt: resolved, access: null } as unknown as Stop;
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

type Deferred = { id: string; resolve: (s: Stop) => void; reject: (e: unknown) => void };
let pending: Deferred[] = [];
let inFlight = 0;
let maxSeen = 0;
let calls: string[] = [];

beforeEach(() => {
  pending = []; inFlight = 0; maxSeen = 0; calls = [];
  resolveAccess.mockReset();
  resolveAccess.mockImplementation((id: string) => {
    calls.push(id);
    inFlight++;
    maxSeen = Math.max(maxSeen, inFlight);
    return new Promise((resolve, reject) => {
      pending.push({
        id,
        resolve: (s) => { inFlight--; resolve({ stop: s }); },
        reject: (e) => { inFlight--; reject(e); },
      });
    });
  });
});

describe("useAccessResolver", () => {
  it("resolves 25 stops once each, never more than 3 at a time", async () => {
    const stops = Array.from({ length: 25 }, (_, i) => stop(`s${i}`));
    const onStop = vi.fn();
    renderHook(() => useAccessResolver(stops, onStop));
    await flush();
    let guard = 0;
    while (pending.length && guard++ < 100) {
      const d = pending.shift()!;
      expect(inFlight).toBeLessThanOrEqual(3);
      await act(async () => { d.resolve(stop(d.id, "now")); });
      await flush();
    }
    expect(maxSeen).toBe(3);
    expect([...calls].sort()).toEqual(stops.map((s) => s.id).sort());
    expect(onStop).toHaveBeenCalledTimes(25);
  });

  it("does not look up a held stop (move in flight) and does not mark it tried, so it is looked up once released", async () => {
    let held = true;
    const list = [stop("a")];
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, vi.fn(), { isHeld: () => held }), { initialProps: { s: list } });
    await flush();
    expect(calls).toEqual([]);
    held = false;
    rerender({ s: [{ ...list[0] }] });
    await flush();
    expect(calls).toEqual(["a"]);
  });

  it("skips stops that are already resolved", async () => {
    renderHook(() => useAccessResolver([stop("a", "2026-01-01T00:00:00Z"), stop("b")], vi.fn()));
    await flush();
    expect(calls).toEqual(["b"]);
  });

  it("picks up a newly added stop", async () => {
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, vi.fn()), { initialProps: { s: [stop("a", "x")] } });
    await flush();
    expect(calls).toEqual([]);
    rerender({ s: [stop("a", "x"), stop("new")] });
    await flush();
    expect(calls).toEqual(["new"]);
  });

  it("looks a moved stop up again at its new position", async () => {
    const moved = { ...stop("a"), lat: 5 };
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, vi.fn()), { initialProps: { s: [stop("a")] } });
    await flush();
    rerender({ s: [moved] });
    await flush();
    expect(calls).toEqual(["a", "a"]);
  });

  it("ignores the result for a stop removed while pending", async () => {
    const onStop = vi.fn();
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, onStop), { initialProps: { s: [stop("a"), stop("b")] } });
    await flush();
    rerender({ s: [stop("b")] });
    await act(async () => { pending.find((d) => d.id === "a")!.resolve(stop("a", "now")); });
    await act(async () => { pending.find((d) => d.id === "b")!.resolve(stop("b", "now")); });
    expect(onStop.mock.calls.map((c) => (c[0] as Stop).id)).toEqual(["b"]);
  });

  it("does not retry a failed resolve in the same mount and does not throw", async () => {
    const onStop = vi.fn();
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, onStop), { initialProps: { s: [stop("a")] } });
    await flush();
    await act(async () => { pending[0]!.reject(new Error("down")); });
    await flush();
    rerender({ s: [stop("a")] });
    await flush();
    expect(calls).toEqual(["a"]);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("looks a stop up again when it returns to an earlier position (A -> B -> A)", async () => {
    const onStop = vi.fn();
    const at = (lat: number) => ({ ...stop("a"), lat });
    const { rerender } = renderHook(({ s }) => useAccessResolver(s, onStop), { initialProps: { s: [at(1)] } });
    await flush();
    await act(async () => { pending.shift()!.resolve(stop("a", "now")); });
    rerender({ s: [at(5)] });
    await flush();
    await act(async () => { pending.shift()!.resolve(stop("a", "now")); });
    rerender({ s: [at(1)] });
    await flush();
    expect(calls).toEqual(["a", "a", "a"]);
  });

  it("sends nothing while offline and pumps when the browser comes back online", async () => {
    const spy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      renderHook(() => useAccessResolver([stop("a")], vi.fn()));
      await flush();
      expect(resolveAccess).not.toHaveBeenCalled();
      spy.mockReturnValue(true);
      await act(async () => { window.dispatchEvent(new Event("online")); });
      await flush();
      expect(calls).toEqual(["a"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not throw when the call throws synchronously", async () => {
    resolveAccess.mockImplementation(() => { throw new Error("sync"); });
    renderHook(() => useAccessResolver([stop("a")], vi.fn()));
    await flush();
    expect(resolveAccess).toHaveBeenCalledTimes(1);
  });

  it("retries a stop whose resolve failed when the browser comes back online (and not in a loop while online)", async () => {
    renderHook(() => useAccessResolver([stop("a")], vi.fn()));
    await flush();
    await act(async () => { pending.shift()!.reject(new Error("network dropped")); });
    await flush();
    expect(calls).toEqual(["a"]);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(calls).toEqual(["a", "a"]);
    // Failing again while online: nothing more is sent until the next online event.
    await act(async () => { pending.shift()!.reject(new Error("still down")); });
    await flush();
    expect(calls).toEqual(["a", "a"]);
  });

  it("does not re-send a resolved stop or one still in flight on an online event", async () => {
    renderHook(() => useAccessResolver([stop("a"), stop("b", "done")], vi.fn()));
    await flush();
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(calls).toEqual(["a"]);
  });

  describe("whenIdle", () => {
    it("is already idle with nothing to resolve", async () => {
      const { result } = renderHook(() => useAccessResolver([stop("a", "x")], vi.fn()));
      await flush();
      await expect(result.current.whenIdle(1000)).resolves.toBe(false);
    });

    it("waits for every pending resolve, queued ones included, then settles", async () => {
      const { result } = renderHook(() => useAccessResolver(["a", "b", "c", "d"].map((i) => stop(i)), vi.fn()));
      await flush();
      let done = false;
      void result.current.whenIdle(60_000).then(() => { done = true; });
      await flush();
      expect(done).toBe(false);
      let guard = 0;
      while (pending.length && guard++ < 10) {
        expect(done).toBe(false);
        await act(async () => { pending.shift()!.resolve(stop("x", "now")); });
        await flush();
      }
      expect(done).toBe(true);
    });

    it("gives up after the cap when resolves never finish", async () => {
      vi.useFakeTimers();
      try {
        const { result } = renderHook(() => useAccessResolver([stop("a")], vi.fn()));
        await flush();
        let done = false;
        void result.current.whenIdle(8000).then(() => { done = true; });
        await act(async () => { await vi.advanceTimersByTimeAsync(7999); });
        expect(done).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(2); });
        expect(done).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("useAccessResolver when the server refuses (F21-75)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const many = (...ids: string[]) => ids.map((i) => stop(i));
  const refusal = (status: number, retryAfter?: number) => new ApiError(status, "Slow down", undefined, retryAfter);
  const take = (id: string) => pending.splice(pending.findIndex((d) => d.id === id), 1)[0]!;
  const reject = async (id: string, e: unknown) => { await act(async () => { take(id).reject(e); }); await flush(); };
  const resolve = async (id: string) => { await act(async () => { take(id).resolve(stop(id, "now")); }); await flush(); };
  const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await flush(); };
  const mount = async (list: Stop[], onStop = vi.fn()) => {
    const hook = renderHook(({ s }) => useAccessResolver(s, onStop), { initialProps: { s: list } });
    await flush();
    return hook;
  };

  it.each([429, 503])("sends nothing for the Retry-After time after a %s, then resumes by itself with the refused stop last", async (status) => {
    await mount(many("a", "b", "c", "d", "e"));
    expect(calls).toEqual(["a", "b", "c"]);
    await reject("a", refusal(status, 5));
    await resolve("b");
    await resolve("c");
    await wait(4999);
    expect(calls).toEqual(["a", "b", "c"]);
    await wait(1);
    expect(calls).toEqual(["a", "b", "c", "d", "e", "a"]);
  });

  it("waits 30 s when the refusal names no time", async () => {
    await mount(many("a"));
    await reject("a", refusal(429));
    await wait(29_999);
    expect(calls).toEqual(["a"]);
    await wait(1);
    expect(calls).toEqual(["a", "a"]);
  });

  it("waits no more than a minute for a longer Retry-After, and leaves that stop for the next visit", async () => {
    await mount(many("a", "b", "c", "d"));
    await reject("a", refusal(429, 20 * 86_400));
    await resolve("b");
    await resolve("c");
    await wait(59_999);
    expect(calls).toEqual(["a", "b", "c"]);
    await wait(1);
    expect(calls).toEqual(["a", "b", "c", "d"]);
  });

  it("holds for the longest wait asked for by the calls already in flight", async () => {
    await mount(many("a", "b", "c", "d"));
    await reject("a", refusal(429, 10));
    await reject("b", refusal(429, 40));
    await reject("c", refusal(503, 5));
    await wait(39_999);
    expect(calls).toEqual(["a", "b", "c"]);
    await wait(1);
    expect(calls).toEqual(["a", "b", "c", "d", "a", "b"]);
  });

  it("gives up on a stop that keeps being refused: three more tries, then none this visit", async () => {
    await mount(many("a"));
    for (let i = 0; i < 6; i++) {
      if (pending.length) await reject("a", refusal(429, 1));
      await wait(1000);
    }
    expect(calls).toEqual(["a", "a", "a", "a"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a stop added during the pause waiting until it ends", async () => {
    const { rerender } = await mount(many("a"));
    await reject("a", refusal(429, 5));
    rerender({ s: many("a", "new") });
    await flush();
    expect(calls).toEqual(["a"]);
    await wait(5000);
    expect(calls).toEqual(["a", "a", "new"]);
  });

  it("looks a stop that moved during its refused call up once at the new position", async () => {
    const { rerender } = await mount(many("a"));
    rerender({ s: [{ ...stop("a"), lat: 5 }] });
    await flush();
    expect(calls).toEqual(["a", "a"]);
    await act(async () => { pending.shift()!.reject(refusal(429, 5)); });
    await flush();
    await resolve("a");
    await wait(60_000);
    expect(calls).toEqual(["a", "a"]);
  });

  it("does not pause for any other failure", async () => {
    await mount(many("a", "b", "c", "d"));
    await reject("a", new ApiError(500, "boom"));
    expect(calls).toEqual(["a", "b", "c", "d"]);
  });

  it("does not count a paused queue as busy, so nothing waits on it", async () => {
    const { result } = await mount(many("a", "b", "c", "d"));
    let done = false;
    void result.current.whenIdle(600_000).then(() => { done = true; });
    await reject("a", refusal(429, 30));
    await resolve("b");
    expect(done).toBe(false);
    await resolve("c");
    expect(done).toBe(true);
    expect(result.current.isBusy()).toBe(false);
    await wait(30_000);
    expect(result.current.isBusy()).toBe(true);
  });

  it("leaves no timer running after unmount, whether the refusal comes before or after it", async () => {
    const first = await mount(many("a", "b"));
    await reject("a", refusal(429, 30));
    expect(vi.getTimerCount()).toBe(1);
    first.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await reject("b", refusal(429, 30));
    expect(vi.getTimerCount()).toBe(0);
    await wait(60_000);
    expect(calls).toEqual(["a", "b"]);
  });
});
