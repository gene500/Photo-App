import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/suggestions/service", () => ({ findSuggestions: vi.fn(), findSuggestionsAround: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { findSuggestions, findSuggestionsAround } from "@/server/suggestions/service";
import { OverpassError } from "@/server/suggestions/overpass";
import { POST } from "@/app/api/suggestions/route";
import { jsonRequest } from "../helpers/requests";

const body = { coordinates: [[-119.79, 36.74], [-119.12, 37.96]] };

describe("POST /api/suggestions", () => {
  beforeEach(() => vi.mocked(getCurrentUserId).mockResolvedValue("u1"));

  it("returns suggestions", async () => {
    vi.mocked(findSuggestions).mockResolvedValue([{ osmId: "node/1", name: "Spot", lat: 37, lng: -119, kind: "peak" }]);
    const res = await POST(jsonRequest("POST", "/api/suggestions", body));
    expect((await res.json()).suggestions).toHaveLength(1);
  });

  it("searches around a single point, and rejects sending both or neither", async () => {
    vi.mocked(findSuggestionsAround).mockResolvedValue([{ osmId: "node/2", name: "Near", lat: 37, lng: -119, kind: "peak" }]);
    const ok = await POST(jsonRequest("POST", "/api/suggestions", { around: [-119.79, 36.74] }));
    expect((await ok.json()).suggestions).toHaveLength(1);
    expect(findSuggestionsAround).toHaveBeenCalledWith([-119.79, 36.74], { enrich: undefined, defer: expect.any(Function), onResult: expect.any(Function), signal: expect.any(AbortSignal) });
    expect((await POST(jsonRequest("POST", "/api/suggestions", { ...body, around: [-119, 36] }))).status).toBe(400);
    expect((await POST(jsonRequest("POST", "/api/suggestions", {}))).status).toBe(400);
    expect((await POST(jsonRequest("POST", "/api/suggestions", { around: [500, 36] }))).status).toBe(400);
  });

  it("passes a validated radiusKm for a single point, and rejects bad or route-only radii", async () => {
    vi.mocked(findSuggestionsAround).mockResolvedValue([]);
    const ok = await POST(jsonRequest("POST", "/api/suggestions", { around: [-119.79, 36.74], radiusKm: 10 }));
    expect(ok.status).toBe(200);
    expect(findSuggestionsAround).toHaveBeenLastCalledWith([-119.79, 36.74], { defer: expect.any(Function), onResult: expect.any(Function), signal: expect.any(AbortSignal) }, 10);
    for (const radiusKm of [0, 0.5, 10.5, 31, "10", null]) {
      expect((await POST(jsonRequest("POST", "/api/suggestions", { around: [-119.79, 36.74], radiusKm }))).status).toBe(400);
    }
    expect((await POST(jsonRequest("POST", "/api/suggestions", { ...body, radiusKm: 10 }))).status).toBe(400);
  });

  it("returns 502 with a retry message when Overpass fails", async () => {
    vi.mocked(findSuggestions).mockRejectedValue(new OverpassError("timeout"));
    const res = await POST(jsonRequest("POST", "/api/suggestions", body));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Couldn't load suggestions. Please retry." });
  });

  it.each([
    ["a route", body, findSuggestions],
    ["a point", { around: body.coordinates[0] }, findSuggestionsAround],
  ])("cancels the search along %s when its deadline passes (F21-22)", async (_name, input, search) => {
    let signal: AbortSignal | undefined;
    vi.mocked(search).mockImplementation(((_where: unknown, deps: { signal?: AbortSignal }) => {
      signal = deps.signal;
      return new Promise(() => {});
    }) as never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = POST(jsonRequest("POST", "/api/suggestions", input));
      await vi.waitFor(() => expect(signal).toBeDefined());
      expect(signal!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(25_000);
      expect((await pending).status).toBe(502);
      expect(signal!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires sign-in and a valid body", async () => {
    expect((await POST(jsonRequest("POST", "/api/suggestions", { coordinates: [] }))).status).toBe(400);
    vi.mocked(getCurrentUserId).mockResolvedValue(null);
    expect((await POST(jsonRequest("POST", "/api/suggestions", body))).status).toBe(401);
  });
});
