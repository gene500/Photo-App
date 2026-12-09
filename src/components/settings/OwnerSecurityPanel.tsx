"use client";

import { useEffect, useId, useState } from "react";
import { btnSecondary, card } from "@/components/ui/styles";
import { BUDGETS, type BudgetProduct } from "@/server/budget-config";

type SecurityEvent = { id: string; kind: string; detail: string | null; at: string };
type Payload = { events: SecurityEvent[]; counts: { last24h: Record<string, number>; last7d: Record<string, number> } };

const KIND_LABELS: Record<string, string> = {
  login_locked: "Sign-in locked after too many tries",
  signup_blocked: "Sign-up refused by a limit",
  invite_accept_burst: "Many invalid invitation links tried",
  budget_70: "A monthly provider allowance reached 70%",
  budget_80: "A monthly provider allowance reached 80%",
  budget_95: "A monthly provider allowance reached 95%",
  sessions_revoked: "Sessions ended",
  rate_limit_burst: "An account hit the request limits many times",
  cron_failed: "The daily cleanup failed",
};

const DETAIL_LABELS: Record<string, string> = {
  email_locked: "One email address was locked.",
  address_limit: "Too many attempts from one network address.",
  email_limit: "Too many attempts for one email address.",
  account: "Counted for one account.",
  password_proof: "Counted for one account.",
  address: "Counted for one network address.",
  sign_out_everywhere: "Signed out everywhere.",
  password_changed: "Password changed.",
  photo_cleanup: "The photo cleanup step.",
  security_events_cleanup: "Clearing old security events.",
};

/** A login_locked row with detail "password_proof" is the wrong-current-password limit (password change or account delete), not a sign-in lock. */
const kindLabel = (kind: string, detail: string | null) => (kind === "login_locked" && detail === "password_proof" ? "Too many wrong current-password tries" : KIND_LABELS[kind] ?? "Other event");
function detailLabel(detail: string | null): string | null {
  if (!detail) return null;
  if (detail in BUDGETS) return BUDGETS[detail as BudgetProduct].label;
  return DETAIL_LABELS[detail] ?? null;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function summary(n: number): string {
  return `${n} ${n === 1 ? "event" : "events"} in the last 24 hours`;
}

/**
 * The app owner's list of suspicious-activity notes (sign-in locks, blocked sign-ups, budget levels, and so on). It asks
 * /api/owner/security-events, which answers 404 to everyone else, so mount it only where the owner is known.
 */
export function OwnerSecurityPanel() {
  const headingId = useId();
  const [data, setData] = useState<Payload | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true; // a late answer after Refresh or unmount is ignored
    fetch("/api/owner/security-events", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as Payload;
      })
      .then((body) => {
        if (!current) return;
        setData(body);
        setState("ready");
      })
      .catch(() => {
        if (current) setState("error");
      });
    return () => {
      current = false;
    };
  }, [reload]);

  const refresh = () => {
    setState("loading");
    setReload((n) => n + 1);
  };

  const last24h = data ? Object.values(data.counts.last24h).reduce((a, b) => a + b, 0) : 0;

  return (
    <section aria-labelledby={headingId} className={`space-y-3 p-3 min-[360px]:p-5 ${card}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="text-base font-semibold">Security events</h2>
        <button type="button" className={btnSecondary} onClick={refresh} disabled={state === "loading"}>
          {state === "loading" ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      <div role="status" aria-live="polite">
        {state === "loading" && !data && <p className="text-sm text-muted">Loading…</p>}
        {data && state !== "loading" && <p className="text-sm">{summary(last24h)}{state === "error" ? " (as last loaded)" : ""}</p>}
      </div>
      {state === "error" && <p role="alert" className="text-sm text-danger">Could not load the security events. Try Refresh.{data ? " The list below is out of date." : ""}</p>}
      {data && data.events.length === 0 && state !== "error" && <p className="text-sm text-muted">Nothing suspicious has been recorded.</p>}
      {data && data.events.length > 0 && (
        <ul className={`divide-y divide-border text-sm${state === "error" ? " opacity-60" : ""}`} aria-label={state === "error" ? "Recent security events (out of date, could not refresh)" : "Recent security events"}>
          {data.events.map((e) => {
            const detail = detailLabel(e.detail);
            return (
              <li key={e.id} className="py-2">
                <p className="font-medium">{kindLabel(e.kind, e.detail)}</p>
                {detail && <p className="text-xs text-muted">{detail}</p>}
                <p className="text-xs text-muted"><time dateTime={e.at}>{when(e.at)}</time></p>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted">Only the newest events are kept, and nothing older than 30 days. No email addresses or network addresses are stored.</p>
    </section>
  );
}
