import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { POST as suggestions } from "./suggestions/route";
import { POST as weatherBatch } from "./weather/batch/route";
import { POST as accept } from "./invites/accept/route";
import { GET as hike } from "./hike/route";
import { prisma } from "@/server/db";

const post = (path: string, body: unknown) =>
  new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify(body) });

// O10-1: a malformed request is answered 400 without spending the route's limit.
describe("malformed requests do not spend the route limits (O10-1)", () => {
  beforeEach(async () => {
    await prisma.rateLimitCounter.deleteMany();
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    vi.mocked(getCurrentUserId).mockResolvedValue("u-o10-1");
    clearAllLimits();
  });
  afterEach(() => vi.unstubAllEnvs());

  const manyBad = async (n: number, run: () => Promise<Response>) => {
    for (let i = 0; i < n; i++) expect((await run()).status).toBe(400);
  };

  it("suggestions", async () => {
    await manyBad(POLICIES.suggestions.limit + 3, () => suggestions(post("/api/suggestions", {})));
    expect(await prisma.rateLimitCounter.count({ where: { key: { startsWith: "suggestions-shared:" } } })).toBe(0);
  });
  it("weather/batch", async () => {
    await manyBad(POLICIES["weather-batch"].limit + 3, () => weatherBatch(post("/api/weather/batch", {})));
  });
  it("invites/accept", async () => {
    await manyBad(POLICIES["invite-accept"].limit + 3, () => accept(post("/api/invites/accept", {})));
  });
  it("hike", async () => {
    await manyBad(POLICIES.hike.limit + 3, () => hike(new Request("http://localhost/api/hike?lat=x&lng=y", { headers: { Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" } })));
  });

  it("refuses oversized bodies with 413 on the byte-capped routes (SEC3 A-2)", async () => {
    const junk = { pad: "x".repeat(300 * 1024) };
    expect((await suggestions(post("/api/suggestions", junk))).status).toBe(413);
    expect((await weatherBatch(post("/api/weather/batch", { pad: "x".repeat(8 * 1024) }))).status).toBe(413);
  });
});
