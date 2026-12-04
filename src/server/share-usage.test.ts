import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));

import { GET } from "@/app/api/trips/[id]/share/route";
import { monthEnd, monthKey } from "./budget";
import { prisma } from "./db";
import { clearAllLimits } from "./rate-limit";
import { createShareToken } from "./share";
import { createTrip } from "./trips";
import { tokenKeyOf } from "./usage-pass";
import { createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";
import { idParams } from "../../tests/helpers/requests";
import { signInAs } from "../../tests/helpers/session";

/** The trip's owner can see that its share link has used its daily map loads or map images (T21 L9). */

let userId: string;
let tripId: string;
let token: string;
beforeEach(async () => {
  await resetDb();
  vi.stubEnv("RATE_LIMIT_DISABLED", "0");
  clearAllLimits();
  userId = (await createTestUser()).id;
  tripId = (await createTrip(userId, sampleTripInput)).id;
  token = (await createShareToken(userId, tripId))!;
  signInAs(userId);
});
afterEach(() => vi.unstubAllEnvs());

const status = (id = tripId) => GET(new Request(`http://localhost/api/trips/${id}/share`), idParams(id));
const used = (name: string, count: number, resetAt = Date.now() + 3_600_000) => prisma.rateLimitCounter.create({ data: { key: `${name}:${tokenKeyOf(token)}`, count, resetAt } });

describe("GET /api/trips/[id]/share", () => {
  it("says nothing is used up for a quiet link, or one whose window has ended", async () => {
    await used("usage-ping-token-day", 99);
    await used("usage-ping-token-static-day", 100, Date.now() - 1);
    const res = await status();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mapLoadsUsedUp: false, liveMapShown: true, mapImagesUsedUp: false });
  });

  it("says the map loads are used up, and that visitors still get the live map while the month is quiet", async () => {
    await used("usage-ping-token-day", 100);
    expect(await (await status()).json()).toEqual({ mapLoadsUsedUp: true, liveMapShown: true, mapImagesUsedUp: false });
  });

  it("says visitors get no live map once the month's total is high, and says when the map images are used up", async () => {
    await used("usage-ping-token-day", 100);
    await used("usage-ping-token-static-day", 30);
    await prisma.rateLimitCounter.create({ data: { key: `budget:mapbox-map-load:${monthKey(Date.now())}`, count: 3500, resetAt: monthEnd(Date.now()) } });
    expect(await (await status()).json()).toEqual({ mapLoadsUsedUp: true, liveMapShown: false, mapImagesUsedUp: true });
  });

  it("is only for the trip's owner, and reports nothing for a trip with no link", async () => {
    await used("usage-ping-token-day", 100);
    signInAs((await createTestUser()).id);
    expect((await status()).status).toBe(404);
    signInAs(null as never);
    expect((await status()).status).toBe(401);
    signInAs(userId);
    const bare = (await createTrip(userId, sampleTripInput)).id;
    expect(await (await status(bare)).json()).toEqual({ mapLoadsUsedUp: false, liveMapShown: true, mapImagesUsedUp: false });
  });
});
