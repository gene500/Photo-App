"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { btnDanger, btnGhost, btnPrimary, btnSecondary, card, inputClass } from "@/components/ui/styles";
import { api } from "@/lib/api-client";
import { collabError } from "@/lib/collab-errors";
import { softDisabled } from "@/lib/focus";
import type { ActivityEntry, TripInvite, TripMember } from "@/lib/types";
import { MAX_INVITE_DAYS, MAX_INVITE_USES } from "@/lib/validation";
import { HeaderButtonLabel } from "./HeaderButtonLabel";
import { SHORT_SCREEN_POPOVER, usePopover } from "./use-popover";
import { useRevealOnShow } from "@/lib/use-reveal";

type Props = {
  tripId: string;
  /** The viewer's role on this trip. */
  role: "owner" | "editor";
  /** The people known when the page loaded; the list is asked for again each time the panel opens. */
  members: TripMember[];
  /** The viewer left the trip (it is no longer theirs): the page goes elsewhere. */
  onLeft: () => void;
};

const USES = [1, 2, 5, 10, MAX_INVITE_USES];
const DAYS = [1, 3, 7, 14, MAX_INVITE_DAYS];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const quote = (name: string | null) => (name ? `“${name}”` : "a stop");

/** What an activity entry says after the person's name. */
function activityRest(a: ActivityEntry): string {
  switch (a.kind) {
    case "stop_added": return ` added ${quote(a.stopName)}`;
    case "stop_changed": return ` changed ${quote(a.stopName)}`;
    case "stop_deleted": return ` deleted ${a.stopName ? quote(a.stopName) : "a stop"}`;
    case "stops_reordered": return " reordered the stops";
    case "member_joined": return " joined the trip";
    case "member_left": return " left the trip";
    case "member_removed": return ` removed ${a.stopName ? quote(a.stopName) : "a person"} from the trip`;
    default: return " changed the trip details";
  }
}

/** One line of the recent-changes list, in plain words. */
export const describeActivity = (a: ActivityEntry): string => `${a.userName}${activityRest(a)}`;

