import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flickrBudgetLeft, getFlickrPhoto, getFlickrPhotoCount } from "./flickr";
import { getBudgetUsage } from "../budget";
import { resetDb } from "../../../tests/helpers/db";
import { prisma } from "../db";

const hourly = vi.hoisted(() => ({ spent: false }));
vi.mock("../shared-limit", async (orig) => {
  const real = await orig<typeof import("../shared-limit")>();
  return { ...real, hitShared: (...a: Parameters<typeof real.hitShared>) => (hourly.spent ? Promise.resolve({ ok: false, retryAfter: 60 } as Awaited<ReturnType<typeof real.hitShared>>) : real.hitShared(...a)) };
});
const flickrUsed = async () => (await getBudgetUsage()).find((u) => u.product === "flickr")!.used;

// Fixtures follow the response shape documented at flickr.com/services/api/flickr.photos.search.html (format=json&nojsoncallback=1);
// there was no API key to capture a live response, so Flickr is verified against docs/fixtures only.
const photo = (o: Record<string, unknown> = {}) => ({
  id: "53456789012", owner: "12345678@N00", secret: "abcdef0123", server: "65535", farm: 66, title: "Griffith Observatory at dusk",
  ispublic: 1, isfriend: 0, isfamily: 0, license: "4", ownername: "Jane Doe", url_m: "https://live.staticflickr.com/65535/53456789012_abcdef0123.jpg",
  height_m: 333, width_m: 500, ...o,
});
const search = (photos: unknown[], total = "6170") => ({ photos: { page: 1, pages: 1234, perpage: 5, total, photo: photos }, stat: "ok" });
const ok = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body)));
const obs = { name: "Griffith Observatory", lat: 34.1184, lng: -118.3004 };

