"use client";

import Link from "next/link";
import { useId, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { IN_APP_KEY } from "@/components/InAppNavMarker";
import { LegalLinks } from "@/components/legal/LegalPage";
import { ChangePasswordButton, DeleteAccountButton, SignOutButton, SignOutEverywhereButton } from "@/components/SignOutButton";
import { btnSecondary, card, inputClass } from "@/components/ui/styles";
import { geolocationSupported } from "@/lib/geolocation";
import { clearAllCopies } from "@/lib/offline-store";
import { MAX_DWELL_MINUTES } from "@/lib/limits";
import type { Settings } from "@/lib/settings";
import { DisplayNameForm } from "./DisplayNameForm";
import { OwnerSecurityPanel } from "./OwnerSecurityPanel";
import { useSettings } from "./SettingsProvider";

function Section({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} className={`scroll-mt-4 space-y-5 p-3 min-[360px]:p-5 ${card}`}>
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const RESET_DONE = "Settings reset to defaults.";
const ID_COPIED = "Account ID copied.";

/** The signed-in person's account ID, to copy (the person running the app sets it as OWNER_USER_ID). */
function AccountId({ userId }: { userId: string }) {
  const [note, setNote] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(userId);
      // A repeat gets a changed string, or it is not read again.
      setNote((prev) => (prev === ID_COPIED ? `${ID_COPIED}\u00a0` : ID_COPIED));
    } catch {
      setNote("Couldn't copy. Select the ID and copy it by hand.");
    }
  }
  return (
    <div>
      <p className="text-sm">Account ID <code className="select-all break-all font-medium">{userId}</code></p>
      <p className="mt-1 text-xs text-muted">The code that tells your account apart from others. It is not a password. You only need it if you run this app yourself, or if the person who runs it asks for it.</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="button" className={btnSecondary} onClick={() => void copy()}>Copy account ID</button>
        {/* Always on the page, so a screen reader hears it fill. */}
        <p role="status" className="text-sm text-muted">{note}</p>
      </div>
    </div>
  );
}

type Option<T extends string> = { value: T; label: string };

/** A segmented control built on native radios, so arrow keys, grouping and labels come for free. */
function Segmented<K extends keyof Settings>({ legend, hint, name, value, options, onChange }: {
  legend: string;
  hint?: ReactNode;
  name: K;
  value: Settings[K];
  options: Option<Extract<Settings[K], string>>[];
  onChange: (v: Extract<Settings[K], string>) => void;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-1 rounded-xl bg-hover p-1">
        {options.map((o) => (
          <label key={o.value} className="relative min-w-fit max-w-full flex-1">
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0" />
            <span className="segment-option flex min-h-9 touch:min-h-11 cursor-pointer items-center justify-center rounded-lg px-2 [overflow-wrap:normal] [word-break:keep-all] py-1.5 text-center text-sm text-muted transition hover:text-foreground peer-checked:bg-surface peer-checked:font-medium peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:outline-2 peer-focus-visible:outline-accent-strong">
              {o.label}
            </span>
          </label>
        ))}
      </div>
      {hint && <p className="mt-2 text-xs text-muted">{hint}</p>}
    </fieldset>
  );
}

/** Back goes to the page the user came from (the trip, tab and all) when the tab has been inside the app; a direct visit falls back to the trips list. */
function goBack(e: MouseEvent<HTMLAnchorElement>) {
  try {
    if (window.history.length > 1 && window.sessionStorage.getItem(IN_APP_KEY) === "1") {
      e.preventDefault();
      window.history.back();
    }
  } catch {
    // Link's own href takes over.
  }
}

