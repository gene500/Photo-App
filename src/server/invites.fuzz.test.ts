import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/session", () => ({ getCurrentUserId: vi.fn(), getAuthTime: vi.fn() }));
vi.mock("@/server/hike/service", () => ({ lookupHikeStatus: vi.fn(async () => ({ hike: null, failed: false })) }));
vi.mock("@/server/hike/road-end-lookup", () => ({ lookupRoadEnd: vi.fn(async () => ({ failed: false, result: { kind: "none" } })), capTrail: vi.fn() }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => void fn() }));
import { getCurrentUserId } from "@/server/session";
import { prisma } from "@/server/db";
import { createTrip } from "@/server/trips";
import { addStop } from "@/server/stops";
import { acceptInvite, createInvite, revokeInvite } from "@/server/invites";
import { createShareToken, loadSharedTrip } from "@/server/share";
import { createGoogleTestUser, createTestUser, resetDb, sampleTripInput } from "../../tests/helpers/db";
import * as accept from "@/app/api/invites/accept/route";
import * as invitesRoute from "@/app/api/trips/[id]/invites/route";
import * as inviteRoute from "@/app/api/trips/[id]/invites/[inviteId]/route";
import * as shareRoute from "@/app/api/trips/[id]/share/route";
import * as tripRoute from "@/app/api/trips/[id]/route";
import * as accessRoute from "@/app/api/stops/[id]/access/route";
import * as mine from "@/app/api/invites/route";
import * as decline from "@/app/api/invites/[id]/decline/route";

