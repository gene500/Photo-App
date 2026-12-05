import { haversineMeters } from "@/lib/geo";
import { clampText } from "@/lib/text";
import type { PlacePhoto } from "@/lib/types";
import { nameScore } from "./photo-match";
import { allowedHttpsUrl, photoHeaders, PHOTO_TIMEOUT_MS, PHOTO_TITLE_MAX, type PlaceQuery } from "./photo-http";
import { JSON_CAPS, readJsonCapped } from "./read-json-capped";

const API = "https://en.wikipedia.org/w/api.php";
const SEARCH_RADIUS_M = 1500;
/** Without a name match, only a photo this close is plausibly the same place. */
const NEAREST_MAX_M = 300;
/** Wikipedia thumbnails are served from these hosts; nothing else is ever passed to the client. */
export const WIKIMEDIA_IMAGE_HOSTS = ["upload.wikimedia.org", "thumb.wikimedia.org"] as const;

type Page = { title?: string; fullurl?: string; thumbnail?: { source?: string }; coordinates?: { lat?: number; lon?: number; dist?: number }[] };
type Candidate = { title: string; dist: number; thumb: string; pageUrl: string };

const safeImageUrl = (raw: unknown) => allowedHttpsUrl(raw, { hosts: WIKIMEDIA_IMAGE_HOSTS });

const safePageUrl = (raw: unknown, title: string) =>
  allowedHttpsUrl(raw, { hosts: ["en.wikipedia.org"] }) ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;

/** The articles near the place with their thumbnail, address and distance, in one request. */
async function nearbyPages(place: PlaceQuery, fetchImpl: typeof fetch): Promise<Page[]> {
  const here = `${place.lat}|${place.lng}`;
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    generator: "geosearch",
    ggscoord: here,
    ggsradius: String(SEARCH_RADIUS_M),
    ggslimit: "10",
    prop: "coordinates|pageimages|info",
    colimit: "max",
    codistancefrompoint: here,
    pilimit: "max",
    piprop: "thumbnail",
    pithumbsize: "480",
    inprop: "url",
  });
  const res = await fetchImpl(`${API}?${params}`, { headers: photoHeaders(), signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS), redirect: "error" });
  if (!res.ok) return [];
  const json = (await readJsonCapped(res, JSON_CAPS.photo)) as { query?: { pages?: Record<string, Page> } } | null;
  return Object.values(json?.query?.pages ?? {});
}

function distanceTo(place: PlaceQuery, page: Page): number {
  const c = page.coordinates?.[0];
  if (typeof c?.dist === "number") return c.dist;
  return typeof c?.lat === "number" && typeof c.lon === "number" ? haversineMeters(place, { lat: c.lat, lng: c.lon }) : Infinity;
}

/**
 * Wikipedia photo provider (last resort): the article whose title shares the place's distinctive words,
 * else the nearest article within 300 m. Photos are decorative, so every failure resolves to null.
 */
export async function getWikipediaPhoto(place: PlaceQuery, fetchImpl: typeof fetch = fetch): Promise<PlacePhoto | null> {
  try {
    const candidates: Candidate[] = [];
    for (const page of await nearbyPages(place, fetchImpl)) {
      const thumb = safeImageUrl(page.thumbnail?.source);
      if (!thumb || !page.title) continue;
      const title = clampText(page.title, PHOTO_TITLE_MAX);
      candidates.push({ title, dist: distanceTo(place, page), thumb, pageUrl: safePageUrl(page.fullurl, title) });
    }

    const named = candidates
      .map((c) => ({ c, score: nameScore(place.name, c.title) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.c.dist - b.c.dist)[0]?.c;
    const best = named ?? candidates.filter((c) => c.dist <= NEAREST_MAX_M).sort((a, b) => a.dist - b.dist)[0];
    return best ? { url: best.thumb, title: best.title, pageUrl: best.pageUrl, credit: "Photo: Wikipedia" } : null;
  } catch {
    return null;
  }
}
