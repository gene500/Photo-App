# Backlog history (moved from docs/BACKLOG.md on 2026-12-02)

Finished history, moved verbatim. Open items stay in `docs/BACKLOG.md`.

## T14 findings (2026-11-05, 10 testers; the owner approved all, fixed in F15 except what BACKLOG lists under "Still open")

Original findings:

Medium:
- Phone zoom-fit: lowest stop sits on the bottom sheet's top edge, half hidden (MapPanel.tsx:118, bottom = 45% with no marker radius). Initial `fitBounds` (MapPanel.tsx:324) has no maxZoom, so stops within ~10 m zoom to ~22 (button path caps at 14).
- Drive budget (A70, driveBudgetRatio 1.3, overSlope 4) also trims High stops: 63 of 1500 realistic all-High trips lost over 10 min (worst 52); wider trips lost 100-840 min. Soft budget reached 1.38x on Normal-only 25-stop trips.
- Search for 9+ stops returns a clearly worse order (even a missed Must) about 1 in 60 trips (localSteps). 9-12 stop runtime 1-2 s on a loaded machine.
- Export menu runs off the bottom in the phone sheet peek state with a long trip name (menu scroll not checked).
Low: right-edge stop under map controls on phone; light hint orphan word on narrow cards; Visited target 28 px; date line clipped at 200% text and 320 px, top bar breaks at 200% text; Settings says "Time priority" but code/docs say "Time focus"; Must note still says must-have under Time focus; tiny Must miss (<30 s) accepted silently; tick then offline within 600 ms loses the re-plan; Undo stays visible after it can no longer restore; quiet auto runs can show notes ("Can't fit...", "Already the fastest order") (TripEditor.tsx ~807/825); `fixDeparture` returns a clamped departAt and is accepted without departAt; no wording when the search is cut short (complete:false); validation messages name the array index; stale comment at validation.ts:115 (trips cap at 25 stops); no test for the !VERCEL fake guard; (the shared page and PDF now show visited and non-normal priority, so that old item is closed).
Not covered by any tester: real Mapbox map and times, hike and weather lines (fake mode), Start from my location UI, mobile print, two browser tabs.

## Accepted (F16, from the stress log)
- 320x256 landscape with Extra large text: the viewport is short landscape, so the trip panel is the always-open side panel (no Expand/Shrink buttons by design) and the header and title fill most of it. The panel scrolls (`overflow-y-auto`), so the stops and controls stay reachable by scrolling, and the map stays behind it. A compact header here would mean a third layout mode for a size that is far below any real device (400% browser zoom on a phone); accepted, not changed.
