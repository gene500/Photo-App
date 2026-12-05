import { describe, expect, it, vi } from "vitest";
import { getWikipediaPhoto as getPlacePhoto } from "./wikimedia";

// Shapes below were captured from the live English Wikipedia API (Griffith Observatory, 34.1184,-118.3004).
const thumb = (name: string) => `https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4b/${name}/500px-${name}?utm_source=en.wikipedia.org&utm_campaign=api&utm_content=thumbnail`;
const geosearch = {
  batchcomplete: "",
  query: {
    geosearch: [
      { pageid: 645747, ns: 0, title: "Griffith Observatory", lat: 34.11833333333333, lon: -118.30033333333333, dist: 9.6, primary: "" },
      { pageid: 22660145, ns: 0, title: "Rancho Los Feliz", lat: 34.12, lon: -118.3, dist: 181.7, primary: "" },
      { pageid: 2297459, ns: 0, title: "Roosevelt Municipal Golf Course", lat: 34.118976, lon: -118.293799, dist: 611, primary: "" },
    ],
  },
};
const page = (pageid: number, title: string, source?: string) => ({
  pageid, ns: 0, title, contentmodel: "wikitext", pagelanguage: "en",
  ...(source ? { thumbnail: { source, width: 480, height: 233 } } : {}),
  fullurl: `https://en.wikipedia.org/wiki/${title.replace(/ /g, "_")}`,
});
const pageimages = (pages: ReturnType<typeof page>[]) => ({
  batchcomplete: "",
  query: { pages: Object.fromEntries(pages.map((p) => [String(p.pageid), p])) },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Hit = { pageid: number; title: string; dist: number };
/** The generator=geosearch answer for these hits: each page carries its pageimages data and its distance from the searched point. */
function fakeFetch(geo: { query: { geosearch: Hit[] } }, pages: { query?: { pages: Record<string, object> } }) {
  const found = geo.query.geosearch.map((h) => [String(h.pageid), { pageid: h.pageid, title: h.title, ...pages.query?.pages[String(h.pageid)], coordinates: [{ lat: 0, lon: 0, dist: h.dist, primary: "" }] }]);
  return vi.fn<typeof fetch>(async () => json({ batchcomplete: "", ...(found.length ? { query: { pages: Object.fromEntries(found) } } : {}) }));
}

describe("getPlacePhoto", () => {
  const observatory = { name: "Griffith Observatory", lat: 34.1184, lng: -118.3004 };
  const allPages = pageimages([
    page(645747, "Griffith Observatory", thumb("Griffith_observatory_2006.jpg")),
    page(22660145, "Rancho Los Feliz", thumb("Feliz.jpg")),
    page(2297459, "Roosevelt Municipal Golf Course"),
  ]);

  it("picks the article whose title matches the place name", async () => {
    const fetchImpl = fakeFetch(geosearch, allPages);
    const photo = await getPlacePhoto(observatory, fetchImpl);
    expect(photo).toEqual({
      url: thumb("Griffith_observatory_2006.jpg"),
      title: "Griffith Observatory",
      pageUrl: "https://en.wikipedia.org/wiki/Griffith_Observatory",
      credit: "Photo: Wikipedia",
    });
  });

  it("asks once, with geosearch as the generator and a descriptive User-Agent", async () => {
    const fetchImpl = fakeFetch(geosearch, allPages);
    await getPlacePhoto(observatory, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("https://en.wikipedia.org/w/api.php?");
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({
      action: "query", generator: "geosearch", ggscoord: "34.1184|-118.3004", ggsradius: "1500", ggslimit: "10",
      prop: "coordinates|pageimages|info", colimit: "max", codistancefrompoint: "34.1184|-118.3004", pilimit: "max", piprop: "thumbnail", pithumbsize: "480", inprop: "url",
    });
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("RoadTripPhotoPlanner/1.0 (https://photo-app-pi2o.vercel.app)");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("takes the nearest article, not the one with the lowest page id", async () => {
    const geo = { query: { geosearch: [{ pageid: 9, title: "Near", dist: 20 }, { pageid: 1, title: "Far", dist: 250 }] } };
    const pages = pageimages([page(1, "Far", thumb("far.jpg")), page(9, "Near", thumb("near.jpg"))]);
    expect((await getPlacePhoto({ name: "Peak", lat: 37.7, lng: -119.5 }, fakeFetch(geo, pages)))?.title).toBe("Near");
  });

  it("works the distance out from the page's coordinates when none is given", async () => {
    const body = { query: { pages: { "1": { ...page(1, "Near", thumb("near.jpg")), coordinates: [{ lat: 37.7001, lon: -119.5 }] }, "2": { ...page(2, "Nowhere", thumb("x.jpg")) } } } };
    expect((await getPlacePhoto({ name: "Peak", lat: 37.7, lng: -119.5 }, vi.fn(async () => json(body))))?.title).toBe("Near");
  });

  it("prefers a name match over a nearer article", async () => {
    const geo = { query: { geosearch: [{ pageid: 1, title: "Rancho Los Feliz", dist: 5 }, { pageid: 2, title: "Half Dome", dist: 900 }] } };
    const pages = pageimages([page(1, "Rancho Los Feliz", thumb("a.jpg")), page(2, "Half Dome", thumb("b.jpg"))]);
    const photo = await getPlacePhoto({ name: "Half Dome", lat: 37.7, lng: -119.5 }, fakeFetch(geo, pages));
    expect(photo?.title).toBe("Half Dome");
  });

  it("does not treat Eagle Peak as Eagle Rock", async () => {
    const geo = { query: { geosearch: [{ pageid: 1, title: "Eagle Rock", dist: 900 }] } };
    const photo = await getPlacePhoto({ name: "Eagle Peak", lat: 37.7, lng: -119.5 }, fakeFetch(geo, pageimages([page(1, "Eagle Rock", thumb("a.jpg"))])));
    expect(photo).toBeNull();
  });

  it("ignores generic default names and falls back to the nearest photo within 300 m", async () => {
    const photo = await getPlacePhoto({ name: "Viewpoint", lat: 34.1184, lng: -118.3004 }, fakeFetch(geosearch, allPages));
    expect(photo?.title).toBe("Griffith Observatory");
  });

  it("returns null when the only photos are too far away to be the same place", async () => {
    const geo = { query: { geosearch: [{ pageid: 2, title: "Mount Broderick", dist: 1391.1 }] } };
    const pages = pageimages([page(2, "Mount Broderick", thumb("b.jpg"))]);
    expect(await getPlacePhoto({ name: "Peak", lat: 37.7, lng: -119.5 }, fakeFetch(geo, pages))).toBeNull();
  });

  it("returns null when nothing nearby, nothing has a thumbnail, or the name matches an article without one", async () => {
    expect(await getPlacePhoto(observatory, fakeFetch({ query: { geosearch: [] } }, {}))).toBeNull();
    const bare = pageimages([page(645747, "Griffith Observatory"), page(22660145, "Rancho Los Feliz"), page(2297459, "Roosevelt Municipal Golf Course")]);
    expect(await getPlacePhoto(observatory, fakeFetch(geosearch, bare))).toBeNull();
  });

  it("rejects thumbnails that are not https on a Wikimedia image host", async () => {
    const geo = { query: { geosearch: [{ pageid: 1, title: "Griffith Observatory", dist: 3 }] } };
    for (const bad of ["http://upload.wikimedia.org/a.jpg", "https://evil.example.com/a.jpg", "javascript:alert(1)", "https://upload.wikimedia.org.evil.com/a.jpg"]) {
      expect(await getPlacePhoto(observatory, fakeFetch(geo, pageimages([page(1, "Griffith Observatory", bad)])))).toBeNull();
    }
    const ok = await getPlacePhoto(observatory, fakeFetch(geo, pageimages([page(1, "Griffith Observatory", "https://upload.wikimedia.org/wikipedia/commons/a.jpg")])));
    expect(ok?.url).toBe("https://upload.wikimedia.org/wikipedia/commons/a.jpg");
  });

  it("falls back to a canonical article url when fullurl is missing or foreign", async () => {
    const geo = { query: { geosearch: [{ pageid: 1, title: "Half Dome", dist: 3 }] } };
    const p = { ...page(1, "Half Dome", thumb("b.jpg")), fullurl: "https://evil.example.com/x" };
    const photo = await getPlacePhoto({ name: "Half Dome", lat: 1, lng: 2 }, fakeFetch(geo, pageimages([p])));
    expect(photo?.pageUrl).toBe("https://en.wikipedia.org/wiki/Half_Dome");
  });

  it("never throws: network errors, bad statuses and garbage bodies all give null", async () => {
    expect(await getPlacePhoto(observatory, vi.fn().mockRejectedValue(new Error("offline")))).toBeNull();
    expect(await getPlacePhoto(observatory, vi.fn(async () => json({}, 500)))).toBeNull();
    expect(await getPlacePhoto(observatory, vi.fn(async () => new Response("<html>", { status: 200 })))).toBeNull();
    expect(await getPlacePhoto(observatory, vi.fn(async () => json({ error: { code: "invalid-coord" } })))).toBeNull();
  });
});

describe("Wikipedia photo with unexpected upstream text (F21-15)", () => {
  const observatory = { name: "Griffith Observatory", lat: 34.1184, lng: -118.3004 };
  const answer = (title: string, fullurl: string) => fakeFetch(geosearch, pageimages([{ ...page(645747, title, thumb("a.jpg")), fullurl }]));

  it("cuts a very long article title to 300 characters", async () => {
    const photo = await getPlacePhoto(observatory, answer(`Griffith Observatory ${"a".repeat(5000)}`, `https://en.wikipedia.org/wiki/${"a".repeat(5000)}`));
    expect(photo?.title).toHaveLength(300);
    expect(photo!.pageUrl.length).toBeLessThanOrEqual(4096);
    expect(photo!.pageUrl.startsWith("https://en.wikipedia.org/wiki/Griffith_Observatory")).toBe(true);
  });

  it.each(["https://u@en.wikipedia.org/x", "https://u:p@en.wikipedia.org/x", "https://en.wikipedia.org:8443/x"])("does not hand on the page address %s", async (fullurl) => {
    expect((await getPlacePhoto(observatory, answer("Griffith Observatory", fullurl)))?.pageUrl).toBe("https://en.wikipedia.org/wiki/Griffith_Observatory");
  });
});
