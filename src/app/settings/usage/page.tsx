import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { card } from "@/components/ui/styles";
import { getBudgetUsage, isOwner, mapLoadState, type BudgetUsage, type MapLoadState } from "@/server/budget";
import { getCurrentUserId } from "@/server/session";

// Only the owner gets the page title: a static `metadata` would also label the 404 a non-owner sees, so that 404 would differ
// from any missing path and reveal that the page exists.
export async function generateMetadata(): Promise<Metadata> {
  const userId = await getCurrentUserId();
  const owner = userId ? await isOwner(userId).catch(() => false) : false;
  return owner ? { title: "API usage · Photo Op Planner" } : {};
}
// Reads live counters and the signed-in account, so it can never be prerendered.
export const dynamic = "force-dynamic";

const num = (n: number) => n.toLocaleString("en-US");
const STATE_LABEL: Record<MapLoadState, string> = {
  ok: "OK (under 70%)",
  warn: "Warning (70% reached)",
  "shared-off": "Shared trip pages off (80% reached)",
  "all-off": "Every map off (95% reached)",
};
const BANNER: Record<Exclude<MapLoadState, "ok">, string> = {
  warn: "Warning: map loads have passed 70% of this month's allowance. Shared trip pages switch off at 80%, every map at 95% of signed-in loads.",
  "shared-off": "Shared trip pages are switched off: map loads have passed 80% of this month's allowance.",
  "all-off": "Every map is switched off: signed-in map loads have passed 95% of this month's allowance.",
};
const pct = (n: number, of: number) => (of > 0 ? Math.floor((n / of) * 100) : 0);
const date = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

export default async function UsagePage() {
  const userId = await getCurrentUserId();
  // Anyone who is not the owner gets a plain 404 before any usage data is read.
  if (!userId || !(await isOwner(userId).catch(() => false))) notFound();

  let usage: BudgetUsage[] | null = null;
  try {
    usage = await getBudgetUsage();
  } catch {
    usage = null;
  }

  let state: MapLoadState | null = null;
  try {
    state = usage === null ? null : await mapLoadState();
  } catch {
    state = null;
  }

  return (
    <main className="mx-auto w-full max-w-2xl space-y-5 px-4 py-6">
      <Link href="/settings" className="text-sm text-muted hover:text-foreground">‹ Settings</Link>
      <h1 className="text-2xl font-semibold">API usage</h1>
      {state !== null && state !== "ok" && (
        <p role="alert" className={`p-4 text-sm font-medium ${card}`}>{BANNER[state]}</p>
      )}
      {usage === null ? (
        <p role="status" className={`p-5 text-sm text-muted ${card}`}>Usage is unavailable right now. Try again in a moment.</p>
      ) : (
        <ul className="space-y-3">
          {usage.map((u) => (
            <li key={u.product} className={`space-y-1 p-3 min-[360px]:p-5 ${card}`}>
              <h2 className="text-base font-semibold">
                {u.label}
                {!u.confirmed && <span className="ml-2 rounded bg-hover px-1.5 py-0.5 text-xs font-normal text-muted">unconfirmed</span>}
              </h2>
              {u.anonymousUsed !== undefined && <p className="text-sm font-medium">Signed-in map loads</p>}
              {u.anonymousUsed !== undefined && u.allowance !== null ? (
                <p className="text-sm">{`${num(u.used)} (${pct(u.used, u.allowance)}% of the ${num(u.allowance)} allowance). Every map switches off at 95% (${num(Math.floor(u.allowance * 0.95))}).`}</p>
              ) : u.cap === null ? (
                <p className="text-sm">Used this month: {num(u.used)}. No cap.</p>
              ) : (
                <p className="text-sm">Used {num(u.used)} of {num(u.cap)}{u.cap > 0 ? ` (${Math.floor((u.used / u.cap) * 100)}%)` : ""}</p>
              )}
              {u.anonymousUsed !== undefined && u.allowance !== null && (
                <>
                  <p className="text-sm font-medium">Shared-page map loads</p>
                  <p className="text-sm">{num(u.anonymousUsed)} (people opening share links, plus signed-in loads past the per-account and per-network monthly caps; counted apart, they can switch off shared pages but never every map)</p>
                  <p className="text-sm">
                    {`Combined ${num(u.used + u.anonymousUsed)} (${pct(u.used + u.anonymousUsed, u.allowance)}% of the ${num(u.allowance)} allowance). Warning at 70% (${num(Math.floor(u.allowance * 0.7))}), shared trip pages off at 80% (${num(Math.floor(u.allowance * 0.8))}).`}
                  </p>
                  <p className="text-sm font-medium">{`State: ${state === null ? "unknown" : STATE_LABEL[state]}`}</p>
                </>
              )}
              <p className="text-xs text-muted">
                Monthly allowance: {u.allowance === null ? "none" : num(u.allowance)}. Resets {date(u.resetsAt)} (UTC).
              </p>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