// Deterministic fuzzing: every run draws the same inputs (mulberry32 with a fixed seed), so a failure is reproducible.
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function makeGen(seed: number) {
  const rnd = prng(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const fromAlphabet = (alphabet: string, len: number) => Array.from({ length: len }, () => alphabet[int(alphabet.length)]).join("");
  const chars = (pool: readonly string[], len: number) => Array.from({ length: len }, () => pick(pool)).join("");
  return { rnd, int, pick, fromAlphabet, chars };
}

const NASTY = ["\u0000", " ", "\t", "\n", "\r\n", "\u00a0", "\u200b", "\u202e", "\ufeff", "é", "ß", "İ", "ǅ", "日本", "🙂", "👨‍👩‍👧", "\ud800", "\udfff", "%00", "%2e%2e", "../", "'", "\"", "`", "\\", "${x}", "{{x}}", "<script>", "'; DROP TABLE TripInvite;--", "$ne", "{\"$gt\":\"\"}", "__proto__", "constructor", "null", "undefined", "+", "/", "=", "."];

/** Strings that are wrong in many different ways, of every length from 1 to 4 KB. */
function malformedToken(g: ReturnType<typeof makeGen>): string {
  switch (g.int(9)) {
    case 0: return g.fromAlphabet(B64URL, g.int(43) + 1); // too short
    case 1: return g.fromAlphabet(B64URL, 44 + g.int(150)); // too long
    case 2: return g.fromAlphabet(B64URL + "+/=. ", 43); // right length, standard base64 or padding characters
    case 3: return g.chars(NASTY, 1 + g.int(40)); // unicode, NUL, injection strings
    case 4: return g.fromAlphabet(B64URL, 42) + g.pick(NASTY); // one bad character at the end
    case 5: return g.pick([" ", "\t", "\n", ""]) + g.fromAlphabet(B64URL, 43) + g.pick([" ", "\t", "\n", "\u0000"]); // whitespace or NUL around a plausible token
    case 6: return g.fromAlphabet(B64URL, 201 + g.int(4000)); // very long (the schema refuses over 200)
    case 7: return "=".repeat(43);
    default: return g.chars(["0", "A", "a", "-", "_"], 43); // degenerate but well-formed shapes
  }
}

const GENERIC_404 = JSON.stringify({ error: "This invitation is not valid" });
const asRoute = (h: unknown) => h as (r: Request, c: unknown) => Promise<Response>;

function call(handler: unknown, method: string, params: Record<string, string> = {}, body?: unknown, rawBody?: string, headers: Record<string, string> = {}) {
  const req = new Request("http://localhost/x", {
    method,
    headers: { Origin: "http://localhost", ...(body === undefined && rawBody === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return asRoute(handler)(req, { params: Promise.resolve(params) });
}
const as = (id: string | null) => void vi.mocked(getCurrentUserId).mockResolvedValue(id);

async function world() {
  const owner = await createTestUser();
  const stranger = await createTestUser();
  const trip = await createTrip(owner.id, sampleTripInput);
  const other = await createTrip(owner.id, { ...sampleTripInput, name: "Other trip" });
  const link = (await createInvite(owner.id, trip.id, {}))!;
  const forOther = await createGoogleTestUser("someone.else@example.com");
  const emailInvite = (await createInvite(owner.id, trip.id, { email: forOther.email }))!;
  const otherTripEmail = (await createInvite(owner.id, other.id, { email: "third@example.com" }))!;
  return { owner, stranger, trip, other, link, forOther, emailInvite, otherTripEmail };
}

const noSecrets = (text: string, secrets: string[]) => {
  for (const s of secrets) expect(text, "a secret appeared in a response body").not.toContain(s);
};

describe("invite token fuzzing", () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  it("thousands of malformed tokens all get the identical generic 404 (or the schema's 400), never a 5xx, never a secret", async () => {
    const w = await world();
    const g = makeGen(0xc0ffee);
    as(w.stranger.id);
    const secrets = [w.link.token, w.emailInvite.token, w.otherTripEmail.token, w.owner.email, w.trip.id];
    const seen = new Map<number, Set<string>>();
    for (let i = 0; i < 2500; i++) {
      const token = malformedToken(g);
      const res = await call(accept.POST, "POST", {}, { token });
      const text = await res.text();
      expect(res.status, `token ${JSON.stringify(token.slice(0, 60))}`).toBeLessThan(500);
      // Too long for the schema (over 200) or empty: refused before any lookup; everything else is the one 404.
      // (A body over the route's 4 KB cap is a 413 before parsing.)
      if (token.length === 0 || token.length > 200) expect([400, 413]).toContain(res.status);
      else expect(res.status).toBe(404);
      if (!seen.has(res.status)) seen.set(res.status, new Set());
      seen.get(res.status)!.add(text);
      if (res.status === 404) expect(text).toBe(GENERIC_404);
      noSecrets(text, secrets);
      if (token.length >= 12) expect(text).not.toContain(token);
    }
    expect(seen.get(404)!.size).toBe(1);
    expect(seen.get(400)!.size).toBeGreaterThan(0);
    expect(seen.get(404)!.size + seen.get(400)!.size).toBeLessThanOrEqual(2);
    expect(await prisma.tripMember.count()).toBe(0);
  });

  it("near-misses of a real token (one character changed, case changed, padded, truncated) never join the trip", async () => {
    const w = await world();
    const g = makeGen(0xbeef);
    as(w.stranger.id);
    const real = w.link.token;
    const variants = new Set<string>();
    for (let i = 0; i < 43; i++) {
      for (const c of [...B64URL.slice(0, 6), ...g.fromAlphabet(B64URL, 3)]) {
        if (c !== real[i]) variants.add(real.slice(0, i) + c + real.slice(i + 1));
      }
    }
    for (const v of [real.toUpperCase(), real.toLowerCase(), real.split("").reverse().join(""), ` ${real}`, `${real} `, `${real}\n`, `${real}=`, real.slice(1), real.slice(0, 42), `${real}A`, `\u0000${real}`, `${real}\u0000`, real.replace(/[-_]/g, "+")]) variants.add(v);
    variants.delete(real);
    expect(variants.size).toBeGreaterThan(300);
    for (const token of variants) {
      const res = await call(accept.POST, "POST", {}, { token });
      expect(res.status, JSON.stringify(token)).toBe(404);
      const text = await res.text();
      expect(text).toBe(GENERIC_404);
      noSecrets(text, [real, w.emailInvite.token]);
    }
    expect(await prisma.tripMember.count()).toBe(0);
    expect(await prisma.tripInvite.findUniqueOrThrow({ where: { id: w.link.invite.id } })).toMatchObject({ uses: 0 });
    // The real token still works afterwards (the fuzzing did not burn or revoke it).
    expect((await call(accept.POST, "POST", {}, { token: real })).status).toBe(200);
  });

  it("a valid token meant for another email, an expired, a revoked and a used-up token all answer like garbage", async () => {
    const w = await world();
    as(w.stranger.id);
    const expired = (await createInvite(w.owner.id, w.trip.id, {}))!;
    await prisma.tripInvite.update({ where: { id: expired.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const revoked = (await createInvite(w.owner.id, w.trip.id, {}))!;
    await revokeInvite(w.owner.id, w.trip.id, revoked.invite.id);
    const used = (await createInvite(w.owner.id, w.trip.id, { maxUses: 1 }))!;
    await acceptInvite((await createTestUser()).id, { token: used.token });
    const bodies = new Set<string>();
    for (const t of [w.emailInvite.token, w.otherTripEmail.token, expired.token, revoked.token, used.token, "z".repeat(43)]) {
      const res = await call(accept.POST, "POST", {}, { token: t });
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    }
    expect([...bodies]).toEqual([GENERIC_404]);
    // The same account (email invite for another address) by id: the same answer too.
    for (const inviteId of [w.emailInvite.invite.id, w.otherTripEmail.invite.id, w.link.invite.id, expired.invite.id, "nope"]) {
      const res = await call(accept.POST, "POST", {}, { inviteId });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(GENERIC_404);
    }
    expect(await prisma.tripMember.count()).toBe(1); // only the "used" account
  });

  it("wrong-shaped bodies (types, extra keys, bad JSON, wrong content type, huge) are 4xx, never 5xx", async () => {
    const w = await world();
    as(w.stranger.id);
    const bodies: unknown[] = [
      {}, [], null, "token", 7, { token: 7 }, { token: null }, { token: [w.link.token] }, { token: { $ne: "" } }, { token: w.link.token, inviteId: "x" },
      { token: w.link.token, extra: 1 }, { inviteId: 7 }, { inviteId: "" }, { inviteId: ["a"] }, { inviteId: "x".repeat(65) }, { token: "" }, { TOKEN: w.link.token },
      { __proto__: { token: w.link.token } }, { "token ": w.link.token },
    ];
    for (const b of bodies) {
      const res = await call(accept.POST, "POST", {}, b);
      expect(res.status, JSON.stringify(b)).toBeGreaterThanOrEqual(400);
      expect(res.status, JSON.stringify(b)).toBeLessThan(500);
      noSecrets(await res.text(), [w.link.token]);
    }
    for (const raw of ["", "{", "{\"token\":", "\u0000", "not json", "{\"token\":\"" + "a".repeat(10_000) + "\"}", "[".repeat(5000), "{\"token\":\"\\ud800\"}"]) {
      const res = await call(accept.POST, "POST", {}, undefined, raw);
      expect(res.status, raw.slice(0, 30)).toBeGreaterThanOrEqual(400);
      expect(res.status, raw.slice(0, 30)).toBeLessThan(500);
    }
    const wrongType = await asRoute(accept.POST)(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ token: w.link.token }) }), { params: Promise.resolve({}) });
    expect(wrongType.status).toBeLessThan(500);
    expect(wrongType.status).toBeGreaterThanOrEqual(400);
    expect(await prisma.tripMember.count()).toBe(0);
  });

  it("accept-by-id with random, foreign and malformed ids: one 404 for a stranger and for a Google account with another email, and no one can read another's invitation id", async () => {
    const w = await world();
    const g = makeGen(0x1d5);
    const google = await createGoogleTestUser("unrelated@example.com");
    const password = await createTestUser("claimed@example.com"); // a password account (email never verified) that an email invitation is addressed to
    const claimedInvite = (await createInvite(w.owner.id, w.trip.id, { email: password.email }))!;
    const secrets = [w.link.token, w.emailInvite.token, claimedInvite.token, w.owner.email, w.forOther.email];
    const ids: string[] = [];
    for (let i = 0; i < 600; i++) {
      ids.push(
        g.pick([
          () => g.fromAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 25), // cuid-shaped
          () => crypto.randomUUID(),
          () => g.chars(NASTY, 1 + g.int(30)),
          () => g.fromAlphabet(B64URL, 1 + g.int(64)),
          () => g.fromAlphabet(B64URL, 65 + g.int(400)), // over the schema's 64
        ])(),
      );
    }
    // Foreign ids: another invite's real id, a link invite's id, an invite for a trip the caller has nothing to do with.
    ids.push(claimedInvite.invite.id, w.emailInvite.invite.id, w.otherTripEmail.invite.id, w.link.invite.id, w.trip.id, w.other.id, w.owner.id, w.forOther.id, w.emailInvite.invite.id.toUpperCase());
    for (const caller of [w.stranger.id, google.id, password.id]) {
      as(caller);
      for (const inviteId of ids) {
        const res = await call(accept.POST, "POST", {}, { inviteId });
        const text = await res.text();
        expect(res.status, JSON.stringify(inviteId.slice(0, 40))).toBeLessThan(500);
        if ([...inviteId].length > 64) expect([400, 413]).toContain(res.status);
        else {
          expect(res.status, JSON.stringify(inviteId.slice(0, 40))).toBe(404);
          expect(text).toBe(GENERIC_404);
        }
        noSecrets(text, secrets);
      }
    }
    expect(await prisma.tripMember.count()).toBe(0);
    // Decline by id: the same "not found" for any id the caller may not touch, and the invitations survive.
    const invitesBefore = await prisma.tripInvite.count();
    for (const caller of [w.stranger.id, google.id, password.id]) {
      as(caller);
      for (const id of ids.slice(0, 120)) {
        const res = await call(decline.POST, "POST", { id });
        expect(res.status).toBe(404);
        noSecrets(await res.text(), secrets);
      }
    }
    expect(await prisma.tripInvite.count()).toBe(invitesBefore);
    // The one account the email invitation is for can still use its id, and sees the inviter's email (so a spoofed display name shows) but no token.
    as(w.forOther.id);
    const listed = await (await call(mine.GET, "GET")).text();
    noSecrets(listed, [w.emailInvite.token, w.link.token]);
    expect(listed).toContain(w.owner.email);
    expect((await call(accept.POST, "POST", {}, { inviteId: w.emailInvite.invite.id })).status).toBe(200);
  });
});

describe("invite creation fuzzing", () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  const EMAIL_PARTS = ["a", "Bob", "x.y", "o'neil", "a+tag", "a+b+c", "UPPER", "é", "日本", "a..b", "a b", "", "-", "_", "a\u0000b", "a\tb"];
  const DOMAINS = ["example.com", "EXAMPLE.COM", "ex-ample.co.uk", "例え.jp", "xn--r8jz45g.jp", "localhost", "a", "-bad.com", "bad-.com", "1.2.3.4", "[::1]", "x".repeat(64) + ".com"];

  it("fuzzed emails: only a clean lowercase address is ever stored; header-injection, oversized and malformed ones are 400; never a 5xx", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const g = makeGen(0xe3a11);
    as(owner.id);
    let created = 0;
    let refused = 0;
    const emails: string[] = [
      "a@example.com", "A@EXAMPLE.COM", "a+tag@example.com", "Plus+Addr+More@Example.com", " padded@example.com ", "\tpadded2@example.com\n",
      `${"a".repeat(64)}@example.com`, `${"a".repeat(65)}@example.com`, `${"a".repeat(250)}@x.co`, "a".repeat(320) + "@example.com", "a".repeat(400),
      "a@b.com\r\nBcc: evil@example.com", "a@b.com\nBcc: evil@example.com", "a@b.com%0d%0aBcc:evil@example.com", "a\r\n@example.com", "victim@example.com,evil@example.com",
      "victim@example.com;evil@example.com", "\"quoted\"@example.com", "<a@example.com>", "a@example.com>", "a@@example.com", "@example.com", "a@", "a@.com", "ａ@example.com", "a@exämple.com",
      "a\u0000@example.com", "a@example.com\u0000", "\u202ea@example.com", "a@exa\u200bmple.com", "İ@example.com", "ǅ@example.com",
    ];
    for (let i = 0; i < 700; i++) emails.push(g.chars(EMAIL_PARTS, 1) + g.pick(["", "+", "."]) + g.fromAlphabet("abc123", g.int(6)) + "@" + g.pick(DOMAINS));
    for (let i = 0; i < 200; i++) emails.push(g.chars(NASTY, 1 + g.int(60)));
    for (const email of emails) {
      await prisma.tripInvite.deleteMany(); // keep clear of the pending caps (they have their own tests)
      const res = await call(invitesRoute.POST, "POST", { id: trip.id }, { email });
      const text = await res.text();
      expect(res.status, JSON.stringify(email.slice(0, 70))).toBeLessThan(500);
      if (res.status === 201) {
        created++;
        const body = JSON.parse(text) as { invite: { email: string }; token: string };
        const stored = body.invite.email;
        expect(stored, JSON.stringify(email.slice(0, 70))).toBe(stored.toLowerCase());
        expect(stored.length).toBeLessThanOrEqual(254);
        expect(stored).not.toMatch(/[\s\u0000-\u001f\u007f<>,;"]/); // nothing that could split a header or a list
        expect(stored.split("@")).toHaveLength(2);
        expect((await prisma.tripInvite.findFirstOrThrow()).email).toBe(stored);
        expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      } else {
        refused++;
        expect([400, 409]).toContain(res.status);
        // An error never carries a token or the stored hash.
        expect(text).not.toMatch(/tokenHash|[A-Za-z0-9_-]{43}/);
      }
      if (/[\r\n]/.test(email.trim()) || email.trim().length > 254) expect(res.status).toBe(400);
    }
    expect(created).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(50);
  });

  it("maxUses and expiresInDays: only integers 1..30 are accepted; everything else is a 400; the stored values match", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    as(owner.id);
    const good = [1, 2, 5, 29, 30];
    const bad: unknown[] = [0, -1, 31, 32, 100, 1.5, 29.999, 30.0000001, 0.5, -0.5, "5", "", "1e1", null, true, false, [], [5], {}, NaN, Infinity, -Infinity, 1e21, 2 ** 53, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e-7];
    const DAY = 86_400_000;
    for (const v of good) {
      await prisma.tripInvite.deleteMany();
      const res = await call(invitesRoute.POST, "POST", { id: trip.id }, { maxUses: v, expiresInDays: v });
      expect(res.status, String(v)).toBe(201);
      const { invite } = await res.json();
      expect(invite.maxUses).toBe(v);
      const left = Date.parse(invite.expiresAt) - Date.now();
      expect(left).toBeGreaterThan((v - 0.01) * DAY);
      expect(left).toBeLessThanOrEqual(v * DAY + 1000);
    }
    for (const v of bad) {
      for (const field of ["maxUses", "expiresInDays"]) {
        const raw = `{"${field}":${typeof v === "number" && !Number.isFinite(v) ? "null" : v === undefined ? "null" : JSON.stringify(v)}}`;
        const res = await call(invitesRoute.POST, "POST", { id: trip.id }, undefined, raw);
        expect(res.status, raw).toBe(400);
        noSecrets(await res.text(), [owner.email]);
      }
    }
    // Raw JSON numbers JSON.stringify cannot make: exponent forms and leading zeros.
    for (const raw of ['{"maxUses":1e1}', '{"maxUses":3.0}', '{"maxUses":1E400}', '{"maxUses":-0}', '{"maxUses":00}', '{"maxUses":0x10}', '{"expiresInDays":1e0}']) {
      await prisma.tripInvite.deleteMany();
      const res = await call(invitesRoute.POST, "POST", { id: trip.id }, undefined, raw);
      expect(res.status, raw).toBeLessThan(500);
      if (res.status === 201) {
        const { invite } = await res.json();
        expect(Number.isInteger(invite.maxUses) && invite.maxUses >= 1 && invite.maxUses <= 30).toBe(true);
      }
    }
    // Unknown fields (mass assignment attempts) are refused, not ignored.
    for (const extra of [{ uses: 0 }, { tripId: "x" }, { tokenHash: "x" }, { createdById: "x" }, { token: "x" }, { id: "x" }, { expiresAt: "2099-01-01" }]) {
      expect((await call(invitesRoute.POST, "POST", { id: trip.id }, extra)).status).toBe(400);
    }
    // An email invitation is always single use, whatever maxUses says.
    await prisma.tripInvite.deleteMany();
    const e = await (await call(invitesRoute.POST, "POST", { id: trip.id }, { email: "one@example.com", maxUses: 30 })).json();
    expect(e.invite.maxUses).toBe(1);
  });

  it("fuzzed trip and invite ids on the invite routes: a stranger gets exactly the owner's not-found, never a 5xx", async () => {
    const owner = await createTestUser();
    const stranger = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const made = (await createInvite(owner.id, trip.id, {}))!;
    const g = makeGen(0xabc);
    const ids = ["", "missing", "../x", "%00", "a".repeat(5000), ...Array.from({ length: 150 }, () => g.chars(NASTY, 1 + g.int(20))), ...Array.from({ length: 100 }, () => g.fromAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 25))];
    for (const id of ids) {
      as(stranger.id);
      const a = await call(invitesRoute.GET, "GET", { id });
      const b = await call(invitesRoute.POST, "POST", { id }, {});
      const c = await call(inviteRoute.DELETE, "DELETE", { id: trip.id, inviteId: id });
      const d = await call(inviteRoute.DELETE, "DELETE", { id, inviteId: made.invite.id });
      for (const r of [a, b, c, d]) {
        expect(r.status, JSON.stringify(id.slice(0, 30))).toBe(404);
        noSecrets(await r.text(), [made.token, owner.email]);
      }
      as(owner.id);
      const e = await call(invitesRoute.GET, "GET", { id });
      expect(e.status).toBe(404);
    }
    expect(await prisma.tripInvite.count()).toBe(1);
  });
});

