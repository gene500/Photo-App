import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { SharedTripView } from "@/components/share/SharedTripView";
import type { RouteResult } from "@/lib/types";
import { enforceLimit } from "@/server/rate-limit";
import { routePoints } from "@/lib/route-points";
import { getDirections } from "@/server/external/mapbox";
import { linkMapStatus, loadSharedTrip } from "@/server/share";
import { issueSharePass } from "@/server/usage-pass";

// A revoked link must stop working immediately, so this page is never cached or prerendered.
export const dynamic = "force-dynamic";

// Page and metadata both need the trip; React.cache makes that one query per request.
const loadShared = cache(loadSharedTrip);
const load = async (token: string) => (await loadShared(token))?.trip ?? null;

const PRIVATE: Pick<Metadata, "robots" | "referrer"> = {
  robots: { index: false, follow: false },
  // The token lives in the URL, so never leak it to third parties (map tiles, links) via Referer.
  referrer: "no-referrer",
};

export async function generateMetadata({ params }: PageProps<"/s/[token]">): Promise<Metadata> {
  const { token } = await params;
  const trip = await load(token);
  return { ...PRIVATE, title: trip ? `${trip.name} · Photo Op Planner` : "Not found" };
}

/**
 * The real driving route, fetched here because the directions API needs a login. An uncached lookup is charged to the owner's
 * monthly directions share, and to no address (a visitor's request is not the owner's). Null (straight line) on any
 * failure, a used-up share included.
 */
async function routeFor(token: string, ownerId: string, stops: { lng: number; lat: number; access?: { lat: number; lng: number } | null }[]): Promise<RouteResult | null> {
  if (stops.length < 2) return null;
  try {
    enforceLimit("directions", `share:${token}`);
    enforceLimit("share-directions", ownerId); // one account's many links share one budget
    return await getDirections(routePoints(stops), undefined, { payer: { userId: ownerId, address: null } });
  } catch {
    return null;
  }
}

/** Public, login-free, read-only view of a shared trip. */
export default async function SharedTripPage({ params }: PageProps<"/s/[token]">) {
  const { token } = await params;
  const shared = await loadShared(token);
  if (!shared) notFound();
  // Anyone can open this page, so when the month's map loads run high it starts no interactive map (the stop list stays).
  const [{ liveMap }, route] = await Promise.all([linkMapStatus(token), routeFor(token, shared.ownerId, shared.trip.stops)]);
  return <SharedTripView trip={shared.trip} route={route} mapAllowed={liveMap} usagePass={issueSharePass(token)} />;
}
