"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { btnPrimary, card } from "@/components/ui/styles";
import { ApiError, api } from "@/lib/api-client";
import { softDisabled } from "@/lib/focus";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** One message for every way an invitation can fail to apply, so nothing is learned about the trip or why. */
export const INVITE_NOT_VALID = "This invitation can't be used. Ask the person who invited you to send a new one.";

/** "Join this trip": sends the link's token in a POST (never in a URL the app requests) and opens the trip. */
export function InviteAccept({ token: linkToken }: { token: string }) {
  const router = useRouter();
  // The token lives in state only: once the page has loaded it is taken out of the address bar (and so out of the history entry, autocomplete and a copied address).
  const [token] = useState(linkToken);
  useEffect(() => {
    window.history.replaceState(null, "", "/invite");
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(TOKEN_RE.test(token) ? null : INVITE_NOT_VALID);
  const inFlight = useRef(false);

  async function join() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const { tripId } = await api.acceptInvite({ token });
      router.replace(`/trips/${tripId}`);
    } catch (e) {
      // 404 is the server's single "not valid" answer; 409 (trip full), 429 and the rest are safe to say as they are.
      setError(e instanceof ApiError && e.status === 404 ? INVITE_NOT_VALID : e instanceof Error ? e.message : "Couldn't join the trip. Try again.");
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto max-w-md px-4 py-12 outline-none">
      <div className={`space-y-4 p-5 ${card}`}>
        <h1 className="text-xl font-semibold">Join this trip</h1>
        {!error || TOKEN_RE.test(token) ? (
          <>
            <p className="text-sm text-muted">You have been invited to plan a trip together. Once you join, you can see and edit its stops, and the other people on the trip can see your name and email address.</p>
            <button type="button" {...softDisabled(busy)} onClick={busy ? undefined : () => void join()} className={btnPrimary}>{busy ? "Joining…" : "Join this trip"}</button>
          </>
        ) : null}
        <div aria-live="polite">
          {error && (
            <div role="alert" className="space-y-2 rounded-xl bg-danger-soft px-3 py-2 text-sm text-danger">
              <p>{error}</p>
            </div>
          )}
        </div>
        {error && <p className="text-sm"><Link href="/trips" className="underline">Go to your trips</Link></p>}
      </div>
    </main>
  );
}
