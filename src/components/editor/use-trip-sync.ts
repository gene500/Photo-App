"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import { removeTripCopy } from "@/lib/offline-store";

/** How often a visible tab asks whether anyone else changed the trip. */
export const POLL_MS = 10_000;
/** The wait after a failed check (offline, a server error, a limit), until one works again. */
export const BACKOFF_MS = 60_000;

export const SYNC_STOPPED_SESSION = "You were signed out, so changes from other people are no longer shown. Sign in again to see them.";
export const SYNC_STOPPED_GONE = "This trip is no longer shared with you, or it was deleted, so changes from other people are no longer shown.";

type Options = {
  tripId: string;
  /** Poll only for a trip that has at least one other member: a solo trip makes no requests. */
  enabled: boolean;
  /** True while this tab has an unsaved or in-flight change (read when a change from someone else is noticed). */
  hasLocalChanges: () => boolean;
  /** True while one of this tab's own saves is still in flight: a version change seen then is most likely that save, so it is not announced. */
  writeInFlight?: () => boolean;
  /** Fetches the trip again and shows it. */
  refresh: () => void | Promise<void>;
};

/**
 * Notices when someone else changed the trip. Every POLL_MS while the tab is visible it reads the trip's version (one small
 * request); when it differs from the one last seen it refreshes quietly, or, if this tab has changes of its own that are not
 * saved yet, raises `remoteChanged` so the editor can offer a Reload instead of replacing what the person is doing.
 * Hidden tabs do not poll and check at once when shown again. A failed check waits BACKOFF_MS; a 401, 403 or 404 stops for good (`stopped`).
 */
export function useTripSync({ tripId, enabled, hasLocalChanges, writeInFlight, refresh }: Options): { remoteChanged: boolean; stopped: string | null; reload: () => Promise<void> } {
  const [remoteChanged, setRemoteChanged] = useState(false);
  const [stopped, setStopped] = useState<string | null>(null);
  const seenRef = useRef<string | null>(null);
  const waitingRef = useRef<string | null>(null);
  const optionsRef = useRef({ hasLocalChanges, writeInFlight, refresh });
  useEffect(() => {
    optionsRef.current = { hasLocalChanges, writeInFlight, refresh };
  });

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let finished = false; // a 401, 403 or 404: never poll again
    seenRef.current = null;
    waitingRef.current = null;

    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (alive && document.visibilityState !== "hidden") timer = setTimeout(() => void check(), ms);
    };
    async function check() {
      if (!alive || running || document.visibilityState === "hidden") return;
      running = true;
      let next = POLL_MS;
      try {
        const { version } = await api.tripVersion(tripId);
        if (!alive) return;
        if (seenRef.current === null) seenRef.current = version; // the first look only records where things stand
        else if (version !== seenRef.current) {
          if (optionsRef.current.writeInFlight?.()) {
            // Probably this tab's own save: look again at the next poll, without a banner.
          } else if (optionsRef.current.hasLocalChanges()) waitingRef.current = version;
          else {
            seenRef.current = version;
            waitingRef.current = null; // a quiet refresh shows everything, so no banner can stay behind
            await optionsRef.current.refresh();
          }
        }
        setRemoteChanged(waitingRef.current !== null);
      } catch (e) {
        if (!alive) return;
        const status = (e as { status?: unknown }).status;
        if (status === 401 || status === 403 || status === 404) {
          finished = true;
          // No longer theirs (removed, left or deleted): the offline copy goes too, so it is not kept or listed offline.
          if (status !== 401) removeTripCopy(tripId);
          setStopped(status === 401 ? SYNC_STOPPED_SESSION : SYNC_STOPPED_GONE);
          return;
        }
        next = BACKOFF_MS;
      } finally {
        running = false;
        if (alive && !finished) schedule(next);
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearTimeout(timer);
      else if (!finished) void check();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void check();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [tripId, enabled]);

  const reload = useCallback(async () => {
    if (waitingRef.current !== null) seenRef.current = waitingRef.current;
    waitingRef.current = null;
    setRemoteChanged(false);
    await optionsRef.current.refresh();
  }, []);

  return { remoteChanged, stopped, reload };
}
