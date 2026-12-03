import { describe, expect, it } from "vitest";
import { JSON_CAPS, readJsonCapped } from "./read-json-capped";

const stream = (chunks: Uint8Array[], onPull?: () => void) => {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      onPull?.();
      if (i < chunks.length) c.enqueue(chunks[i++]!);
      else c.close();
    },
  });
};

describe("readJsonCapped (F20-14)", () => {
  it("parses a body under the cap", async () => {
    expect(await readJsonCapped(new Response(JSON.stringify({ a: [1, 2] })), 1000)).toEqual({ a: [1, 2] });
  });

  it("refuses a declared content-length over the cap without reading the body", async () => {
    let pulled = 0;
    const res = new Response(stream([new Uint8Array(10)], () => pulled++), { headers: { "content-length": "5000" } });
    await expect(readJsonCapped(res, 1000)).rejects.toThrow(/too large/i);
    expect(pulled).toBeLessThanOrEqual(1); // at most the stream's own priming pull
  });

  it("cuts off a streamed body that grows past the cap with no content-length, and stops reading", async () => {
    const chunk = new Uint8Array(400).fill(32);
    let pulled = 0;
    const res = new Response(stream(Array.from({ length: 50 }, () => chunk), () => pulled++));
    await expect(readJsonCapped(res, 1000)).rejects.toThrow(/too large/i);
    expect(pulled).toBeLessThan(10);
  });

  it("throws on invalid JSON and on an empty body, like res.json() does", async () => {
    await expect(readJsonCapped(new Response("{nope"), 1000)).rejects.toThrow();
    await expect(readJsonCapped(new Response(""), 1000)).rejects.toThrow();
  });

  it("uses a sensible default cap and has bigger caps for the providers that need them", async () => {
    expect(JSON_CAPS.small).toBe(2 * 1024 * 1024);
    expect(JSON_CAPS.photo).toBe(1024 * 1024);
    expect(JSON_CAPS.overpass).toBe(20 * 1024 * 1024);
    expect(await readJsonCapped(new Response("[1]"))).toEqual([1]);
  });
});