describe("Flickr", () => {
  beforeEach(() => {
    process.env.FLICKR_API_KEY = "test-key";
  });
  afterEach(() => {
    delete process.env.FLICKR_API_KEY;
  });

  it("is skipped silently without a key (no request at all)", async () => {
    delete process.env.FLICKR_API_KEY;
    const f = ok(search([photo()]));
    expect(await getFlickrPhoto(obs, f)).toBeNull();
    expect(await getFlickrPhotoCount(obs, f)).toBeUndefined();
    expect(f).not.toHaveBeenCalled();
  });

  it("treats an upstream answer over the size cap as a failure, not a crash (F20-14)", async () => {
    const huge = `{"photos":{"photo":[],"pad":"${"x".repeat(1024 * 1024 + 10)}"}}`;
    const f = vi.fn(async () => new Response(huge));
    expect(await getFlickrPhoto(obs, f)).toBeNull();
    expect(await getFlickrPhotoCount(obs, f)).toBeUndefined();
    const declared = vi.fn(async () => new Response("{}", { headers: { "content-length": String(5 * 1024 * 1024) } }));
    expect(await getFlickrPhoto(obs, declared)).toBeNull();
  });

  it("sends the documented photos.search parameters and the contact User-Agent", async () => {
    const f = ok(search([photo()]));
    await getFlickrPhoto(obs, f);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    const q = new URL(url);
    expect(q.origin + q.pathname).toBe("https://api.flickr.com/services/rest/");
    expect(Object.fromEntries(q.searchParams)).toMatchObject({
      method: "flickr.photos.search", api_key: "test-key", lat: "34.1184", lon: "-118.3004", radius: "0.3", radius_units: "km",
      license: "1,2,3,4,5,6,9,10", sort: "interestingness-desc", per_page: "5", has_geo: "1", content_types: "0", media: "photos",
      extras: "url_m,owner_name,license", format: "json", nojsoncallback: "1",
    });
    expect(Number(q.searchParams.get("min_upload_date"))).toBeGreaterThan(0);
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("RoadTripPhotoPlanner/1.0 (https://photo-app-pi2o.vercel.app)");
  });

  it("returns the first photo with credit, licence and page url", async () => {
    expect(await getFlickrPhoto(obs, ok(search([photo()])))).toEqual({
      url: "https://live.staticflickr.com/65535/53456789012_abcdef0123.jpg",
      title: "Griffith Observatory at dusk",
      pageUrl: "https://www.flickr.com/photos/12345678@N00/53456789012",
      credit: "Photo: Jane Doe via Flickr (CC BY 2.0)",
    });
    expect((await getFlickrPhoto(obs, ok(search([photo({ license: "9" })]))))?.credit).toBe("Photo: Jane Doe via Flickr (CC0)");
  });

  it("strips bidi and control characters from the credit and the title (SEC2-C4)", async () => {
    const got = await getFlickrPhoto(obs, ok(search([photo({ ownername: "\u202Eevil\u0007 Jane", title: "\u202Edusk\u2066 view" })])));
    expect(got?.credit).toBe("Photo: evil Jane via Flickr (CC BY 2.0)");
    expect(got?.title).toBe("dusk view");
  });

  it("only accepts https images on staticflickr.com hosts and rejects lookalikes", async () => {
    const bad = [
      "http://live.staticflickr.com/a.jpg",
      "https://staticflickr.com.evil.example/a.jpg",
      "https://evilstaticflickr.com/a.jpg",
      "https://live.staticflickr.com@evil.example/a.jpg",
      "https://evil.example/live.staticflickr.com/a.jpg",
      "https://live.staticflickr.com:8443/a.jpg",
      "javascript:alert(1)",
      undefined,
    ];
    expect(await getFlickrPhoto(obs, ok(search(bad.map((u) => photo({ url_m: u })))))).toBeNull();
    const good = photo({ id: "2", url_m: "https://farm5.staticflickr.com/1/2_x.jpg" });
    expect((await getFlickrPhoto(obs, ok(search([...bad.map((u) => photo({ url_m: u })), good]))))?.url).toBe("https://farm5.staticflickr.com/1/2_x.jpg");
  });

  it("skips photos with an unknown licence or a suspicious owner/id", async () => {
    const list = [photo({ license: "0" }), photo({ license: "7" }), photo({ owner: "x/../y" }), photo({ id: "12/3" })];
    expect(await getFlickrPhoto(obs, ok(search(list)))).toBeNull();
  });

  it("prefers a photo whose title names the place over the most interesting one", async () => {
    const list = [photo({ id: "1", title: "Sunset" }), photo({ id: "2", title: "Griffith Observatory" })];
    expect((await getFlickrPhoto(obs, ok(search(list))))?.pageUrl).toMatch(/\/2$/);
  });

  it("treats stat != ok, HTTP errors, garbage and network failures as no photo", async () => {
    expect(await getFlickrPhoto(obs, ok({ stat: "fail", code: 100, message: "Invalid API Key (Key has invalid format)" }))).toBeNull();
    expect(await getFlickrPhoto(obs, vi.fn(async () => new Response("{}", { status: 500 })))).toBeNull();
    expect(await getFlickrPhoto(obs, vi.fn(async () => new Response("nope")))).toBeNull();
    expect(await getFlickrPhoto(obs, vi.fn().mockRejectedValue(new Error("offline")))).toBeNull();
    expect(await getFlickrPhoto(obs, ok({ stat: "ok", photos: {} }))).toBeNull();
  });

  it("counts photos within 250 m from photos.total (string or number), undefined on failure", async () => {
    const f = ok(search([photo()], "6170"));
    expect(await getFlickrPhotoCount(obs, f)).toBe(6170);
    const q = new URL((f.mock.calls[0] as unknown as [string])[0]);
    expect(q.searchParams.get("radius")).toBe("0.25");
    expect(q.searchParams.get("per_page")).toBe("1");
    expect(await getFlickrPhotoCount(obs, ok({ stat: "ok", photos: { total: 42, photo: [] } }))).toBe(42);
    expect(await getFlickrPhotoCount(obs, ok({ stat: "fail" }))).toBeUndefined();
    expect(await getFlickrPhotoCount(obs, ok({ stat: "ok", photos: { total: "abc" } }))).toBeUndefined();
    expect(await getFlickrPhotoCount(obs, vi.fn().mockRejectedValue(new Error("x")))).toBeUndefined();
  });

  it("skips Flickr (no request, no error) once the app-wide hourly budget is spent", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    try {
      const { prisma } = await import("../db");
      await prisma.rateLimitCounter.deleteMany();
      await prisma.rateLimitCounter.create({ data: { key: "flickr-app:all", count: 3000, resetAt: Date.now() + 3_600_000 } });
      const f = ok(search([photo()]));
      expect(await getFlickrPhoto(obs, f)).toBeNull();
      expect(f).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips Flickr too when the shared budget counter cannot be reached (fails closed)", async () => {
    vi.stubEnv("RATE_LIMIT_DISABLED", "0");
    const { prisma } = await import("../db");
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("db down"));
    try {
      const f = ok(search([photo()]));
      expect(await getFlickrPhoto(obs, f)).toBeNull();
      expect(f).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("Flickr monthly counter", () => {
  beforeEach(async () => {
    hourly.spent = false;
    await resetDb();
  });
  afterEach(() => {
    hourly.spent = false;
    vi.restoreAllMocks();
  });

  it("counts one use per successful hourly spend", async () => {
    expect(await flickrBudgetLeft()).toBe(true);
    expect(await flickrUsed()).toBe(1);
  });

  it("does not count when the hourly budget is spent", async () => {
    hourly.spent = true;
    expect(await flickrBudgetLeft()).toBe(false);
    expect(await flickrUsed()).toBe(0);
  });

  it("still returns true when the monthly store errors", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValue(new Error("down"));
    expect(await flickrBudgetLeft()).toBe(true);
    // The error path really ran: the monthly store was asked, and its failure did not block the call.
    expect(spy).toHaveBeenCalled();
  });
});

describe("Flickr hardening", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.FLICKR_API_KEY = "test-key";
  });
  afterEach(() => {
    delete process.env.FLICKR_API_KEY;
  });

  it.each([["constructor"], ["toString"], ["__proto__"], ["hasOwnProperty"], [["4"]], [[4]]])("refuses a photo whose licence is %j (F21-14)", async (license) => {
    expect(await getFlickrPhoto(obs, ok(search([photo({ license })])))).toBeNull();
  });

  it("accepts a listed licence sent as a number", async () => {
    expect((await getFlickrPhoto(obs, ok(search([photo({ license: 4 })]))))?.credit).toBe("Photo: Jane Doe via Flickr (CC BY 2.0)");
  });

  it("never follows a redirect on a call that carries the key (F21-16)", async () => {
    const f = ok(search([photo()]));
    await getFlickrPhoto(obs, f);
    await getFlickrPhotoCount(obs, f);
    expect(f.mock.calls.map((c) => (c as unknown as [string, RequestInit])[1].redirect)).toEqual(["error", "error"]);
  });
});
