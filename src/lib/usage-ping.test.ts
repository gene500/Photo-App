// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendUsagePing } from "./usage-ping";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("sendUsagePing", () => {
  it("posts the kind and is true on 204", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    expect(await sendUsagePing("static-map")).toBe(true);
    expect(f.mock.calls[0]![0]).toBe("/api/usage/ping");
    expect(JSON.parse(f.mock.calls[0]![1].body)).toEqual({ kind: "static-map" });
  });

  it("sends the signed pass the page carries, and none when the page has none", async () => {
    const f = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    document.body.innerHTML = '<div hidden data-usage-pass="1.abc.sig"></div>';
    try {
      await sendUsagePing("map-load");
      expect(JSON.parse(f.mock.calls[0]![1].body)).toEqual({ kind: "map-load", pass: "1.abc.sig" });
    } finally {
      document.body.innerHTML = "";
    }
    await sendUsagePing("map-load");
    expect(JSON.parse(f.mock.calls[1]![1].body)).toEqual({ kind: "map-load" });
  });

  it("is false on a 429", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 429 })));
    expect(await sendUsagePing("static-map")).toBe(false);
  });

  it("is true when the ping cannot be sent (never blocks on its own failure)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await sendUsagePing("map-load")).toBe(true);
  });

  it("gives up waiting for a ping that never answers, without cancelling it (F21-66)", async () => {
    vi.useFakeTimers();
    const f = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", f);
    let answer: boolean | undefined;
    void sendUsagePing("static-map").then((v) => { answer = v; });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe(true);
    expect(f.mock.calls[0]![1].signal).toBeUndefined(); // a late answer is still counted by the server
  });

  it("leaves no timer behind once the ping answers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await sendUsagePing("map-load");
    expect(vi.getTimerCount()).toBe(0);
  });
});
