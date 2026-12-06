import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { RefreshWhenStale } from "@/components/RefreshWhenStale";
import { NewTripForm } from "@/components/trips/NewTripForm";
import { TripMapBackdrop } from "@/components/trips/TripMapBackdrop";
import { InvitationsList } from "@/components/trips/InvitationsList";
import { TripList } from "@/components/trips/TripList";
import { loginUrl } from "@/lib/safe-callback";
import { listMyInvitations } from "@/server/invites";
import { getCurrentUserId } from "@/server/session";
import { listTrips } from "@/server/trips";

export const metadata: Metadata = { title: "Your trips · Photo Op Planner" };

const renderStamp = () => Date.now();

export default async function TripsPage() {
  const userId = await getCurrentUserId();
  if (!userId) redirect(loginUrl("/trips"));
  const [trips, invitations] = await Promise.all([listTrips(userId), listMyInvitations(userId)]);
  const renderedAt = renderStamp();
  return (
    <div className="relative isolate flex-1 overflow-hidden">
      <RefreshWhenStale renderedAt={renderedAt} />
      <TripMapBackdrop />
      <main id="main-content" tabIndex={-1} className="outline-none mx-auto max-w-2xl space-y-8 px-4 py-10">
        <h1 tabIndex={-1} className="text-2xl font-semibold outline-none">Your trips</h1>
        <InvitationsList invitations={invitations} />
        <TripList trips={trips} renderedAt={renderedAt} />
        <NewTripForm />
      </main>
    </div>
  );
}
