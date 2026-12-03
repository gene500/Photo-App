/**
 * Heads-up for signed-in users when this month's map loads are running low. Shared links lose the live map before the
 * owner does: `sharedMapOff` says they have (true) or have not yet (false); left out, the wording covers both.
 */
export function MapUsageBanner({ sharedMapOff }: { sharedMapOff?: boolean }) {
  return (
    <p role="status" className="rounded-xl bg-surface px-3 py-2 text-xs text-muted shadow ring-1 ring-border">
      {sharedMapOff === false
        ? "Map usage is high this month; the map may pause until it resets"
        : `Map usage is high this month. Shared trip links ${sharedMapOff ? "now" : "may"} show a simple preview instead of the map, and your map may pause until usage resets.`}
    </p>
  );
}
