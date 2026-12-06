"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { isKnownFresh } from "@/components/RefreshWhenStale";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { ApiError, api } from "@/lib/api-client";
import { pruneTripCopies, removeTripCopy } from "@/lib/offline-store";
import { focusFirst, softDisabled } from "@/lib/focus";
import type { TripSummary } from "@/lib/types";

export function TripList({ trips, renderedAt }: { trips: TripSummary[]; /** The page render this list came from; copies are pruned only when it is known to be current. Omitted: always current. */ renderedAt?: number }) {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const [deletedNote, setDeletedNote] = useState("");
  // A second click while a delete is in flight must not send another request (or show another confirm).
  const inFlight = useRef(new Set<string>());
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(new Set());
  // Each row's link, so focus can move to a neighbour when its row is deleted.
  const listRef = useRef<HTMLUListElement>(null);
  const markDeleting = () => setDeleting(new Set(inFlight.current));

  // Offline copies of trips that no longer exist (deleted here or elsewhere) must not stay readable.
  const idsKey = trips.map((t) => t.id).join(",");
  // Only on a render known to be fresh: Back first shows a cached list that lacks trips made since, and pruning by it would delete their copies.
  useEffect(() => {
    if (renderedAt !== undefined && !isKnownFresh(renderedAt)) return;
    pruneTripCopies(idsKey ? idsKey.split(",") : []);
  }, [idsKey, renderedAt]);

  async function remove(trip: TripSummary) {
    if (inFlight.current.has(trip.id)) return;
    if (!(await confirm({ title: "Delete trip?", message: `Delete "${trip.name}"? This cannot be undone.`, confirmLabel: "Delete" }))) return;
    if (inFlight.current.has(trip.id)) return;
    inFlight.current.add(trip.id);
    markDeleting();
    try {
      try {
        await api.deleteTrip(trip.id);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e; // already deleted elsewhere: same end result
      }
      removeTripCopy(trip.id);
      try { window.localStorage.removeItem(`autoFirstStop:${trip.id}`); } catch { /* storage unavailable */ }
      // The row is about to go: keep keyboard focus on the next row, else the previous one, else the page heading.
      const at = trips.findIndex((t) => t.id === trip.id);
      const near = [trips[at + 1], trips[at - 1]].map((t) => (t ? listRef.current?.querySelector<HTMLElement>(`[data-trip-link="${t.id}"]`) : null));
      focusFirst(...near, document.querySelector<HTMLElement>("main h1"));
      setDeletedNote(`Deleted ${trip.name}.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't delete the trip");
    } finally {
      inFlight.current.delete(trip.id);
      markDeleting();
    }
  }

  return (
    <div>
      {/* Stays on the page when the last trip goes, so the deletion is still read out. */}
      <p role="status" className="sr-only">{deletedNote}</p>
      {trips.length === 0 ? (
        <p className="rounded-2xl bg-surface px-4 py-5 text-center text-muted shadow-sm ring-1 ring-border">No trips yet. Create one below.</p>
      ) : (
        <div className="space-y-3">
          <ErrorBanner message={error} onDismiss={() => setError(null)} />
          <p className="text-xs text-muted">Trips you open are saved on this device for offline use.</p>
          <ul ref={listRef} className="space-y-3">
            {trips.map((t) => (
              <li key={t.id} className="anim-rise lift group flex flex-wrap items-center rounded-2xl bg-surface shadow-sm ring-1 ring-border">
                {/* The whole row (name and details) is the link; only Delete sits outside it. Delete drops under it when the row cannot give the name its room (a narrow screen or large text: the basis is in rem, so it grows with the text size). */}
                <Link data-trip-link={t.id} href={`/trips/${t.id}`} className="flex min-w-0 flex-[1_1_12.5rem] items-center gap-4 rounded-2xl px-4 py-3.5 focus-visible:outline-2 focus-visible:outline-accent-strong">
                  <DateStub iso={t.plannedDate} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span title={t.name} className="font-display line-clamp-2 break-words text-lg font-semibold">{t.name}</span>
                    <span className="text-sm text-muted">{t.stopCount} {t.stopCount === 1 ? "stop" : "stops"}</span>
                    {t.role === "editor" && <span data-testid="shared-badge" className="w-fit rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent-strong">Shared with you · you can edit</span>}
                  </span>
                </Link>
                {/* Only the owner can delete a trip; an editor leaves it from the trip's People panel. */}
                {t.role !== "editor" && <button type="button" {...softDisabled(deleting.has(t.id))} onClick={deleting.has(t.id) ? undefined : () => void remove(t)} aria-label={`Delete ${t.name}`} className="my-1 ml-auto mr-3 min-h-9 touch:min-h-11 shrink-0 rounded-lg px-3 text-sm text-muted transition hover:bg-danger-soft hover:text-danger aria-disabled:opacity-50 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100">
                  Delete
                </button>}
              </li>
            ))}
          </ul>
          {dialog}
        </div>
      )}
    </div>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Month over day-of-month, read from the YYYY-MM-DD string so the time zone can't shift it. */
function DateStub({ iso }: { iso: string }) {
  const [y, m, d] = iso.split("-");
  const month = MONTHS[Number(m) - 1];
  if (!month || !y || !d) return null;
  return (
    <time dateTime={iso} title={iso} className="flex h-14 w-12 shrink-0 flex-col items-center justify-center rounded-xl bg-accent-soft text-accent-strong">
      <span className="text-xs leading-none">{month}</span>
      <span className="font-display text-xl font-semibold leading-tight">{Number(d)}</span>
    </time>
  );
}
