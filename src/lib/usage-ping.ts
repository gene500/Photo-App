export type UsagePingKind = "map-load" | "static-map";

/** How long a caller waits for the ping, like the limit on the map image fetch that follows it. */
const PING_WAIT_MS = 8_000;

/**
 * Tells the server a browser-side Mapbox load is about to happen so it counts against the monthly budget.
 * False only when the server refused with 429 (the budget is spent, or this pass, account or address hit its ping limit); a network failure, other error or no answer in time never blocks the caller.
 * 503 (store outage), 400 and 403 (no valid pass, e.g. a page left open past the pass's 12 hours) count as true on purpose: an outage lets the image load go uncounted rather than blocked.
 */
export async function sendUsagePing(kind: UsagePingKind): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The request is left running when the wait ends, so a slow server still counts it.
  const waited = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), PING_WAIT_MS); });
  try {
    return await Promise.race([postPing(kind), waited]);
  } finally {
    clearTimeout(timer);
  }
}

/** The signed pass the server put on this page (see UsagePass); absent on a page without one. */
function pagePass(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.querySelector<HTMLElement>("[data-usage-pass]")?.dataset.usagePass || undefined;
}

async function postPing(kind: UsagePingKind): Promise<boolean> {
  try {
    const res = await fetch("/api/usage/ping", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, pass: pagePass() }),
      keepalive: true,
    });
    return res.status !== 429;
  } catch {
    return true;
  }
}
