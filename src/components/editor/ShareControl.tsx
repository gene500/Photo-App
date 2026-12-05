"use client";

import { useEffect, useRef, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { HeaderButtonLabel } from "./HeaderButtonLabel";
import { btnGhost, btnPrimary, btnSecondary, card, inputClass } from "@/components/ui/styles";
import { api } from "@/lib/api-client";
import { focusLost } from "@/lib/focus";
import type { ShareStatus } from "@/lib/types";
import { SHORT_SCREEN_POPOVER, usePopover } from "./use-popover";

type Props = {
  tripId: string;
  shareToken: string | null;
  /** Called with the new token, or null once the link is revoked. */
  onChange: (shareToken: string | null) => void;
};

/** "Share" button with a small panel to create, copy and revoke the read-only link. */
export function ShareControl({ tripId, shareToken, onChange }: Props) {
  const { open, toggle, rootRef, triggerRef, panelRef, panelId } = usePopover();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const linkRef = useRef<HTMLInputElement>(null);
  const createRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement>(null);
  // However the panel was closed, an unanswered revoke question is not left waiting for the next time it opens.
  if (!open && confirmRevoke) setConfirmRevoke(false);
  const wasConfirming = useRef(false);
  // Asking and un-asking swap the buttons: focus goes to Keep (the safe answer), and back to Revoke link.
  useEffect(() => {
    if (confirmRevoke !== wasConfirming.current && focusLost()) (confirmRevoke ? keepRef : revokeRef).current?.focus();
    wasConfirming.current = confirmRevoke;
  }, [confirmRevoke]);
  const hadToken = useRef(shareToken !== null);
  // The button that was pressed is replaced when the link is created or revoked: hand focus to its successor.
  useEffect(() => {
    const has = shareToken !== null;
    if (has !== hadToken.current && open) (has ? linkRef : createRef).current?.focus();
    hadToken.current = has;
  }, [shareToken, open]);

  // Asked each time the panel opens on a link. Nothing is said when the answer cannot be had.
  const [status, setStatus] = useState<{ token: string; value: ShareStatus } | null>(null);
  useEffect(() => {
    if (!open || !shareToken) return;
    let stale = false;
    Promise.resolve()
      .then(() => api.shareStatus(tripId))
      .then((value) => { if (!stale && value) setStatus({ token: shareToken, value }); })
      .catch(() => {});
    return () => { stale = true; };
  }, [open, shareToken, tripId]);
  const used = status?.token === shareToken ? status?.value : undefined;

  const url = shareToken && typeof window !== "undefined" ? `${window.location.origin}/s/${shareToken}` : "";

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  const create = () => run(async () => onChange((await api.createShare(tripId)).shareToken), "Couldn't create the link");
  const revoke = () =>
    run(async () => {
      await api.revokeShare(tripId);
      setCopied(false);
      setConfirmRevoke(false);
      onChange(null);
    }, "Couldn't revoke the link");

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setError("Couldn't copy. Select the link and copy it manually.");
    }
  }

  return (
    <div ref={rootRef} className="shrink-0">
      <button ref={triggerRef} type="button" onClick={toggle} aria-expanded={open} aria-controls={open ? panelId : undefined} aria-label="Share" title="Share" className={btnGhost}>
        <HeaderButtonLabel icon="share">Share</HeaderButtonLabel>
      </button>
      {open && (
        <div ref={panelRef} id={panelId} role="group" aria-label="Share trip" className={`absolute right-0 top-full z-20 mt-1 w-72 max-w-full space-y-2 p-3 ${SHORT_SCREEN_POPOVER} ${card}`}>
          <p className="text-sm text-muted">Anyone with the link can see this trip: trip name and date, start time, stop names and locations, each stop&apos;s parking spot or road end and trail line, arrival and planned times, light and priority, and shot notes and shot checklists (including ticked items). Which stops you have visited, stop photos and the notes you write in each stop&apos;s Notes field are not shown.</p>
          {shareToken ? (
            <>
              <input ref={linkRef} readOnly aria-label="Share link" value={url} onFocus={(e) => e.currentTarget.select()} className={`${inputClass} !mt-0 text-xs`} />
              {used?.mapLoadsUsedUp && (
                <p className="text-xs text-muted">
                  {used.liveMapShown
                    ? "This link has used its map loads for today. People who open it still get the live map for now; if the app's monthly map total runs high, they will see the stop list instead until this count resets."
                    : "This link has used its map loads for today, so people who open it see the stop list without a live map until this count resets."}
                </p>
              )}
              {used?.mapImagesUsedUp && <p className="text-xs text-muted">This link has used its map images for today, so PDFs downloaded from it get a simple drawn map until this count resets.</p>}
              {confirmRevoke && <p className="text-xs text-muted">Revoking stops the link working for everyone who has it.</p>}
              <div className="flex gap-2">
                <button type="button" onClick={() => void copy()} className={btnSecondary}>{copied ? "Copied" : "Copy link"}</button>
                {confirmRevoke ? (
                  <>
                    <button type="button" onClick={() => { if (!busy) void revoke(); }} aria-disabled={busy || undefined} className={`${btnGhost} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}>Yes, revoke</button>
                    <button ref={keepRef} type="button" onClick={() => setConfirmRevoke(false)} className={btnGhost}>Keep</button>
                  </>
                ) : (
                  <button ref={revokeRef} type="button" onClick={() => setConfirmRevoke(true)} disabled={busy} className={btnGhost}>Revoke link</button>
                )}
              </div>
            </>
          ) : (
            <button ref={createRef} type="button" onClick={() => { if (!busy) void create(); }} aria-disabled={busy || undefined} className={btnPrimary}>Create link</button>
          )}
          {/* The button's changed label is not read out on its own. */}
          <p role="status" className="sr-only">{copied && shareToken ? "Link copied." : ""}</p>
          <ErrorBanner message={error} onDismiss={() => setError(null)} />
        </div>
      )}
    </div>
  );
}