describe("share link and stop access fuzzing", () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  it("fuzzed share tokens (and invite tokens used as share tokens) find nothing; the real token finds the public trip with no emails or token", async () => {
    const owner = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    await addStop(owner.id, trip.id, { name: "p", lat: 37, lng: -119.5, source: "manual" });
    const real = (await createShareToken(owner.id, trip.id))!;
    const invite = (await createInvite(owner.id, trip.id, {}))!;
    const g = makeGen(0x5a7e);
    const tokens = new Set<string>();
    for (let i = 0; i < 2500; i++) tokens.add(malformedToken(g));
    for (let i = 0; i < 43; i++) for (const c of ["A", "-", "_", "0"]) if (real[i] !== c) tokens.add(real.slice(0, i) + c + real.slice(i + 1));
    for (const v of [real.toUpperCase(), real.toLowerCase(), ` ${real}`, `${real} `, `${real}\u0000`, real.slice(1), `${real}A`, invite.token, trip.id, owner.id]) tokens.add(v);
    tokens.delete(real);
    for (const t of tokens) expect(await loadSharedTrip(t), JSON.stringify(t.slice(0, 50))).toBeNull();
    const ok = await loadSharedTrip(real);
    expect(ok).not.toBeNull();
    const text = JSON.stringify(ok!.trip);
    expect(text).not.toContain(real);
    expect(text).not.toContain(owner.email);
    expect(text).not.toContain(invite.token);
    expect(text).not.toMatch(/@example\.com|members|shareToken/);
    // Revoked: the same token now finds nothing.
    await prisma.trip.update({ where: { id: trip.id }, data: { shareToken: null } });
    expect(await loadSharedTrip(real)).toBeNull();
  });

  it("fuzzed trip and stop ids on share, trip and stop-access routes: a stranger and a missing id are indistinguishable, and nothing leaks", async () => {
    const owner = await createTestUser();
    const stranger = await createTestUser();
    const trip = await createTrip(owner.id, sampleTripInput);
    const stop = (await addStop(owner.id, trip.id, { name: "p", lat: 37, lng: -119.5, source: "manual" }))!;
    const token = (await createShareToken(owner.id, trip.id))!;
    const secrets = [token, owner.email];
    const g = makeGen(0x51ab);
    const ids = ["", "missing", token, ...Array.from({ length: 120 }, () => g.chars(NASTY, 1 + g.int(20))), ...Array.from({ length: 60 }, () => g.fromAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 25))];
    const probes: [string, (id: string) => Promise<Response>][] = [
      ["GET share", (id) => call(shareRoute.GET, "GET", { id })],
      ["POST share", (id) => call(shareRoute.POST, "POST", { id })],
      ["DELETE share", (id) => call(shareRoute.DELETE, "DELETE", { id })],
      ["GET trip", (id) => call(tripRoute.GET, "GET", { id })],
      ["POST stop access", (id) => call(accessRoute.POST, "POST", { id })],
    ];
    for (const [name, run] of probes) {
      as(stranger.id);
      const real = name.includes("stop") ? stop.id : trip.id;
      const realRes = await run(real);
      const realBody = await realRes.text();
      expect(realRes.status, name).toBe(404);
      for (const id of ids) {
        const res = await run(id);
        const text = await res.text();
        expect(res.status, `${name} ${JSON.stringify(id.slice(0, 30))}`).toBe(404);
        expect(text, name).toBe(realBody); // identical to a stranger probing a real, unreadable id
        noSecrets(text, secrets);
      }
    }
    // Strangers' probes changed nothing.
    expect((await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } })).shareToken).toBe(token);
    expect(await prisma.stop.count()).toBe(1);
  });
});
