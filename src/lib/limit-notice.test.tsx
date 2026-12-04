// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hikeApi = vi.fn();
vi.mock("./api-client", () => ({ api: { hike: (...a: unknown[]) => hikeApi(...a) } }));
import { resetHikeCache, subscribeHike } from "./hike-cache";
import { dismissLimitNotice, reportLimit, resetLimitNotice, useLimitNotice } from "./limit-notice";

const refusal = (message: string) => Object.assign(new Error(message), { status: 429, reason: "provider-limit" });

beforeEach(() => {
  resetHikeCache();
  resetLimitNotice();
  hikeApi.mockReset();
});

describe("the notice for a reached limit", () => {
  it("shows what the server said when a hike lookup is refused by a limit", async () => {
    hikeApi.mockRejectedValue(refusal("Trail lookups are paused."));
    const { result } = renderHook(() => useLimitNotice());
    expect(result.current).toBeNull();
    await act(async () => void (await subscribeHike(37, -119).promise));
    await waitFor(() => expect(result.current).toBe("Trail lookups are paused."));
  });

  it("says nothing for any other failure", () => {
    const { result } = renderHook(() => useLimitNotice());
    act(() => {
      reportLimit(Object.assign(new Error("Too many requests."), { status: 429 }));
      reportLimit(null);
    });
    expect(result.current).toBeNull();
  });

  it("stays dismissed", () => {
    const { result } = renderHook(() => useLimitNotice());
    act(() => reportLimit(refusal("a")));
    act(() => dismissLimitNotice());
    act(() => reportLimit(refusal("b")));
    expect(result.current).toBeNull();
  });
});
