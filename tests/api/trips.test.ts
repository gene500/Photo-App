import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn() }));
import { GET as listGET, POST } from "@/app/api/trips/route";
import { DELETE, GET, PATCH } from "@/app/api/trips/[id]/route";
import { prisma } from "@/server/db";
import { createTestUser, resetDb, sampleTripInput } from "../helpers/db";
import { signInAs } from "../helpers/session";
import { idParams, jsonRequest } from "../helpers/requests";


async function createViaApi() {
  const res = await POST(jsonRequest("POST", "/api/trips", sampleTripInput));
  return (await res.json()).trip as { id: string };
}

describe("trip routes", () => {
  beforeEach(async () => {
    await resetDb();
    signInAs((await createTestUser()).id);
  });

  it("returns 401 when signed out", async () => {
    signInAs(null);
    const res = await listGET();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Not signed in" });
  });

  it("creates a trip (201) and lists it", async () => {
    const res = await POST(jsonRequest("POST", "/api/trips", sampleTripInput));
    expect(res.status).toBe(201);
    const list = await (await listGET()).json();
    expect(list.trips).toHaveLength(1);
    expect(list.trips[0]).toMatchObject({ name: "Sierra loop", stopCount: 0 });
  });

  it.each([
    ["2200-12-31", "2200-12-31T23:59:59-12:00", "2201-01-01T11:59:59.000Z"],
    ["1970-01-01", "1970-01-01T00:00:00+12:00", "1969-12-31T12:00:00.000Z"],
  ])("accepts back the start time it returned at the year limit (%s)", async (plannedDate, sent, returned) => {
    const created = await POST(jsonRequest("POST", "/api/trips", { ...sampleTripInput, plannedDate, departAt: sent }));
    expect(created.status).toBe(201);
    const trip = (await created.json()).trip as { id: string; departAt: string };
    expect(trip.departAt).toBe(returned);
    // Undo after the start time was cleared: the returned value is sent back as is.
    expect((await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { departAt: null }), idParams(trip.id))).status).toBe(200);
    const res = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { departAt: trip.departAt }), idParams(trip.id));
    expect(res.status).toBe(200);
    expect((await res.json()).trip.departAt).toBe(returned);
  });

  it("returns 400 for an invalid trip", async () => {
    const res = await POST(jsonRequest("POST", "/api/trips", { ...sampleTripInput, name: "" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Trip name is required");
  });

  it("returns 404 for another user's trip", async () => {
    const trip = await createViaApi();
    signInAs((await createTestUser()).id);
    const res = await GET(jsonRequest("GET", `/api/trips/${trip.id}`), idParams(trip.id));
    expect(res.status).toBe(404);
  });

  it("gets a trip with its stops", async () => {
    const trip = await createViaApi();
    const res = await GET(jsonRequest("GET", `/api/trips/${trip.id}`), idParams(trip.id));
    expect((await res.json()).trip).toMatchObject({ id: trip.id, stops: [] });
  });

  it("patches a trip", async () => {
    const trip = await createViaApi();
    const res = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { plannedDate: "2026-09-01" }), idParams(trip.id));
    expect(res.status).toBe(200);
    expect((await res.json()).trip.plannedDate).toBe("2026-09-01");
  });

  it("moves a saved departure with the date, but keeps an explicit one sent together", async () => {
    const trip = await createViaApi();
    const dep = "2026-07-01T13:00:00.000Z";
    await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { departAt: dep }), idParams(trip.id));
    const moved = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { plannedDate: "2026-09-01" }), idParams(trip.id));
    const days = (Date.parse("2026-09-01") - Date.parse(sampleTripInput.plannedDate)) / 86_400_000;
    expect((await moved.json()).trip.departAt).toBe(new Date(Date.parse(dep) + days * 86_400_000).toISOString());
    const both = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { plannedDate: "2026-09-02", departAt: "2026-09-02T13:00:00.000Z" }), idParams(trip.id));
    expect((await both.json()).trip.departAt).toBe("2026-09-02T13:00:00.000Z");
  });

  it("drops a start time that the date change would push outside the allowed years", async () => {
    // An old row whose start time no longer matches its day (the API now refuses to save one) must still be editable.
    const trip = await createViaApi();
    await prisma.trip.update({ where: { id: trip.id }, data: { plannedDate: new Date("1970-01-01T00:00:00Z"), departAt: new Date("2200-12-31T23:00:00.000Z") } });
    const res = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { plannedDate: "2200-12-31" }), idParams(trip.id));
    expect(res.status).toBe(200);
    expect((await res.json()).trip.departAt).toBeNull();
  });

  it("keeps the start time when a rename re-sends the same date", async () => {
    const trip = await createViaApi();
    const dep = "2026-07-01T13:00:00.000Z";
    await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { departAt: dep }), idParams(trip.id));
    const res = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { name: "Renamed", plannedDate: sampleTripInput.plannedDate }), idParams(trip.id));
    const body = (await res.json()).trip;
    expect(body.name).toBe("Renamed");
    expect(body.departAt).toBe(dep);
  });

  it("answers 400 with a clear message for a start time on another day, on create and update", async () => {
    const created = await POST(jsonRequest("POST", "/api/trips", { ...sampleTripInput, departAt: "2026-07-09T13:00:00.000Z" }));
    expect(created.status).toBe(400);
    expect((await created.json()).error).toMatch(/planned day \(2026-07-01\)/);
    const trip = await createViaApi();
    const res = await PATCH(jsonRequest("PATCH", `/api/trips/${trip.id}`, { departAt: "2026-07-09T13:00:00.000Z" }), idParams(trip.id));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/planned day/);
  });

  it("deletes a trip (204), after which it is gone", async () => {
    const trip = await createViaApi();
    const res = await DELETE(jsonRequest("DELETE", `/api/trips/${trip.id}`), idParams(trip.id));
    expect(res.status).toBe(204);
    const after = await GET(jsonRequest("GET", `/api/trips/${trip.id}`), idParams(trip.id));
    expect(after.status).toBe(404);
  });
});
