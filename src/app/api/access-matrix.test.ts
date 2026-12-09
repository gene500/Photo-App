import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn(async () => undefined) }));
vi.mock("@/server/hike/service", async (orig) => ({ ...(await orig<typeof import("@/server/hike/service")>()), lookupHikeStatus: vi.fn(async () => ({ hike: null, failed: false })) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false, set: () => undefined, delete: () => undefined }) }));
// NextAuth itself needs a live request scope (not ours to test); the route's own guards in front of it (login-guard) are what run here.
vi.mock("next-auth", async (orig) => ({ ...(await orig<typeof import("next-auth")>()), default: () => async () => Response.json({ stub: "next-auth" }), getServerSession: vi.fn(async () => null) }));
vi.mock("@/server/hike/road-end-lookup", () => ({ lookupRoadEnd: vi.fn(async () => ({ failed: false, result: { kind: "none" } })), capTrail: vi.fn() }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { NextRequest } from "next/server";
import { getCurrentUserId } from "@/server/session";
import { prisma } from "@/server/db";
import { createTrip } from "@/server/trips";
import { addStop } from "@/server/stops";
import { acceptInvite, createInvite } from "@/server/invites";
import { createShareToken } from "@/server/share";
import { newPhotoUrl, savePhoto } from "@/server/photos";
import { issueSharePass, issueUserPass } from "@/server/usage-pass";
import { createGoogleTestUser, createTestUser, resetDb, sampleTripInput } from "../../../tests/helpers/db";

/**
 * The complete who-can-see-what matrix for every route handler under src/app/api. The routes are found from the file system
 * (import.meta.glob over route.ts files and the HTTP methods each exports), so a new route or method with no entry in `matrix`
 * fails the "every route is in the matrix" test. Callers: the trip owner, an editor, a signed-in stranger, nobody signed in,
 * an account that Google verified and that has an email invitation, and a share-link viewer (signed out, holding the link).
 */
const modules = import.meta.glob("./**/route.ts", { eager: true }) as Record<string, Record<string, unknown>>;
const HTTP = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const discovered = Object.entries(modules)
  .flatMap(([file, mod]) => {
    const route = file.replace(/^\.\//, "").replace(/\/route\.ts$/, "");
    return Object.keys(mod).filter((k) => HTTP.includes(k)).map((m) => `${route} ${m}`);
  })
  .sort();

type Caller = "owner" | "editor" | "stranger" | "invitee" | "signedOut" | "shareViewer";
const CALLERS: Caller[] = ["owner", "editor", "stranger", "invitee", "signedOut", "shareViewer"];
/** Callers that are not members of the trip: nothing about the trip, its people or its links may reach them. */
const OUTSIDERS: Caller[] = ["stranger", "invitee", "signedOut", "shareViewer"];

const pin = { name: "p", lat: 37, lng: -119.5, source: "manual" as const };

async function world() {
  const owner = await createTestUser();
  const editor = await createTestUser();
  const stranger = await createTestUser();
  const invitee = await createGoogleTestUser(`invitee-${randomUUID()}@example.com`);
  const t = await createTrip(owner.id, sampleTripInput);
  const s1 = (await addStop(owner.id, t.id, pin))!;
  const s2 = (await addStop(owner.id, t.id, pin))!;
  const link = (await createInvite(owner.id, t.id, {}))!;
  await acceptInvite(editor.id, { token: (await createInvite(owner.id, t.id, {}))!.token });
  const emailInvite = (await createInvite(owner.id, t.id, { email: invitee.email }))!;
  const shareToken = (await createShareToken(owner.id, t.id))!;
  const photoUrl = newPhotoUrl("image/jpeg");
  await savePhoto(new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 1, 2, 3]), "image/jpeg", photoUrl);
  await prisma.stop.update({ where: { id: s1.id }, data: { photoUrl } });
  return { owner, editor, stranger, invitee, t, s1, s2, link, emailInvite, shareToken, photoName: photoUrl.slice("/api/uploads/".length) };
}
type W = Awaited<ReturnType<typeof world>>;

type Ids = { trip: string; stop: string; invite: string; member: string; photo: string };
const realIds = (w: W): Ids => ({ trip: w.t.id, stop: w.s1.id, invite: w.link.invite.id, member: w.editor.id, photo: w.photoName });
const missingIds = (): Ids => ({ trip: "missing", stop: "missing", invite: "missing", member: "missing", photo: `${randomUUID()}.jpg` });

/** What a share-link viewer adds to a request: the link token everywhere a client could put it (it grants no API rights). */
type Extra = { query: string; headers: Record<string, string> };
type Ctx = { w: W; ids: Ids; x: Extra; caller: Caller };

function send(ctx: Ctx, key: string, o: { params?: Record<string, string | string[]>; body?: unknown; raw?: string; query?: string; headers?: Record<string, string>; url?: string } = {}) {
  const [route, method] = [key.slice(0, key.lastIndexOf(" ")), key.slice(key.lastIndexOf(" ") + 1)];
  const handler = modules[`./${route}/route.ts`]![method] as (r: NextRequest, c: unknown) => Promise<Response>;
  const q = [o.query, ctx.x.query].filter(Boolean).join("&");
  const hasBody = o.body !== undefined || o.raw !== undefined;
  const req = new NextRequest(`${o.url ?? "http://localhost/api/x"}${q ? `?${q}` : ""}`, {
    method,
    headers: { Origin: "http://localhost", ...(hasBody && o.raw === undefined ? { "content-type": "application/json" } : {}), ...ctx.x.headers, ...o.headers },
    body: hasBody && method !== "GET" && method !== "HEAD" ? (o.raw ?? JSON.stringify(o.body)) : undefined,
  });
  return handler(req, { params: Promise.resolve(o.params ?? {}) });
}

type Spec = {
  /** Expected status per caller. */
  status: Record<Caller, number>;
  run: (c: Ctx) => Promise<Response>;
  /** Callers whose answer must be byte-identical to the same request for ids that do not exist (the "no existence oracle" rule). Default: none. */
  hidden?: Caller[];
  /** Extra setup after the world is made (and before the caller acts). */
  prep?: (w: W) => Promise<void>;
  /** Extra checks on the final response of one caller. */
  check?: (caller: Caller, res: Response, text: string, w: W) => void | Promise<void>;
  /** The route's own words for the owner of the app, the cron secret and similar: run with this environment. */
  env?: (w: W) => Record<string, string | undefined>;
};

const all = (n: number): Record<Caller, number> => ({ owner: n, editor: n, stranger: n, invitee: n, signedOut: n, shareViewer: n });
const signedInOnly = (n: number, out = 401): Record<Caller, number> => ({ ...all(n), signedOut: out, shareViewer: out });
/** Trip- and stop-scoped: owner and editor allowed, outsiders 404, signed out 401. `ownerOnly` makes the editor's answer a 403. */
const member = (ok: number, o: { ownerOnly?: boolean; owner?: number; editor?: number } = {}): Record<Caller, number> => ({
  owner: o.owner ?? ok, editor: o.editor ?? (o.ownerOnly ? 403 : ok), stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401,
});
const OUT_HIDDEN: Caller[] = ["stranger", "invitee"];

const matrix: Record<string, Spec> = {
  // ---- trips and stops: members only ----
  "trips/[id] GET": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id] GET", { params: { id: c.ids.trip } }) },
  "trips/[id] PATCH": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id] PATCH", { params: { id: c.ids.trip }, body: { name: "New name" } }) },
  "trips/[id] DELETE": { status: member(204, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id] DELETE", { params: { id: c.ids.trip } }) },
  "trips/[id]/version GET": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/version GET", { params: { id: c.ids.trip } }) },
  "trips/[id]/activity GET": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/activity GET", { params: { id: c.ids.trip } }) },
  "trips/[id]/stops POST": { status: member(201), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/stops POST", { params: { id: c.ids.trip }, body: pin }) },
  "trips/[id]/stops/order PUT": {
    status: member(200), hidden: OUT_HIDDEN,
    run: (c) => send(c, "trips/[id]/stops/order PUT", { params: { id: c.ids.trip }, body: { stopIds: [c.w.s2.id, c.w.s1.id] } }),
  },
  "trips/[id]/leave POST": { status: member(204, { owner: 400 }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/leave POST", { params: { id: c.ids.trip } }) },
  "stops/[id] PATCH": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "stops/[id] PATCH", { params: { id: c.ids.stop }, body: { notes: "hi", visited: true } }) },
  "stops/[id] DELETE": { status: member(204), hidden: OUT_HIDDEN, run: (c) => send(c, "stops/[id] DELETE", { params: { id: c.ids.stop } }) },
  "stops/[id]/access POST": { status: member(200), hidden: OUT_HIDDEN, run: (c) => send(c, "stops/[id]/access POST", { params: { id: c.ids.stop } }) },
  // ---- owner-only trip management (an editor knows the trip exists, so 403; outsiders 404) ----
  "trips/[id]/share GET": { status: member(200, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/share GET", { params: { id: c.ids.trip } }) },
  "trips/[id]/share POST": { status: member(200, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/share POST", { params: { id: c.ids.trip } }) },
  "trips/[id]/share DELETE": { status: member(204, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/share DELETE", { params: { id: c.ids.trip } }) },
  "trips/[id]/invites GET": { status: member(200, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/invites GET", { params: { id: c.ids.trip } }) },
  "trips/[id]/invites POST": { status: member(201, { ownerOnly: true }), hidden: OUT_HIDDEN, run: (c) => send(c, "trips/[id]/invites POST", { params: { id: c.ids.trip }, body: {} }) },
  "trips/[id]/invites/[inviteId] DELETE": {
    status: member(204, { ownerOnly: true }), hidden: OUT_HIDDEN,
    run: (c) => send(c, "trips/[id]/invites/[inviteId] DELETE", { params: { id: c.ids.trip, inviteId: c.ids.invite } }),
  },
  "trips/[id]/members/[userId] DELETE": {
    status: member(204, { ownerOnly: true }), hidden: OUT_HIDDEN,
    run: (c) => send(c, "trips/[id]/members/[userId] DELETE", { params: { id: c.ids.trip, userId: c.ids.member } }),
  },
  // ---- photos: the uploader (the trip's owner) only; an editor gets the same 404 as an outsider (by design) ----
  "stops/[id]/photo POST": {
    // No file is sent: the owner gets past the access check to "No photo provided" (400); everyone else is refused before the body is read.
    status: { owner: 400, editor: 404, stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401 }, hidden: ["editor", "stranger", "invitee"],
    run: (c) => send(c, "stops/[id]/photo POST", { params: { id: c.ids.stop }, headers: { "content-type": "multipart/form-data; boundary=x" }, raw: "--x--\r\n" }),
  },
  "stops/[id]/photo DELETE": {
    status: { owner: 200, editor: 404, stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401 }, hidden: ["editor", "stranger", "invitee"],
    run: (c) => send(c, "stops/[id]/photo DELETE", { params: { id: c.ids.stop } }),
  },
  "uploads/[name] GET": {
    status: { owner: 200, editor: 404, stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401 }, hidden: ["editor", "stranger", "invitee"],
    run: (c) => send(c, "uploads/[name] GET", { params: { name: c.ids.photo } }),
  },
  "uploads/[name] HEAD": {
    status: { owner: 200, editor: 404, stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401 }, hidden: ["editor", "stranger", "invitee"],
    run: (c) => send(c, "uploads/[name] HEAD", { params: { name: c.ids.photo } }),
  },
  // ---- the signed-in account's own lists and invitations ----
  "trips GET": {
    status: signedInOnly(200),
    run: (c) => send(c, "trips GET"),
    check: async (caller, _res, text, w) => {
      const trips = (JSON.parse(text).trips ?? []) as { id: string; role?: string; shareToken?: string | null }[];
      const ids = trips.map((t) => t.id);
      if (caller === "owner" || caller === "editor") expect(ids).toContain(w.t.id);
      else expect(ids).not.toContain(w.t.id);
      if (caller === "editor") expect(trips.find((t) => t.id === w.t.id)).toMatchObject({ role: "editor", shareToken: null });
    },
  },
  "trips POST": { status: { ...signedInOnly(201) }, run: (c) => send(c, "trips POST", { body: sampleTripInput }) },
  "invites GET": {
    status: signedInOnly(200),
    run: (c) => send(c, "invites GET"),
    check: (caller, _res, text, w) => {
      const list = JSON.parse(text).invitations as { id: string; tripId: string }[];
      // Only the Google-verified invitee is shown its invitation, and without the inviter's email (that is also checked for everyone below).
      if (caller === "invitee") expect(list.map((i) => i.id)).toEqual([w.emailInvite.invite.id]);
      else expect(list).toEqual([]);
    },
  },
  "invites/accept POST": {
    // A link token joins anyone signed in (the owner and editor are already on the trip, so nothing changes for them).
    status: signedInOnly(200), run: (c) => send(c, "invites/accept POST", { body: { token: c.w.link.token } }),
    check: async (caller, _res, text, w) => {
      const joined = JSON.parse(text).joined;
      expect(joined).toBe(caller === "stranger" || caller === "invitee");
      expect(JSON.parse(text)).toEqual({ tripId: w.t.id, joined });
    },
  },
  "invites/[id]/decline POST": {
    // Only the account the email invitation is addressed to (and that Google verified) can decline it; for everyone else it is a plain 404.
    status: { owner: 404, editor: 404, stranger: 404, invitee: 204, signedOut: 401, shareViewer: 401 }, hidden: ["owner", "editor", "stranger"],
    run: (c) => send(c, "invites/[id]/decline POST", { params: { id: c.caller === "invitee" || c.ids.invite !== "missing" ? c.w.emailInvite.invite.id : "missing" } }),
  },
  // ---- the signed-in account itself ----
  "account PATCH": { status: signedInOnly(200), run: (c) => send(c, "account PATCH", { body: { name: "Pat" } }) },
  "account DELETE": {
    // A wrong password is a 403 for everyone and deletes nothing (checked below: every account still exists).
    status: signedInOnly(403), run: (c) => send(c, "account DELETE", { body: { password: "not the password" } }),
  },
  "account/password POST": {
    status: signedInOnly(403), run: (c) => send(c, "account/password POST", { body: { currentPassword: "wrong-current-password", newPassword: "A-new-Passw0rd!-longer" } }),
  },
  "account/sessions DELETE": { status: signedInOnly(204), run: (c) => send(c, "account/sessions DELETE") },
  // ---- stateless provider routes (no trip data; fake mode): the same answer for every signed-in account ----
  "directions POST": { status: signedInOnly(200), run: (c) => send(c, "directions POST", { body: { coordinates: [[-119.5, 37], [-119.6, 37.1]] } }) },
  "geocode GET": { status: signedInOnly(200), run: (c) => send(c, "geocode GET", { query: `q=yosemite&session=${randomUUID()}` }) },
  "geocode/retrieve GET": { status: signedInOnly(200), run: (c) => send(c, "geocode/retrieve GET", { query: `id=fake-horseshoe-bend&session=${randomUUID()}` }) },
  "reverse-geocode GET": { status: signedInOnly(200), run: (c) => send(c, "reverse-geocode GET", { query: "lat=37&lng=-119.5" }) },
  "hike GET": { status: signedInOnly(200), run: (c) => send(c, "hike GET", { query: "lat=37&lng=-119.5" }) },
  "locate GET": { status: signedInOnly(200), run: (c) => send(c, "locate GET", { query: "q=yosemite" }) },
  "optimize POST": { status: signedInOnly(200), run: (c) => send(c, "optimize POST", { body: { coordinates: [[-119.5, 37], [-119.6, 37.1], [-119.7, 37.2]] } }) },
  "place-photo GET": { status: signedInOnly(200), run: (c) => send(c, "place-photo GET", { query: "lat=37&lng=-119.5&name=Half%20Dome" }) },
  "suggestions POST": { status: signedInOnly(200), run: (c) => send(c, "suggestions POST", { body: { coordinates: [[-119.5, 37], [-119.6, 37.1]] } }) },
  "suggestions/popularity POST": { status: signedInOnly(200), run: (c) => send(c, "suggestions/popularity POST", { body: { places: [{ lat: 37, lng: -119.5, name: "x" }] } }) },
  "weather GET": { status: signedInOnly(200), run: (c) => send(c, "weather GET", { query: "lat=37&lng=-119.5&date=2026-12-10" }) },
  "weather/batch POST": { status: signedInOnly(200), run: (c) => send(c, "weather/batch POST", { body: { date: "2026-12-10", points: [{ lat: 37, lng: -119.5 }] } }) },
  // ---- the app owner only (OWNER_USER_ID is set to the trip owner for this run) ----
  "owner/security-events GET": {
    status: { owner: 200, editor: 404, stranger: 404, invitee: 404, signedOut: 401, shareViewer: 401 }, hidden: ["editor", "stranger", "invitee"],
    env: (w) => ({ OWNER_USER_ID: w.owner.id, OWNER_EMAIL: undefined }),
    run: (c) => send(c, "owner/security-events GET"),
  },
  // ---- cron: refused (404, empty) for every caller without the bearer secret ----
  "cron/photo-cleanup GET": {
    status: all(404), hidden: CALLERS,
    env: () => ({ CRON_SECRET: "matrix-cron-secret-value" }),
    run: (c) => send(c, "cron/photo-cleanup GET"),
  },
  // ---- public routes ----
  "signup POST": {
    // The honeypot answer: 201 for a bot, and nothing is created. (The real sign-up needs a signed page token; it has its own tests.)
    status: all(201), run: (c) => send(c, "signup POST", { body: { website: "http://bot.example", email: "bot@example.com", password: "x" } }),
  },
  "usage/ping POST": {
    // Without a signed pass: 403 for everyone. (A share-link viewer's valid pass is covered in its own test below.)
    status: all(403), run: (c) => send(c, "usage/ping POST", { body: { kind: "map-load" } }),
  },
  "auth/[...nextauth] GET": {
    status: all(200), run: (c) => send(c, "auth/[...nextauth] GET", { params: { nextauth: ["providers"] }, url: "http://localhost/api/auth/providers" }),
  },
  "auth/[...nextauth] POST": {
    // A cross-site post is refused before NextAuth sees it, whoever sends it (the CSRF token check after that is NextAuth's own).
    status: all(403), run: (c) => send(c, "auth/[...nextauth] POST", { params: { nextauth: ["signout"] }, url: "http://localhost/api/auth/signout", body: {}, headers: { "sec-fetch-site": "cross-site" } }),
  },
};
// The catch-all answers every method for every caller with the same JSON 404.
for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
  matrix[`[...unknown] ${m}`] = { status: all(404), hidden: CALLERS, run: (c) => send(c, `[...unknown] ${m}`, { params: { unknown: ["nope"] }, url: "http://localhost/api/nope", ...(m === "GET" || m === "HEAD" ? {} : { body: {} }) }) };
}

const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);
const sessionOf = (w: W, c: Caller): string | null => (c === "signedOut" || c === "shareViewer" ? null : w[c].id);
const extraFor = (w: W, c: Caller): Extra =>
  c === "shareViewer"
    ? { query: `token=${w.shareToken}&share=${w.shareToken}`, headers: { authorization: `Bearer ${w.shareToken}`, "x-share-token": w.shareToken, cookie: `share=${w.shareToken}` } }
    : { query: "", headers: {} };

const savedEnv: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
const restoreEnv = () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

describe("access matrix: every API route", () => {
  beforeAll(() => setEnv({ EXTERNAL_APIS_FAKE: "1", VERCEL: undefined }));
  afterAll(restoreEnv);
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
    restoreEnv();
    setEnv({ EXTERNAL_APIS_FAKE: "1", VERCEL: undefined });
  });

  it("every route handler (found from the file system) has a matrix entry, and every entry still has a handler", () => {
    expect(discovered.length).toBeGreaterThan(40);
    const known = Object.keys(matrix).sort();
    expect(discovered.filter((k) => !(k in matrix)), "routes with no matrix entry").toEqual([]);
    expect(known.filter((k) => !discovered.includes(k)), "matrix entries with no route").toEqual([]);
  });

  for (const [key, spec] of Object.entries(matrix)) {
    describe(key, () => {
      for (const caller of CALLERS) {
        it(`${caller} gets ${spec.status[caller]}${spec.hidden?.includes(caller) ? ", identical to a missing id" : ""}, and an outsider sees no emails or tokens`, async () => {
          const w = await world();
          await spec.prep?.(w);
          if (spec.env) setEnv(spec.env(w));
          const secrets = [w.owner.email, w.editor.email, w.shareToken, w.link.token, w.emailInvite.token];
          as(sessionOf(w, caller));
          const res = await spec.run({ w, ids: realIds(w), x: extraFor(w, caller), caller });
          const text = await res.text();
          expect(res.status).toBe(spec.status[caller]);
          expect(res.status).toBeLessThan(500);
          if (res.status === 401) expect(text).toBe(JSON.stringify({ error: "Not signed in" }));
          if (OUTSIDERS.includes(caller) && key !== "usage/ping POST") {
            // A Google-verified invitee is shown the inviter's email beside the display name (a spoofed name must be visible).
            const shown = key === "invites GET" && caller === "invitee" ? [w.owner.email] : [];
            for (const s of secrets.filter((x) => !shown.includes(x))) expect(text, `${key} leaked to ${caller}`).not.toContain(s);
            expect(text).not.toMatch(/tokenHash|passwordHash|"shareToken":"[A-Za-z0-9_-]{43}"/);
          }
          if (spec.hidden?.includes(caller)) {
            // The same caller asking about ids that do not exist gets exactly the same status and body.
            const gone = await spec.run({ w, ids: missingIds(), x: extraFor(w, caller), caller });
            expect(gone.status).toBe(res.status);
            expect(await gone.text()).toBe(text);
          }
          if (res.status < 300) await spec.check?.(caller, res, text, w);
          // Nothing any caller did here deleted somebody else's account or trip (a failed account delete changes nothing).
          if (key === "account DELETE") expect(await prisma.user.count()).toBe(4);
        });
      }
    });
  }

  describe("beyond the status table", () => {
    it("owner-only management routes refuse an editor with 403 and leave the trip, link, invitations and members untouched", async () => {
      const w = await world();
      as(w.editor.id);
      const ctx: Ctx = { w, ids: realIds(w), x: extraFor(w, "editor"), caller: "editor" };
      for (const [key, spec] of Object.entries(matrix)) {
        if (spec.status.editor !== 403 || !key.startsWith("trips/[id]")) continue;
        const res = await spec.run(ctx);
        expect(res.status, key).toBe(403);
        expect(JSON.parse(await res.text()), key).toEqual({ error: "Only the trip's owner can do this" });
      }
      expect(await prisma.trip.count({ where: { id: w.t.id } })).toBe(1);
      expect((await prisma.trip.findUniqueOrThrow({ where: { id: w.t.id } })).shareToken).toBe(w.shareToken);
      expect(await prisma.tripMember.count()).toBe(1);
      expect(await prisma.tripInvite.count()).toBe(3);
    });

    it("the 404 an outsider gets is the same for a trip, its stops, its invitations and its members, and says nothing about ownership", async () => {
      const w = await world();
      as(w.stranger.id);
      const bodies = new Set<string>();
      for (const [key, spec] of Object.entries(matrix)) {
        if (!spec.hidden?.includes("stranger") || spec.status.stranger !== 404 || key.startsWith("[...") || key.startsWith("cron") || key.startsWith("owner/") || key.startsWith("invites/") || key.startsWith("uploads") || key.startsWith("stops/[id]/photo")) continue;
        const text = await (await spec.run({ w, ids: realIds(w), x: extraFor(w, "stranger"), caller: "stranger" })).text();
        bodies.add(text);
      }
      // Trip routes say "Trip not found", stop routes "Stop not found", invitation/member deletes their own words: a small fixed set,
      // none of which mentions the owner, an editor, permissions or sharing.
      expect(bodies.size).toBeLessThanOrEqual(4);
      for (const b of bodies) expect(b).toMatch(/^\{"error":"(Trip|Stop|Invitation|Member) not found"\}$/);
    });

    it("an invitee sees the trip only after joining; before that every trip route treats them as a stranger", async () => {
      const w = await world();
      as(w.invitee.id);
      expect((await send({ w, ids: realIds(w), x: extraFor(w, "invitee"), caller: "invitee" }, "trips/[id] GET", { params: { id: w.t.id } })).status).toBe(404);
      const ok = await send({ w, ids: realIds(w), x: extraFor(w, "invitee"), caller: "invitee" }, "invites/accept POST", { body: { inviteId: w.emailInvite.invite.id } });
      expect(ok.status).toBe(200);
      const got = await send({ w, ids: realIds(w), x: extraFor(w, "invitee"), caller: "invitee" }, "trips/[id] GET", { params: { id: w.t.id } });
      expect(got.status).toBe(200);
      const body = JSON.stringify(await got.json());
      expect(body).not.toContain(w.shareToken); // an editor never receives the share link
    });

    it("accept by an email-bound token: the invitee joins, a stranger and a password account with that address (by id or by token) get the generic 404", async () => {
      const w = await world();
      const squatter = await createTestUser(`squat-${randomUUID()}@example.com`);
      const mk = async (email: string) => (await createInvite(w.owner.id, w.t.id, { email }))!;
      const forSquatter = await mk(squatter.email);
      const ctx = (c: Caller): Ctx => ({ w, ids: realIds(w), x: extraFor(w, c), caller: c });
      as(w.stranger.id);
      const a = await send(ctx("stranger"), "invites/accept POST", { body: { token: w.emailInvite.token } });
      as(squatter.id);
      const b = await send(ctx("stranger"), "invites/accept POST", { body: { inviteId: forSquatter.invite.id } }); // unverified email: no accept by id
      const c = await send(ctx("stranger"), "invites/accept POST", { body: { inviteId: "missing" } });
      expect([a.status, b.status, c.status]).toEqual([404, 404, 404]);
      const generic = JSON.stringify({ error: "This invitation is not valid" });
      expect(await a.text()).toBe(generic);
      expect(await b.text()).toBe(generic);
      expect(await c.text()).toBe(generic);
      expect((await send(ctx("stranger"), "invites/accept POST", { body: { token: forSquatter.token } })).status).toBe(404); // an email-bound link also needs a Google-verified account
      as(w.invitee.id);
      expect((await send(ctx("invitee"), "invites/accept POST", { body: { token: w.emailInvite.token } })).status).toBe(200);
    });

    it("a share-link viewer is signed out for the API: the token in a query, header or cookie opens nothing, and the usage ping accepts only their signed pass", async () => {
      const w = await world();
      as(null);
      const x = extraFor(w, "shareViewer");
      const ctx: Ctx = { w, ids: realIds(w), x, caller: "shareViewer" };
      for (const [key, spec] of Object.entries(matrix)) if (spec.status.shareViewer === 401) expect((await spec.run(ctx)).status, key).toBe(401);
      const ping = (pass: string | undefined) => send(ctx, "usage/ping POST", { body: { kind: "map-load", ...(pass ? { pass } : {}) } });
      expect((await ping(undefined)).status).toBe(403);
      expect((await ping("forged.pass.value.sig")).status).toBe(403);
      expect((await ping(issueSharePass(w.shareToken))).status).toBe(204);
      // A pass minted for an account is also just a pass: it is not a login for anything else.
      expect((await ping(issueUserPass(w.owner.id))).status).toBeLessThan(500);
      expect((await send(ctx, "trips GET")).status).toBe(401);
    });

    it("the cron route needs the exact bearer secret; with none set it refuses even a bearer", async () => {
      const w = await world();
      const secret = "matrix-cron-secret-value";
      setEnv({ CRON_SECRET: secret });
      for (const c of CALLERS) {
        as(sessionOf(w, c));
        const ctx: Ctx = { w, ids: realIds(w), x: extraFor(w, c), caller: c };
        for (const h of [undefined, "", `Bearer ${secret}x`, `bearer ${secret}`, secret, `Bearer ${secret.slice(0, -1)}`]) {
          const res = await send(ctx, "cron/photo-cleanup GET", { headers: h === undefined ? {} : { authorization: h } });
          expect(res.status, `${c} ${h}`).toBe(404);
          expect(await res.text()).toBe("");
        }
      }
      expect((await send({ w, ids: realIds(w), x: extraFor(w, "signedOut"), caller: "signedOut" }, "cron/photo-cleanup GET", { headers: { authorization: `Bearer ${secret}` } })).status).toBe(200);
      setEnv({ CRON_SECRET: undefined });
      expect((await send({ w, ids: realIds(w), x: extraFor(w, "signedOut"), caller: "signedOut" }, "cron/photo-cleanup GET", { headers: { authorization: `Bearer ${secret}` } })).status).toBe(404);
    });

    it("the app-owner route answers every non-owner with the same 404 as an unknown API path", async () => {
      const w = await world();
      setEnv({ OWNER_USER_ID: w.owner.id, OWNER_EMAIL: undefined });
      as(w.editor.id);
      const ctx: Ctx = { w, ids: realIds(w), x: extraFor(w, "editor"), caller: "editor" };
      const res = await send(ctx, "owner/security-events GET");
      const unknown = await send(ctx, "[...unknown] GET", { params: { unknown: ["x"] }, url: "http://localhost/api/x" });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(await unknown.text());
    });
  });
});
