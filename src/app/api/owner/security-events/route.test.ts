import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
import { getCurrentUserId } from "@/server/session";
import { prisma } from "@/server/db";
import { clearOwnerCache } from "@/server/budget";
import { clearAllLimits, POLICIES } from "@/server/rate-limit";
import { SECURITY_EVENT_KINDS } from "@/server/security-events";
import { createTestUser, resetDb } from "../../../../../tests/helpers/db";
import * as route from "./route";
import * as missing from "../../[...unknown]/route";

const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);
const get = (headers: Record<string, string> = {}) => route.GET(new Request("http://localhost/api/owner/security-events", { headers }));
const HOUR = 3_600_000;

describe("GET /api/owner/security-events: access matrix", () => {
  beforeEach(async () => {
    await resetDb();
    clearOwnerCache();
    clearAllLimits();
    vi.clearAllMocks();
    vi.stubEnv("OWNER_USER_ID", "");
    vi.stubEnv("OWNER_EMAIL", "");
    vi.stubEnv("RATE_LIMIT_DISABLED", "");
  });

  const world = async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    vi.stubEnv("OWNER_USER_ID", owner.id);
    return { owner, other };
  };

  it("signed out gets 401", async () => {
    await world();
    as(null);
    const res = await get();
    expect(res.status).toBe(401);
  });

  it("another account gets the same 404 as a route that does not exist, even past the limit", async () => {
    const w = await world();
    as(w.other.id);
    const gone = await missing.GET(new Request("http://localhost/api/nope"));
    for (let i = 0; i < POLICIES["owner-security-events"].limit + 5; i++) {
      const res = await get();
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(await gone.clone().text());
      expect(res.headers.get("cache-control")).toBe(gone.headers.get("cache-control"));
    }
  });

  it("nobody is the owner when no owner is configured", async () => {
    const u = await createTestUser();
    vi.stubEnv("OWNER_USER_ID", "");
    as(u.id);
    expect((await get()).status).toBe(404);
  });

  it("the owner gets the newest 100 events and counts per kind for 24 hours and 7 days, uncached", async () => {
    const w = await world();
    as(w.owner.id);
    const now = Date.now();
    await prisma.securityEvent.createMany({
      data: [
        { kind: "login_locked", detail: "email_locked", createdAt: new Date(now - HOUR) },
        { kind: "login_locked", createdAt: new Date(now - 3 * 24 * HOUR) },
        { kind: "budget_80", detail: "mapbox-directions", createdAt: new Date(now - 10 * 24 * HOUR) },
        ...Array.from({ length: 110 }, (_, i) => ({ kind: "cron_failed", createdAt: new Date(now - 20 * 24 * HOUR - i * 1000) })),
      ],
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body.events).toHaveLength(100);
    expect(body.events[0]).toMatchObject({ kind: "login_locked", detail: "email_locked" });
    expect(Object.keys(body.events[0]).sort()).toEqual(["at", "detail", "id", "kind"]);
    expect(body.counts.last24h.login_locked).toBe(1);
    expect(body.counts.last7d.login_locked).toBe(2);
    expect(body.counts.last7d.budget_80).toBe(0);
    expect(Object.keys(body.counts.last24h).sort()).toEqual([...SECURITY_EVENT_KINDS].sort());
  });

  it("is empty for a quiet app", async () => {
    const w = await world();
    as(w.owner.id);
    const body = await (await get()).json();
    expect(body.events).toEqual([]);
    expect(Object.values(body.counts.last7d).every((n) => n === 0)).toBe(true);
  });

  it("is rate limited per account (owner-security-events) with Retry-After", async () => {
    const w = await world();
    as(w.owner.id);
    const { limit } = POLICIES["owner-security-events"];
    for (let i = 0; i < limit; i++) expect((await get()).status).toBe(200);
    const res = await get();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses a request the browser marks as cross-site", async () => {
    const w = await world();
    as(w.owner.id);
    expect((await get({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await get({ "sec-fetch-site": "same-origin" })).status).toBe(200);
  });
});