/** The same line with the name isolated (`<bdi>`), so a name with direction marks cannot reorder the rest of the line. */
function ActivityText({ a }: { a: ActivityEntry }) {
  if (a.kind === "member_removed" && a.stopName) {
    // The removed person chose this name: isolate it inside the quotes so it cannot bend the rest of the line.
    return <><bdi>{a.userName}</bdi> removed “<bdi>{a.stopName}</bdi>” from the trip</>;
  }
  return <><bdi>{a.userName}</bdi>{activityRest(a)}</>;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** "People" button with a panel: who is on the trip, invitations (owner), leaving (editor) and the recent-changes list. */
export function PeopleControl(props: Props) {
  const { open, toggle, rootRef, triggerRef, panelRef, panelId } = usePopover();
  return (
    <div ref={rootRef} className="shrink-0">
      <button ref={triggerRef} type="button" onClick={toggle} aria-expanded={open} aria-controls={open ? panelId : undefined} aria-label="People" title="People" className={btnGhost}>
        <HeaderButtonLabel icon="people">People</HeaderButtonLabel>
      </button>
      {/* The panel is only mounted while open, so what it holds (a just-made invite link above all) is gone when it closes. */}
      {open && (
        <div ref={panelRef} id={panelId} role="group" aria-label="People on this trip" className={`absolute right-0 top-full z-20 mt-1 w-80 max-w-full space-y-3 p-3 ${SHORT_SCREEN_POPOVER} ${card}`}>
          <PeoplePanel {...props} />
        </div>
      )}
    </div>
  );
}

function PeoplePanel({ tripId, role, members: initial, onLeft }: Props) {
  const isOwner = role === "owner";
  const [members, setMembers] = useState(initial);
  const [invites, setInvites] = useState<TripInvite[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  // The panel scrolls on a small phone: bring a new note or error into view (scroll only, so the email field keeps focus).
  const noteRef = useRevealOnShow<HTMLParagraphElement>(note, undefined, false);
  const errorRef = useRevealOnShow<HTMLDivElement>(error, undefined, false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ kind: "remove"; id: string } | { kind: "leave" } | null>(null);
  const ids = useId();

  const loadInvites = useCallback(async () => {
    try {
      setInvites((await api.tripInvites(tripId)).invites);
    } catch (e) {
      setError(collabError(e, "Couldn't load the invitations"));
    }
  }, [tripId]);

  // Asked for each time the panel opens: people may have joined or left since the page loaded.
  useEffect(() => {
    let stale = false;
    api.getTrip(tripId)
      .then(({ trip }) => { if (!stale && Array.isArray(trip.members)) setMembers(trip.members); })
      .catch(() => {}); // the list from page load stays
    if (isOwner) void Promise.resolve().then(() => { if (!stale) void loadInvites(); });
    return () => { stale = true; };
  }, [tripId, isOwner, loadInvites]);

  async function run(action: () => Promise<void>, fallback: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNote("");
    try {
      await action();
      return true;
    } catch (e) {
      setError(collabError(e, fallback));
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Shown straight under the invite form for the owner (below the fold on a phone otherwise); at the bottom for editors.
  const feedback = (
    <>
      {/* Always present, so a screen reader hears each result as it is filled in. */}
      <p ref={noteRef} role="status" className="text-xs text-muted empty:hidden">{note}</p>
      <div ref={errorRef}><ErrorBanner message={error} onDismiss={() => setError(null)} /></div>
    </>
  );

  const ordered = [...members].sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner"));

  return (
    <>
      <section aria-labelledby={`${ids}-who`}>
        <h3 id={`${ids}-who`} className="text-sm font-semibold">People</h3>
        <ul className="mt-1 space-y-1.5">
          {ordered.map((m) => (
            <li key={m.id} data-member={m.id} className="flex items-start justify-between gap-2 text-sm">
              <span className="min-w-0 break-words">
                <bdi className="font-medium">{m.name}</bdi>{" "}
                <span className="text-xs text-muted">{m.role === "owner" ? "Owner" : "Editor"}</span>
                <span className="block break-all text-xs text-muted">{m.email}{m.emailVerified === false && <span> (email not verified)</span>}</span>
              </span>
              {isOwner && m.role === "editor" && (confirm?.kind === "remove" && confirm.id === m.id ? (
                <span className="flex shrink-0 flex-wrap justify-end gap-1">
                  <button type="button" aria-label={`Yes, remove ${m.name}`} {...softDisabled(busy)} className={btnDanger} onClick={busy ? undefined : () => void run(async () => {
                    await api.removeMember(tripId, m.id);
                    setMembers((all) => all.filter((x) => x.id !== m.id));
                    setConfirm(null);
                    setNote(`${m.name} was removed.`);
                  }, "Couldn't remove them")}>Yes, remove</button>
                  <button type="button" className={btnGhost} onClick={() => setConfirm(null)}>Keep</button>
                </span>
              ) : (
                <button type="button" aria-label={`Remove ${m.name}`} className={`${btnGhost} shrink-0`} onClick={() => setConfirm({ kind: "remove", id: m.id })}>Remove</button>
              ))}
            </li>
          ))}
        </ul>
        {isOwner && confirm?.kind === "remove" && <p className="mt-1 text-xs text-muted">They lose access to this trip at once. Every open invitation to this trip, links and emails, is cancelled. You can invite them again.</p>}
      </section>

      {isOwner ? <OwnerInvites tripId={tripId} invites={invites} busy={busy} run={run} reload={loadInvites} setNote={setNote} feedback={feedback} /> : (
        <section>
          {confirm?.kind === "leave" ? (
            <div className="space-y-2">
              <p className="text-sm">Leave this trip? You will lose access until the owner invites you again.</p>
              <div className="flex gap-2">
                <button type="button" {...softDisabled(busy)} className={btnDanger} onClick={busy ? undefined : () => void run(async () => { await api.leaveTrip(tripId); onLeft(); }, "Couldn't leave the trip")}>Yes, leave</button>
                <button type="button" autoFocus className={btnSecondary} onClick={() => setConfirm(null)}>Stay</button>
              </div>
            </div>
          ) : (
            <button type="button" className={btnSecondary} onClick={() => setConfirm({ kind: "leave" })}>Leave this trip</button>
          )}
        </section>
      )}

      {!isOwner && feedback}
      <RecentChanges tripId={tripId} />
    </>
  );
}

type RunFn = (action: () => Promise<void>, fallback: string) => Promise<boolean>;

function OwnerInvites({ tripId, invites, busy, run, reload, setNote, feedback }: { tripId: string; invites: TripInvite[]; busy: boolean; run: RunFn; reload: () => Promise<void>; setNote: (s: string) => void; feedback: ReactNode }) {
  const ids = useId();
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [maxUses, setMaxUses] = useState(5);
  const [days, setDays] = useState(7);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const linkRef = useRef<HTMLInputElement>(null);

  async function inviteByEmail() {
    const value = email.trim().toLowerCase();
    if (!EMAIL_RE.test(value) || value.length > 254) {
      setEmailError("Enter a valid email address");
      return;
    }
    setEmailError(null);
    const ok = await run(async () => {
      await api.createInvite(tripId, { email: value });
      setEmail("");
      setNote(`Invited ${value}.`);
      await reload();
    }, "Couldn't send the invitation");
    if (!ok) return;
  }

  async function makeLink() {
    setCopied(false);
    setCopyError(null);
    await run(async () => {
      const { token } = await api.createInvite(tripId, { maxUses, expiresInDays: days });
      setLink(`${window.location.origin}/invite/${token}`);
      await reload();
    }, "Couldn't create the link");
  }

  useEffect(() => { if (link) linkRef.current?.focus(); }, [link]);

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setCopyError(null);
    } catch {
      setCopyError("Couldn't copy. Select the link and copy it by hand.");
    }
  }

  return (
    <>
      <section className="space-y-1.5">
        <form noValidate onSubmit={(e) => { e.preventDefault(); if (!busy) void inviteByEmail(); }} className="space-y-1.5">
          <label htmlFor={`${ids}-emailfield`} className="block text-sm font-semibold">Invite by email</label>
          <div className="flex gap-2">
            <input
              id={`${ids}-emailfield`}
              type="email"
              autoComplete="off"
              maxLength={254}
              value={email}
              aria-invalid={emailError ? true : undefined}
              aria-describedby={`${ids}-emailhelp${emailError ? ` ${ids}-emailerr` : ""}`}
              onChange={(e) => { setEmail(e.target.value); setEmailError(null); }}
              className={`${inputClass} !mt-0 min-w-0 flex-1`}
            />
            <button type="submit" {...softDisabled(busy)} className={btnPrimary}>Invite</button>
          </div>
          {emailError && <p id={`${ids}-emailerr`} className="text-xs text-danger">{emailError}</p>}
          <p id={`${ids}-emailhelp`} className="text-xs text-muted">No email is sent. The person must sign in with Google using this address to see the invitation on their trips page. Anyone else needs a link, which you can send below.</p>
        </form>
        {feedback}
      </section>

      <section className="space-y-1.5" aria-labelledby={`${ids}-link`}>
        <h3 id={`${ids}-link`} className="text-sm font-semibold">Invite with a link</h3>
        <div className="flex flex-wrap gap-2 text-sm">
          <label className="min-w-0 flex-1">
            <span className="block text-xs text-muted">Most people who can use it</span>
            <select value={maxUses} onChange={(e) => setMaxUses(Number(e.target.value))} className={inputClass}>
              {USES.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="min-w-0 flex-1">
            <span className="block text-xs text-muted">Expires after</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className={inputClass}>
              {DAYS.map((n) => <option key={n} value={n}>{n === 1 ? "1 day" : `${n} days`}</option>)}
            </select>
          </label>
        </div>
        <button type="button" {...softDisabled(busy)} className={btnSecondary} onClick={busy ? undefined : () => void makeLink()}>Create invite link</button>
        {link && (
          <div className="space-y-1.5 rounded-xl bg-hover p-2">
            <label className="block text-xs text-muted" htmlFor={`${ids}-url`}>Invite link</label>
            <input id={`${ids}-url`} ref={linkRef} readOnly value={link} onFocus={(e) => e.currentTarget.select()} className={`${inputClass} !mt-0 text-xs`} />
            <p className="text-xs text-muted">Anyone with this link can join this trip until it expires or runs out. It is shown only once, so copy it now.</p>
            <div className="flex gap-2">
              <button type="button" className={btnSecondary} onClick={() => void copy()}>{copied ? "Copied" : "Copy link"}</button>
              <button type="button" className={btnGhost} onClick={() => setLink(null)}>Done</button>
            </div>
            <p role="status" className="sr-only">{copied ? "Link copied." : ""}</p>
            {copyError && <p role="alert" className="text-xs text-danger">{copyError}</p>}
          </div>
        )}
      </section>

      {invites.length > 0 && (
        <section aria-labelledby={`${ids}-pending`}>
          <h3 id={`${ids}-pending`} className="text-sm font-semibold">Pending invitations</h3>
          <ul className="mt-1 space-y-1.5">
            {invites.map((i) => (
              <li key={i.id} className="flex items-start justify-between gap-2 text-sm">
                <span className="min-w-0 break-words">
                  <span className="break-all">{i.email ?? `Link, ${i.uses} of ${i.maxUses} used`}</span>
                  <span className="block text-xs text-muted">Expires {day(i.expiresAt)}</span>
                </span>
                <button
                  type="button"
                  aria-label={i.email ? `Revoke invitation for ${i.email}` : "Revoke invite link"}
                  {...softDisabled(busy)}
                  className={`${btnGhost} shrink-0`}
                  onClick={busy ? undefined : () => void run(async () => {
                    await api.revokeInvite(tripId, i.id);
                    setNote("Invitation revoked.");
                    await reload();
                  }, "Couldn't revoke the invitation")}
                >Revoke</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function RecentChanges({ tripId }: { tripId: string }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ loading: boolean; entries: ActivityEntry[] | null; error: string | null }>({ loading: false, entries: null, error: null });
  const listId = useId();

  // Fetched when it is opened (and again at each reopening), never polled.
  useEffect(() => {
    if (!open) return;
    let stale = false;
    Promise.resolve()
      .then(() => { if (!stale) setState({ loading: true, entries: null, error: null }); })
      .then(() => api.tripActivity(tripId))
      .then(({ activity }) => { if (!stale) setState({ loading: false, entries: activity, error: null }); })
      .catch((e) => { if (!stale) setState({ loading: false, entries: null, error: collabError(e, "Couldn't load the recent changes") }); });
    return () => { stale = true; };
  }, [open, tripId]);

  return (
    <section>
      <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)} className={`${btnGhost} -ml-2`}>
        <span aria-hidden className="mr-1">{open ? "▾" : "▸"}</span>Recent changes
      </button>
      <div id={listId} aria-live="polite">
        {open && (
          <>
            {state.loading && <p className="text-xs text-muted">Loading…</p>}
            {state.error && <p role="alert" className="text-xs text-danger">{state.error}</p>}
            {state.entries && (state.entries.length === 0 ? (
              <p className="text-xs text-muted">No changes yet.</p>
            ) : (
              <ul aria-label="Recent changes" className="max-h-56 space-y-1 overflow-y-auto text-xs">
                {state.entries.map((a) => (
                  <li key={a.id} className="break-words">
                    <ActivityText a={a} /> <time dateTime={a.createdAt} className="text-muted">{when(a.createdAt)}</time>
                  </li>
                ))}
              </ul>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
