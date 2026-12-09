// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { installMemoryStorage } from "../../tests/helpers/memory-storage";
import { checkOfflineAccess, COPY_MAX_AGE_MS } from "./offline-gate";
import { listTripCopies, loadTripCopy, saveTripCopy } from "./offline-store";
import type { TripWithStops } from "./types";

const trip = (id: string): TripWithStops => ({ id, name: id, plannedDate: "2026-07-01", departAt: null, shareToken: null, stops: [] });

beforeEach(() => {
  installMemoryStorage().setItem("rtpp.offline.owner", "u1");
});

it("drops copies older than the maximum age when opened offline, keeps fresh ones", async () => {
  saveTripCopy(trip("old"), new Date(Date.now() - COPY_MAX_AGE_MS - 86_400_000));
  saveTripCopy(trip("new"), new Date());
  expect(await checkOfflineAccess(false)).toBe("show");
  expect(listTripCopies().map((c) => c.id)).toEqual(["new"]);
});

const fetchFor = (trips: unknown) => (async (url: string) => {
  if (url === "/api/auth/session") return Response.json({ user: { id: "u1" } });
  if (trips === "fail") throw new TypeError("network");
  return Response.json({ trips });
}) as unknown as typeof fetch;

it("online, prunes copies of trips the user can no longer open before showing (SEC2-C2)", async () => {
  saveTripCopy(trip("kept"), new Date());
  saveTripCopy(trip("removed"), new Date());
  expect(await checkOfflineAccess(true, fetchFor([{ id: "kept" }]))).toBe("show");
  expect(listTripCopies().map((c) => c.id)).toEqual(["kept"]);
});

it("online but the trip list cannot be fetched: keeps the copies as offline would", async () => {
  saveTripCopy(trip("kept"), new Date());
  expect(await checkOfflineAccess(true, fetchFor("fail"))).toBe("show");
  expect(listTripCopies().map((c) => c.id)).toEqual(["kept"]);
});

it("R3-G2: a session check that answers 'no session' wipes the stored copies", async () => {
  saveTripCopy(trip("a"), new Date());
  const f = (async () => Response.json({})) as unknown as typeof fetch;
  expect(await checkOfflineAccess(true, f)).toBe("login");
  expect(listTripCopies()).toEqual([]);
});

it("R3-G2: the 60-day expiry applies on every read, not only when /offline opens", () => {
  saveTripCopy(trip("old"), new Date(Date.now() - COPY_MAX_AGE_MS - 86_400_000));
  saveTripCopy(trip("new"), new Date());
  expect(loadTripCopy("old")).toBeNull();
  expect(loadTripCopy("new")).not.toBeNull();
  expect(listTripCopies().map((c) => c.id)).toEqual(["new"]);
});

it("R5C-5: a 401 (a proxy or preview protection, not the app) keeps the copies like any failure", async () => {
  saveTripCopy(trip("a"), new Date());
  const f = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  expect(await checkOfflineAccess(true, f)).toBe("show");
  expect(listTripCopies().map((c) => c.id)).toEqual(["a"]);
});

it("R5C-5: a 5xx and a network error keep the copies", async () => {
  saveTripCopy(trip("a"), new Date());
  for (const f of [(async () => new Response("x", { status: 503 })), (async () => { throw new TypeError("net"); })]) {
    expect(await checkOfflineAccess(true, f as unknown as typeof fetch)).toBe("show");
  }
  expect(listTripCopies().map((c) => c.id)).toEqual(["a"]);
});
