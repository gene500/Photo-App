import type { Metadata } from "next";
import Link from "next/link";
import { card } from "@/components/ui/styles";

// Where the address bar lands after an invite page hides its link token (a reload or Back button ends up here).
export const metadata: Metadata = { title: "Join a trip · Photo Op Planner", robots: { index: false, follow: false }, referrer: "no-referrer" };

export default function InviteLandingPage() {
  return (
    <main className="mx-auto max-w-md p-4">
      <div className={`space-y-3 p-5 ${card}`}>
        <h1 className="text-lg font-semibold">Open your invitation link again</h1>
        <p className="text-sm text-muted">For your privacy this page hides the invitation link once it has loaded. To join a trip, open the link you were sent again.</p>
        <p className="text-sm"><Link href="/trips" className="underline">Go to my trips</Link></p>
      </div>
    </main>
  );
}
