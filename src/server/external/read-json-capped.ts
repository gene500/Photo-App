/**
 * Reads an upstream JSON answer with a size limit. Every provider call here has a time limit, but `res.json()` would still
 * buffer whatever a misbehaving or hijacked upstream (or a mistyped OVERPASS_URL) sends before that time runs out.
 * Throws a plain Error, so each caller's existing failure path (return null, cache the failure briefly) runs unchanged.
 */
export const JSON_CAPS = {
  /** Weather, NPS, Mapbox directions and geocoding, OSM opening hours. */
  small: 2 * 1024 * 1024,
  /** Wikipedia, Commons, Flickr and Wikimedia photo lookups. */
  photo: 1024 * 1024,
  /** Overpass corridor and area queries: dense places return many elements. */
  overpass: 20 * 1024 * 1024,
} as const;

const tooLarge = () => new Error("Upstream response too large");

export async function readJsonCapped(res: Response, maxBytes: number = JSON_CAPS.small): Promise<unknown> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}
