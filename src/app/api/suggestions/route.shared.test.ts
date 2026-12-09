import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
vi.mock("@/server/suggestions/service", () => ({ findSuggestions: vi.fn(), findSuggestionsAround: vi.fn() }));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
import { prisma } from "@/server/db";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { getCurrentUserId } from "@/server/session";
import { findSuggestions } from "@/server/suggestions/service";
import { createTestUser, resetDb } from "../../../../tests/helpers/db";
import { POST } from "./route";

const post = () =>
  POST(new Request("http://localhost/api/suggestions", { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ coordinates: [[-120, 37], [-119, 38]] }) }));

describe("POST /api/suggestions shared limit (R3-I2)", () => {
  beforeEach(async () => {
    process.env.RATE_LIMIT_DISABLED = "";
    clearAllLimits();
    await resetDb();
    vi.mocked(getCurrentUserId).mockResolvedValue((await createTestUser()).id);
    vi.mocked(findSuggestions).mockResolvedValue([]);
  });
  afterEach(() => {
    process.env.RATE_LIMIT_DISABLED = "1";
    vi.clearAllMocks();
  });

  it("answers 429 from the database counter even when this instance's memory is empty, without searching", async () => {
    const userId = (await vi.mocked(getCurrentUserId)()) as string;
    const key = `suggestions-shared:${userId}`;
    await prisma.rateLimitCounter.create({ data: { key, count: POLICIES["suggestions-shared"].limit, resetAt: Date.now() + 60_000 } });
    const res = await post();
    expect(res.status).toBe(429);
    expect(findSuggestions).not.toHaveBeenCalled();
  });
  it("lets a request within the limit through", async () => {
    expect((await post()).status).toBe(200);
  });
});