export function SettingsView({ email, userId, hasPassword = true, isOwner = false, name = null, sharedTrips = 0 }: { email: string | null; userId?: string; hasPassword?: boolean; isOwner?: boolean; /** The display name other trip members see; null = none set. */ name?: string | null; /** How many trips this account owns that have other people on them. */ sharedTrips?: number }) {
  const { settings, update, reset } = useSettings();
  const dwellId = useId();
  // The text being typed may be empty or out of range; only a valid number is saved, and blur snaps it back.
  const [dwellText, setDwellText] = useState<string | null>(null);
  const [cleared, setCleared] = useState(false);
  const [resetNote, setResetNote] = useState("");
  // Server and first client render assume support, so the markup matches; the real answer follows.
  const canLocate = useSyncExternalStore(() => () => {}, geolocationSupported, () => true);

  function onDwell(text: string) {
    setDwellText(text);
    const n = Number(text);
    if (text.trim() !== "" && Number.isFinite(n)) update({ defaultDwellMinutes: n });
  }

  return (
    <>
    <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-accent-strong">Skip to content</a>
    <main id="main-content" tabIndex={-1} className="mx-auto max-w-2xl space-y-5 px-4 py-8 outline-none">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h1 className="text-2xl font-semibold">Settings</h1>
        <Link href="/trips" onClick={goBack} className="inline-flex min-h-9 touch:min-h-11 items-center rounded-lg px-2 text-sm text-muted hover:bg-hover hover:text-foreground">‹ Back</Link>
      </div>
      <p className="text-sm text-muted">Appearance and planning settings are saved on this device only. Account actions below change your account on the server.</p>

      <Section title="Appearance">
        <Segmented
          legend="Theme"
          name="theme"
          value={settings.theme}
          onChange={(theme) => update({ theme })}
          options={[{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }]}
        />
        <Segmented
          legend="Text size"
          name="textSize"
          value={settings.textSize}
          onChange={(textSize) => update({ textSize })}
          options={[{ value: "default", label: "Default" }, { value: "large", label: "Large" }, { value: "xlarge", label: "Extra large" }]}
          hint={<span data-testid="text-preview">The light is best an hour before sunset, so plan to arrive early.</span>}
        />
        <label className="flex items-start gap-3">
          <input type="checkbox" checked={settings.reduceMotion} onChange={(e) => update({ reduceMotion: e.target.checked })} className="h-6 w-6 shrink-0 accent-[var(--accent-strong)]" />
          <span className="text-sm">
            <span className="font-medium">Reduce motion</span>
            <span className="block text-xs text-muted">Turns off animations and transitions. Your device&apos;s own reduce-motion setting is always respected.</span>
          </span>
        </label>
      </Section>

      <Section title="Units and time">
        <Segmented
          legend="Units"
          name="distanceUnit"
          value={settings.distanceUnit}
          onChange={(distanceUnit) => update({ distanceUnit })}
          options={[{ value: "mi", label: "Imperial" }, { value: "km", label: "Metric" }]}
          hint="Imperial shows miles and °F. Metric shows kilometres and °C."
        />
        <Segmented
          legend="Time format"
          name="timeFormat"
          value={settings.timeFormat}
          onChange={(timeFormat) => update({ timeFormat })}
          options={[{ value: "auto", label: "System (12-hour)" }, { value: "12h", label: "12-hour" }, { value: "24h", label: "24-hour" }]}
        />
      </Section>

      <Section title="Map">
        <Segmented
          legend="Map style"
          name="mapStyle"
          value={settings.mapStyle}
          onChange={(mapStyle) => update({ mapStyle })}
          options={[{ value: "beige", label: "Beige" }, { value: "standard", label: "Standard" }]}
          hint="Takes effect the next time the map loads."
        />
        <label className="flex items-start gap-3">
          <input type="checkbox" checked={settings.showHikes} onChange={(e) => update({ showHikes: e.target.checked })} className="h-6 w-6 shrink-0 accent-[var(--accent-strong)]" />
          <span className="text-sm">
            <span className="font-medium">Show hikes</span>
            <span className="block text-xs text-muted">Draws a dotted hike line on the map for every stop that has one. When off, only the selected stop&apos;s hike shows.</span>
          </span>
        </label>
      </Section>

      <Section title="New stops">
        <div>
          <label htmlFor={dwellId} className="block text-sm font-medium">Time at each new stop (minutes)</label>
          <input
            id={dwellId}
            type="number"
            inputMode="numeric"
            min={0}
            max={MAX_DWELL_MINUTES}
            value={dwellText ?? String(settings.defaultDwellMinutes)}
            onChange={(e) => onDwell(e.target.value)}
            onBlur={() => setDwellText(null)}
            className={`${inputClass} max-w-40`}
          />
          <p className="mt-2 text-xs text-muted">0 to {MAX_DWELL_MINUTES}. Used when you add a stop.</p>
        </div>
        <Segmented
          legend="Best light for suggested stops"
          name="suggestionLightPref"
          value={settings.suggestionLightPref}
          onChange={(suggestionLightPref) => update({ suggestionLightPref })}
          options={[{ value: "auto", label: "Automatic" }, { value: "any", label: "Any light" }]}
          hint="Automatic picks golden hour for viewpoints and peaks and any light for everything else."
        />
      </Section>

      <Section title="Optimize route" id="optimize">
        <Segmented
          legend="What Optimize puts first"
          name="optimizeFocus"
          value={settings.optimizeFocus}
          onChange={(optimizeFocus) => update({ optimizeFocus })}
          options={[{ value: "priority", label: "Priority focus" }, { value: "time", label: "Time focus" }]}
          hint="Priority focus fits in as many High and Must stops (in their best light) as it can, even if the drive gets longer. Time focus treats every stop alike, so drive time and missed light decide the route. Takes effect the next time you optimize."
        />
        <label className="flex items-start gap-3">
          <input type="checkbox" checked={settings.autoReoptimize} onChange={(e) => update({ autoReoptimize: e.target.checked })} className="h-6 w-6 shrink-0 accent-[var(--accent-strong)]" />
          <span className="text-sm">
            <span className="font-medium">Re-optimize when I tick a stop</span>
            <span className="block text-xs text-muted">A moment after you tick or untick a stop as visited, Optimize quietly re-plans the stops you have not visited yet. Visited stops never move. Undo is available.</span>
          </span>
        </label>
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={settings.startFromLocation && canLocate}
            disabled={!canLocate}
            onChange={(e) => update({ startFromLocation: e.target.checked })}
            className="h-6 w-6 shrink-0 accent-[var(--accent-strong)]"
          />
          <span className="text-sm">
            <span className="font-medium">Start from my location</span>
            <span className="block text-xs text-muted">
              When you run Optimize, your browser asks for your position and the route is planned from where you are, so the first stop is chosen for the drive from you. Your position is used once to plan the route and is not saved.
              {!canLocate && " Not available here: your browser or this connection does not support location."}
            </span>
          </span>
        </label>
      </Section>

      <Section title="Data">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={btnSecondary} onClick={() => { clearAllCopies(); setCleared(true); }}>
            Clear saved offline copies
          </button>
          {/* Always on the page, so a screen reader hears it fill. */}
          <p role="status" className="text-sm text-muted">{cleared ? "Saved offline copies cleared." : ""}</p>
        </div>
      </Section>

      <Section title="Account">
        <p className="text-sm">Signed in as <span className="break-all font-medium">{email ?? "your account"}</span></p>
        {userId && <DisplayNameForm initialName={name} email={email} />}
        {userId && <AccountId userId={userId} />}
        <div><SignOutButton className={btnSecondary} /></div>
        <div>
          <SignOutEverywhereButton className={btnSecondary} />
          <p className="mt-2 text-xs text-muted">Ends every session on every device, including this one. Use it if you lost a phone or signed in on a shared computer. This also deletes the invitation links and invitations you created.</p>
        </div>
        {hasPassword && <div><ChangePasswordButton className={btnSecondary} /></div>}
        {!hasPassword && <p className="text-xs text-muted">You sign in with Google, so there is no password to change.</p>}
        <div><DeleteAccountButton className={btnSecondary} hasPassword={hasPassword} sharedTrips={sharedTrips} /></div>
      </Section>

      {isOwner && <OwnerSecurityPanel />}
      {isOwner && <p className="text-sm"><Link href="/settings/usage" className="underline">API usage</Link></p>}
      <div>
        <button
          type="button"
          className={btnSecondary}
          onClick={() => {
            reset();
            setDwellText(null);
            // A repeat gets a changed string, or it is not read again.
            setResetNote((prev) => (prev === RESET_DONE ? `${RESET_DONE}\u00a0` : RESET_DONE));
          }}
        >
          Reset to defaults
        </button>
        <p role="status" className="sr-only">{resetNote}</p>
      </div>
      <LegalLinks />
    </main>
    </>
  );
}
