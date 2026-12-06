import { ApiError } from "./api-client";

/** A plain-words message for a failed trip-sharing request: the server's own words for 403, 409 and 429, and one fixed sentence for 404 (it never says why). */
export function collabError(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    if (e.status === 404) return "That trip or invitation is no longer available. It may have been removed, used up or have expired.";
    if (e.status === 403) return e.message && !/^Request failed/.test(e.message) ? e.message : "Only the trip's owner can do this.";
    if (e.status === 409 || e.status === 429) return e.message;
    return e.message || fallback;
  }
  return e instanceof Error && e.message ? e.message : fallback;
}
