import { JSON_CAPS, readJsonCapped } from "../external/read-json-capped";
import { providerCallAllowed, refusalFor, type Refusal } from "../provider-limits";

/** D4 */
const OVERPASS_TIMEOUT_MS = 28_000;
const OVERPASS_RETRY_DELAY_MS = 1_000;

export class OverpassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverpassError";
  }
}

/** The app's ceiling or the account's share of it refused the search; nothing was asked. */
export class OverpassLimitError extends OverpassError {
  constructor(readonly refusal: Refusal | undefined) {
    super("Overpass is over the app's daily limit");
    this.name = "OverpassLimitError";
  }
}

/** The query is too big (out of memory, over `maxsize`) for two different mirrors in a row, so asking more cannot help. Only thrown when the caller sets `stopOnHeavy`. */
export class OverpassTooHeavyError extends OverpassError {
  constructor(message: string) {
    super(message);
    this.name = "OverpassTooHeavyError";
  }
}

type Deps = {
  /** An out-of-memory / over-size remark is not retried on every mirror: ONE other mirror is asked, and only if it also says too heavy does the call fail with `OverpassTooHeavyError`. If that mirror answers, its answer is used; if it fails, the call fails with a plain `OverpassError` (so the caller treats it as a failure, not a verdict). */
  stopOnHeavy?: boolean;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Delay before the next mirror is also asked; Infinity means strictly one after another. */
  hedgeMs?: number;
  /** Aborted when nobody wants the answer any more: mirrors in flight are dropped and no further one is asked. */
  signal?: AbortSignal;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Public Overpass instances, tried in turn: one busy or rate-limiting a shared host (as Vercel's are) shouldn't fail the search. */
export const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

function overpassUrls(): string[] {
  return process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : OVERPASS_ENDPOINTS;
}

/** How long a mirror gets before the next one is also started (the first answer wins). */
const OVERPASS_HEDGE_MS = 1_500;

class FatalOverpassError extends OverpassError {}
class FatalHeavyError extends OverpassTooHeavyError {
  constructor(message: string, readonly url: string) {
    super(message);
  }
}
const HEAVY_REMARK = /out of memory|exceeded the maximum size|maxsize/i;

/**
 * Asks the mirrors for the same query, starting the next one when the previous has failed (network error, timeout, 429,
 * 5xx, or a runtime-error remark) or has not answered within `hedgeMs`; the first good answer wins and the others are
 * abandoned. A slow-but-working main server therefore still answers, while a stalled one costs ~1.5 s, not its full
 * timeout. If every mirror fails, waits a second and gives the first one more go. A 4xx other than 429 (a bad query)
 * fails immediately.
 */
export async function fetchOverpass(query: string, deps: Deps = {}): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.timeoutMs ?? OVERPASS_TIMEOUT_MS;
  const hedgeMs = deps.hedgeMs ?? OVERPASS_HEDGE_MS;
  const urls = overpassUrls();
  const body = new URLSearchParams({ data: query }).toString();
  const cancelled = () => new FatalOverpassError("Overpass search was cancelled");

  async function ask(url: string, signal: AbortSignal): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "road-trip-photo-planner/0.1" },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: "error",
      });
    } catch (e) {
      throw new OverpassError(e instanceof Error ? e.message : String(e));
    }
    if (!res.ok) {
      const err = new OverpassError(`Overpass responded ${res.status}`);
      throw res.status !== 429 && res.status < 500 ? new FatalOverpassError(err.message) : err;
    }
    let json: unknown;
    try {
      json = await readJsonCapped(res, JSON_CAPS.overpass);
    } catch (e) {
      throw new OverpassError(e instanceof Error ? e.message : String(e));
    }
    // Overpass reports a query that timed out or ran out of memory as a 200 with a remark and empty or partial elements.
    const remark = (json as { remark?: unknown } | null)?.remark;
    if (typeof remark === "string" && /runtime error/i.test(remark)) {
      if (deps.stopOnHeavy && HEAVY_REMARK.test(remark)) throw new FatalHeavyError(`Overpass: ${remark}`, url);
      throw new OverpassError(`Overpass: ${remark}`);
    }
    // A 200 that is not an element list is a broken answer, not "no places here": do not let it be cached as empty.
    if (!Array.isArray((json as { elements?: unknown } | null)?.elements)) throw new OverpassError("Overpass returned an unexpected response");
    return json;
  }

  function race(list: string[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (deps.signal?.aborted) return reject(cancelled());
      const abort = new AbortController();
      let launched = 0;
      let failed = 0;
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastError = "Overpass request failed";
      const giveUp = () => finish(() => reject(cancelled()));
      const finish = (fn: () => void) => {
        finished = true;
        deps.signal?.removeEventListener("abort", giveUp);
        clearTimeout(timer);
        abort.abort(); // abandon the slower mirrors
        fn();
      };
      const launch = () => {
        if (finished || launched >= list.length) return;
        const url = list[launched++];
        clearTimeout(timer);
        if (launched < list.length && Number.isFinite(hedgeMs)) timer = setTimeout(launch, hedgeMs);
        ask(url, abort.signal).then(
          (json) => finished || finish(() => resolve(json)),
          (e: unknown) => {
            if (finished) return;
            lastError = e instanceof Error ? e.message : String(e);
            if (e instanceof FatalOverpassError || e instanceof FatalHeavyError) return finish(() => reject(e));
            if (++failed === list.length) return finish(() => reject(new OverpassError(lastError)));
            launch(); // a failure doesn't wait for the hedge timer
          },
        );
      };
      deps.signal?.addEventListener("abort", giveUp, { once: true });
      launch();
    });
  }

  if (deps.signal?.aborted) throw cancelled();
  // Once per search, not per mirror or retry.
  if (!(await providerCallAllowed("overpass-app"))) throw new OverpassLimitError(refusalFor("overpass-app"));

  try {
    return await race(urls);
  } catch (e) {
    if (e instanceof FatalHeavyError) {
      // One mirror running out of memory may just be an overloaded mirror: a second one must agree before the query counts as too heavy.
      // Ask a mirror that did not say heavy (with hedging, the one that did is not always the first).
      const rest = urls.filter((u) => u !== e.url);
      const others = rest.length > 0 ? rest : urls;
      try {
        return await race(others);
      } catch (e2) {
        if (e2 instanceof FatalHeavyError) throw e2;
        throw new OverpassError(e2 instanceof Error ? e2.message : String(e2));
      }
    }
    if (e instanceof FatalOverpassError) throw e;
  }
  await sleep(OVERPASS_RETRY_DELAY_MS);
  return race([urls[0]]);
}
