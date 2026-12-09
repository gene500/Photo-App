"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { btnAccent, btnGhost, card } from "@/components/ui/styles";
import { api } from "@/lib/api-client";
import { collabError } from "@/lib/collab-errors";
import { focusFirst, softDisabled } from "@/lib/focus";
import type { MyInvitation } from "@/lib/types";

/** Email invitations addressed to this account, with Accept and Decline. Nothing is shown when there are none. */
export function InvitationsList({ invitations }: { invitations: MyInvitation[] }) {
  const router = useRouter();
  const headingId = useId();
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const inFlight = useRef(false);
  const listRef = useRef<HTMLUListElement>(null);
  const shown = invitations.filter((i) => !gone.has(i.id));
  // The list leaves with its last row: the live note stays on the page (rendered below) so the result is still read out.
  if (invitations.length === 0 && !note) return null;

  async function act(i: MyInvitation, kind: "accept" | "decline") {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(i.id);
    setError(null);
    setNote("");
    try {
      if (kind === "accept") {
        const { tripId } = await api.acceptInvite({ inviteId: i.id });
        router.push(`/trips/${tripId}`);
        return;
      }
      await api.declineInvite(i.id);
      const at = shown.findIndex((x) => x.id === i.id);
      const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>("li button:first-of-type") ?? []);
      setGone((g) => new Set(g).add(i.id));
      setNote(`Declined the invitation to ${i.tripName}.`);
      focusFirst(rows[at + 1], rows[at - 1], document.querySelector<HTMLElement>("main h1"));
      router.refresh();
    } catch (e) {
      setError(collabError(e, kind === "accept" ? "Couldn't accept the invitation" : "Couldn't decline the invitation"));
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  // The last row went: only the note stays, so the result is still read out.
  if (shown.length === 0) return <p role="status" className="sr-only">{note}</p>;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h2 id={headingId} className="text-lg font-semibold">Invitations</h2>
      <ErrorBanner message={error} onDismiss={() => setError(null)} />
      <ul ref={listRef} className="space-y-3">
        {shown.map((i) => (
          <li key={i.id} className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 ${card}`}>
            <span className="min-w-[10rem] flex-1 break-words">
              <span className="font-display block text-lg font-semibold">{i.tripName}</span>
              <span className="block text-sm text-muted">Invited by <bdi>{i.from.name}</bdi>, <bdi>{i.from.email}</bdi>{!i.from.emailVerified && <span> (email not verified)</span>}</span>
            </span>
            <span className="flex shrink-0 gap-2">
              <button type="button" aria-label={`Accept invitation to ${i.tripName}`} {...softDisabled(pending !== null)} onClick={pending ? undefined : () => void act(i, "accept")} className={btnAccent}>{pending === i.id ? "Working…" : "Accept"}</button>
              <button type="button" aria-label={`Decline invitation to ${i.tripName}`} {...softDisabled(pending !== null)} onClick={pending ? undefined : () => void act(i, "decline")} className={btnGhost}>Decline</button>
            </span>
          </li>
        ))}
      </ul>
      <p role="status" className="sr-only">{note}</p>
    </section>
  );
}
