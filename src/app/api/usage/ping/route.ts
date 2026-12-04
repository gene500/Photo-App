import { z } from "zod";
import { claimSignedMapLoad, recordUsage, spendAnonymousStaticImage, spendBudget, spendSignedStaticImage } from "@/server/budget";
import type { BudgetProduct } from "@/server/budget-config";
import { handle, HttpError, readJson } from "@/server/http";
import { clientIp } from "@/server/rate-limit";
import { enforceSharedLimit, hitShared } from "@/server/shared-limit";
import { isOwnerUserKey, verifyUsagePass } from "@/server/usage-pass";

const bodySchema = z.object({ kind: z.enum(["map-load", "static-map"]), pass: z.string().max(200).optional() });

const PRODUCT: Record<z.infer<typeof bodySchema>["kind"], BudgetProduct> = {
  "map-load": "mapbox-map-load",
  "static-map": "mapbox-static-image",
};

/**
 * Counts browser-side Mapbox loads (a map start, a Static Images request), which the server cannot see otherwise.
 * Public on purpose: shared trip pages load a map without a sign-in. Guarded by same-origin (in `handle`), the kind
 * check, a signed pass that the trip pages mint (see usage-pass.ts; refused with 403 when missing, forged or expired),
 * and limits: per address per minute, per address per day, per pass (5 for a share-page pass, 40 signed-in), per share link per
 * day (30 static images). A refused caller gets 429 with Retry-After. A share link's 100 map loads a day are counted but never
 * refused here: a load past them has already happened, so it still goes on the anonymous row. The share page reads that count.
 *
 * A static image is asked for before it is fetched, so it can be refused: through its signed-in passes an account gets 20 a
 * day and 300 a month, and an address (IPv6 as its /48) 1,000 a month, taken from the month's budget and both monthly counts
 * together or from none (the owner is exempt from all three). Requests through share-page passes together may use only 40% of
 * the month's budget.
 *
 * What a map load adds to the signed-in counter (the only one that can switch every map off) is capped, because accounts are
 * free: each account adds at most 30 a day (past that its loads are counted on the anonymous row, not refused), 150 a month,
 * and each address (IPv6 as its /48) 500 a month; the excess goes to the anonymous row, which can reach shared-off but never
 * all-off. The app owner (OWNER_USER_ID, compared as the same keyed code) is exempt from all three. An account's age is
 * not known to the route (the pass carries no account data beyond a one-way code), so no age rule is applied.
 */
export const POST = handle(async (req: Request) => {
  const { kind, pass } = bodySchema.parse(await readJson(req, 1024));
  const checked = verifyUsagePass(pass);
  if (!checked.ok) throw new HttpError(403, "Forbidden");
  const address = clientIp(req.headers);
  await enforceSharedLimit("usage-ping", address);
  await enforceSharedLimit("usage-ping-day", address);
  // Anyone can get an anonymous (share page) pass, so those get a handful of pings each and a daily cap per share link.
  if (checked.signedIn) {
    await enforceSharedLimit("usage-ping-pass", checked.id);
  } else {
    await enforceSharedLimit("usage-ping-pass-anon", checked.id);
    if (checked.tokenKey) {
      // A map load has happened whatever the link's count says, so it is counted and never refused.
      if (kind === "map-load") await hitShared("usage-ping-token-day", checked.tokenKey);
      else await enforceSharedLimit("usage-ping-token-static-day", checked.tokenKey);
    }
  }
  // A map load has already happened in the browser, so it is only counted, never refused (past the cap too, so the 95% state is
  // reachable). Only loads that pass the account and address caps count as signed-in; the rest go to the anonymous row.
  if (kind === "map-load") {
    let signed = checked.signedIn;
    if (signed && checked.userKey && !isOwnerUserKey(checked.userKey)) {
      const day = await hitShared("usage-ping-user-day", checked.userKey);
      signed = day.ok && (await claimSignedMapLoad(checked.userKey, address));
    }
    await recordUsage(PRODUCT[kind], 1, Date.now(), { anonymous: !signed });
  } else if (checked.signedIn) {
    if (checked.userKey && !isOwnerUserKey(checked.userKey)) {
      await enforceSharedLimit("usage-ping-user-static-day", checked.userKey);
      await spendSignedStaticImage(checked.userKey, address);
    } else await spendBudget(PRODUCT[kind], 1);
  } else await spendAnonymousStaticImage();
  return new Response(null, { status: 204 });
});
