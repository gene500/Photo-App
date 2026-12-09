# Backlog and known gaps

Moved out of `docs/HANDOFF.md`. Owner follow-ups that are not code, known limits, and the place-search notes.

## Place search (P1)

- Search bar uses the Mapbox Search Box API: `/api/geocode` (suggest, `{suggestions}`) then `/api/geocode/retrieve` (coordinates, `{place}`). POIs rank first. Details in the README "Place search" section.
- One uuid session per search, made in `SearchBar` by `newSessionId()` (`src/lib/session-id.ts`, falls back where `crypto.randomUUID` is missing) and renewed after every pick (including fallback picks) and whenever the search is cleared (Escape or deleting the text).
- If suggest fails, the v6 forward geocoder answers with coordinates already set. Fallback results are not cached, so landmarks come back as soon as suggest recovers. Suggest and retrieve results are cached 10 min in memory.
- Retrieve ids must be URL-safe, at most 300 characters, and contain a letter or digit (so `..` is rejected).
- Fake mode (`EXTERNAL_APIS_FAKE=1`): canned landmarks (Horseshoe Bend, Griffith Observatory, Yosemite Valley Viewpoint) plus the old fake address.
- Still owed: one smoke test against real Mapbox (confirms Search Box is enabled for the token and the real subtitle/category text).

## Trail access (F3), owner follow-ups

- Look at a real trip with an off-road stop (Arches) on the real Mapbox map: is the dashed trail (`#8c6a35`) readable on every map style, and is the Road end spot sensible?
- Confirm the assistant's calls: 100 m road threshold, dashed trail, 4 km/h walking speed, fixed name "Road end", the Mapbox walking fallback counted in the monthly budget, and the new privacy/terms wording (a stop's road end and trail line are stored and shown on shared pages; Mapbox gets the stop and road-end points for walking directions when OpenStreetMap has no trail).
- Parked minors: capTrail is duplicated in `stop-access.ts` and `road-end-lookup.ts`; concurrent callers both run an idempotent updateMany; a cached walking answer still costs one user-share unit; orphan fetch after the 12 s deadline; no test for the >4000-char serialized trail; offline copy skips the 4000 cap; trails are dropped from a static map when the URL is too long; an unmapped straight line is drawn like a mapped one on the static/PDF map; `parkText` treats an empty trail `[]` as mapped.

## Backlog (from the old TODO.md; not started)

FINAL 2026-12-04, second batch (Low, not done):
- PDF download in a tab left open across a later deploy: the lazy `import()` of `@/lib/itinerary-download` (`ExportControl.tsx`, `SharedTripView.tsx`) can fail and "Try again" keeps failing until a reload. Show a "reload the page" message, or confirm Vercel Skew Protection is on.
- PDF with a failing Chinese/Japanese/Korean font can take up to about 15 s longer, because the Latin fonts are now fetched only after the CJK attempt (`pdf-fonts.ts`).
- Privacy page: mention that the service-worker cache also keeps the PDF fonts (next legal review).
- `departAtSchema` checks the instant, `optimizeDepartAtSchema` the written year (`validation.ts`); share one check or comment why.

FINAL 2026-12-04 (Low, not done): the limit notice and its dismissed state are kept until a full page reload, so they carry over from one trip to another (`src/lib/limit-notice.ts`); call `resetLimitNotice()` when the editor mounts if that is unwanted.

To verify by hand:
- After the 2026-12-04 second-batch deploy: on the live site delete a stop and reorder stops (new single-statement SQL, only tested on local SQLite), open a photo, check map dots and trail lines, and that Wikipedia photos appear.
- After the next deploy: download one PDF and check the beige map (A109): route and pins on top, water readable; a drawn fallback map means Mapbox rejected the request. For an exact match with the app map, create a custom Mapbox Studio style and give its `username/style_id`.
- PDF download on a Mac (an old review claimed it may do nothing; unconfirmed, owner had not tested on 2026-12-03).
- Apple Maps link with every stop, on a real iPhone (the multi-`daddr` format is unconfirmed).
- Google Maps link with every stop (up to 11 stops per link; longer trips split into parts).
- Hover photo card stays fully on screen in the Suggestions tab.
- Priority pill (My trip tab: Normal / High / Must) and optimize behavior with a Must-have stop, on a real phone.
- Live site: sign-in, map, suggestions, photo upload, privacy/terms, account deletion, Imperial/Metric setting, Escape key, prewarm speed.

SEC findings 2026-12-02 (review reports in the private notes, Pi only):
- SEC-B-01 (Medium): FIXED 2026-12-02 (option A, uncommitted): anonymous share-page pings are counted in their own monthly row and can only reach 80% `shared-off`, never 95% `all-off` (only signed-in loads count toward `all-off`); the usage pass now carries a signed scope (signed-in `u`, share page `s<keyed hash of token>`, none = anonymous; old three-part passes count as anonymous); a share pass is tied to its token with 100 pings per share link per day (`usage-ping-token-day`); anonymous passes cap at 5 pings (`usage-ping-pass-anon`), signed-in stays 40; privacy page and tests updated.
  - SEC-B-01 re-review fixed 2026-12-02 (uncommitted): RB01-01 (signed-in pass bound to a keyed 96-bit hash of the account plus 30 map-load pings a day per account, `usage-ping-user-day`; owner not exempt because the pass holds no account id), RB01-05 (usage page shows the shared-page row and the combined total), RB01-06 (only 4-part `u`/`s` passes), RB01-07 (privacy wording).
  - SEC-B-01 re-review 2 fixed 2026-12-02 (fix round 3, option A2, uncommitted): RB02-01 (Medium: each account adds at most 150 a month and each address, IPv6 as /48, at most 500 a month to the signed-in all-off counter via `claimSignedMapLoad`; the excess is counted on the anonymous row; account-age rule skipped, the pass holds no account age), RB02-02 (owner exempt from the daily and monthly caps when OWNER_USER_ID is set, by comparing keyed codes; an owner identified only by OWNER_EMAIL is not exempt), RB02-03 (past the per-account daily cap a ping is still 204 and counted on the anonymous row, not refused; 429 stays for per-address and per-pass abuse), RB02-04 (usage page shows percentages against the allowance with the 70/80/95% thresholds and the state label). Owner 70% alert (smallest version): the usage page shows a warning banner when `mapLoadState` is `warn` or worse.
  - Follow-up (Low, not done): an email or log alert at 70% (no third-party service added); a manual reset of the month row; with no trusted proxy all clients share one address key, so the 500 monthly address cap then applies to everyone together (fine on Vercel).
  - F24 (owner decision: fix the other open Lows, then publish them), 2026-12-03:
    - SEC-A-1 (Low): fixed (uncommitted). A `/_next/data/` address wrapped twice was still a `/_next/data/` address when the proxy saw it, after Next had removed one layer; the proxy now answers 404 to any such leftover.
    - SEC-RB01-02 (Low): fixed (uncommitted). Static-map pings drew only on the shared monthly static-image count; share-page pings now stop at 40% of it and each signed-in account at 20 a day (owner exempt when `OWNER_USER_ID` is set).
    - SEC-RB01-03 (Low): fixed (uncommitted). The shared page loaded a live map after its link's 100 daily map-load pings were used; it now shows the stop list then.
    - SEC-RB01-04 (Low): fixed (uncommitted). Static-map pings shared the per-link count with map loads; they now have their own, 30 a day per share link.
    - SEC-B-02 (Low, earlier accepted): fixed (uncommitted; revised by F25). One account could use up the app-wide daily ceilings for Open-Meteo, Overpass and NPS; each account now has a share (4,000 and 2,000 a day, half; NPS 160 an hour, a fifth; owner exempt from the share only), taken all-or-nothing with the app ceiling, and a reached limit is explained to the user.
    - Deploy note (F25 M2): migration 20261203120000 marks stops for a new parking look-up (owner 2026-12-04: deploy without counting first).
    - SEC-B-03 (Low): fixed (uncommitted). Total photo storage was unbounded across accounts and the upload limit was per server instance; there is now a ceiling for all accounts together (`APP_PHOTO_LIMIT_GB`, default 5) and uploads are counted in the database. The daily clean-up removes size records and files nothing uses (F25 L3).
    - SEC-B-04 (Low): fixed (uncommitted). Keyless outbound calls followed redirects; they now refuse them.
- SEC-A-2 (Low, owner decision): public share data hides `visited` but still shows each shot-checklist item's ticked state (the share panel says "including ticked items"). Hide ticks or keep. DECIDED 2026-12-03: keep.
- SEC-C-1 (Low): FIXED in SEC, checkout steps in ci.yml and update-screenshots.yml now set `persist-credentials: false` (YAML parses; scoped re-review: the only change is that line).

Owner's accounts and settings:
- SEC-B-01 recovery (SEC re-review round 3): if maps are ever switched off by the 95% state, the owner can reset it by deleting the month's counter row `budget:mapbox-map-load:<YYYY-MM>` (and `budget:mapbox-map-load-anon:<YYYY-MM>` for the shared-page state) in the database, then maps return at once; check the real Mapbox usage first. The privacy page's "not recorded for the app owner's account" holds only once `OWNER_USER_ID` is set in Vercel (owner action above).
- After the next deploy: copy your account ID from Settings into `OWNER_USER_ID` in Vercel Production and redeploy (a wrong ID means nobody is the owner); sign-up pages left open during the deploy need one reload.
- Check (F22.3): whether Mapbox terms allow keeping drive times for 12 h; the free-service ceiling figures in `src/server/budget-config.ts`; Open-Meteo's free tier is non-commercial only.
- Check: Turso region and backup retention; whether Mapbox terms allow storing search results as stop names and coordinates.
- Native app (F22.1), parked by the owner 2026-12-01 ("keep for later"): run `cargo test` in `apps/native/src-tauri` on a Mac, rebuild, check Maps links, PDF/GPX downloads (two quick PDF downloads) and location; run the Windows workflow after a push; decide download feedback and a Reload menu item; Google-only users cannot sign in on desktop if Google sign-in is enabled; old webview data under the old bundle id can be deleted.
- A100 note: choosing a search result with the phone sheet at full height now lowers it to half.
- Set `CRON_SECRET` in Vercel (any long random string) so the daily photo-cleanup cron works; without it the route does nothing.
- Sign in with Google: create an OAuth client in Google Cloud Console (redirect URI `https://photo-app-pi2o.vercel.app/api/auth/callback/google`), then set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in Vercel. The button stays hidden until both are set.
- Use a separate unrestricted server Mapbox token (`MAPBOX_TOKEN`); URL-restrict the public `NEXT_PUBLIC_MAPBOX_TOKEN`; set a Mapbox spend cap (each PDF download is one static-image request).
- Rotate Vercel Blob credentials and restrict them to Production.
- Delete the duplicate empty Vercel project `photo-app`.
- Replace the GitHub-issues contact link (`CONTACT_URL` in `src/components/legal/LegalPage.tsx`).
- Get legal review of the privacy and terms pages.

Known gaps:
- Suggestion quality: the local places table has no OSM tags; add `wikidata`, `memorial` and `access` to `scripts/extract-places.py`, rebuild, re-import, then filter and boost on them.
- Optional free Flickr API key (`FLICKR_API_KEY`) for the strongest photo counts.
- Google accounts are never auto-linked to an existing password account with the same email.
- Must-have priority is a heavy weight, not a hard block.
- Optimize keeps a saved start time when it costs nothing; otherwise it searches from sunrise (the result is announced to screen readers only).
- CSP: scripts need a per-request nonce (set in `src/proxy.ts`, `'strict-dynamic'`, no `'unsafe-inline'` for scripts); styles still allow `'unsafe-inline'` (Mapbox GL and React inline style attributes). Because of the nonce every page renders per request (the root layout reads `x-nonce`), including `/offline`, whose cached copy replays its own nonce. API responses carry `default-src 'none'`.
- Google-only account deletion re-confirms through Google's account chooser (`prompt=select_account`; `login` is not a documented Google value); existing sessions must sign in once first.
- Header: below 360 px wide the Edit/Export/Share buttons become icons (aria-labels and title tooltips kept) so the trip name and buttons share one row; verified by eye at 320 and 390 px and 320 px with 1.5x text. The icon buttons are 32 px wide by 44 px tall (the text buttons above 360 px are 36 px tall).
- PDF font: full Noto Sans Regular and Bold (about 1.2 MB raw, about 0.6 MB gzipped) are fetched on click; Latin Noto Sans is not subset (only the Japanese file is, with `scripts/subset-noto-sans-jp.py`).
- PDF downloads (C5): Download PDF (Export menu, share page) first opens a themed "Itinerary PDF" dialog and builds the file, then saves it from a fresh tap on the dialog's Download button (`saveBlob` runs synchronously in the click), so Safari no longer sees a download started long after the tap. GPX already saved straight from its tap. Safari's own "allow downloads on this site" prompt may still appear once per site; it is Safari's and could not be tested here (no Safari or iOS device). Owner to confirm on the deployed site.
- Photo uploads: metadata is stripped by a small structural walker (no image library, no re-encode); a JPEG keeps only its EXIF orientation. Pixel data is not decoded, so a file with valid structure but broken pixels is stored as sent.
- Share page `no-referrer` vs a URL-restricted Mapbox token.
- Offline copies: a save that does not fit the browser's storage deletes nothing unless a measured shortfall shows the oldest copies free enough room (they are put back if the write still fails); sign-out, delete-account, sign-out-everywhere and change-password share one awaited sign-out, and an answer without a redirect url (next-auth hides the status of a 500) or with an error/csrf url counts as not signed out.
- Offline copies are cleared on sign-out and when the login or signup page is shown (session ended); they stay while the device is offline.
- Rate limits for login/signup/password/delete and the paid-service routes (geocode, retrieve, reverse geocode, directions, optimize, popularity, place photo, Flickr budget) are in the shared database (paid ones fail closed with 503 if it is down); the rest, including the `/s/[token]` render limit in `src/proxy.ts` (300/min per address), are per instance; no monitoring or alerting yet. `/api/optimize` is capped at 2 concurrent solves per instance (503 beyond) with a 1 s solve budget, so a cut-short search can return a good but not best order (the "Already the fastest order" message is no longer shown for a cut-short search; fixed in 24d259e).
- Photo uploads: JPEG is cut at its first end-of-image (scan data walked forward; APP/COM between progressive scans dropped), so appended images/videos and their metadata are gone; limit 30000 px per side and 50 MP; WebP keeps only VP8/VP8L/VP8X/ALPH/ANIM/ANMF/ICCP. JPEG markers are allow-listed (unknown/reserved markers refuse the file) and more than 10000 segments is refused. Files with no EOI (truncated), padding between segments or DNL (height 0) are refused.
- Flickr: popularity is 10 requests/min per user, at most 5 places each; Flickr calls share an app-wide 3000/hour budget (`flickr-app`), after which counts fall back to Commons (those counts are cached per instance for 24 h like Flickr ones, so scales can mix for a day) and place photos skip Flickr. Rate-limit counter rows are pruned opportunistically and by the daily cron (`sweepSharedLimits`).
- Login lockout is per email and hashed client address (8 failures / 15 min); 50 failures / hour per email refuses only addresses that already failed, and a hard ceiling of 200 failures / hour refuses everyone for that email until the window clears (fixed window, so renewing it can keep the owner off password login; accepted trade-off). IPv6 is keyed by /64. The client address is trusted from proxy headers only on Vercel (`x-vercel-forwarded-for`, else last `x-forwarded-for`) or with `TRUST_PROXY_HEADERS=1` (+ `TRUSTED_PROXY_DEPTH`); otherwise all clients share one address key, so per-IP limits act as global ones.
- Share links and the share PDF omit stop notes; shot notes and the shot list are shared.
- Playwright timezone is not pinned for specs other than the hydration one.
- Start time vs day: the API refuses a `departAt` that is not on the trip's planned day (solar day at the first stop; any instant that is that day somewhere on Earth while there is no stop); an old row that no longer matches is left alone and never blocks other edits. A date change through the API alone moves the start time by whole UTC days (independent of the server's zone); the editor sends the viewer's same local clock time on the new day (kept across a daylight-saving change), falling back to that whole-UTC-day shift when the clock time would land off the new planned solar day. Changing the first stop afterwards can leave a start time off its day (not rechecked). Optimize clamps its start time to the planned solar day (route and editor), so a save is never refused for that; the day check (`updateTrip`) runs only on a `departAt` that differs from the stored one AND falls on a day other than both the stored one's day and the planned day, and never on a value that equals the server's own shift of the stored value on a date change; so a rename plus date change and Undo (earlier value on the stored value's day) of an old off-day row still save, while a move to some new wrong day is refused. When the same PATCH changes `plannedDate`, only the server's shift (or a time on the new day) is accepted.
- Routes that wind more than 360 degrees round a pole get the 400 "too complex" answer. Places already imported at exactly lng 180.0 sit in an unreachable grid column until `import-places` is re-run (new imports wrap to column 0).
- Skills in `.agents/skills` (in git) and `.claude/skills` (local copy, gitignored) reference plugin commands that are not installed.
- `updateTrip` (src/server/trips.ts): fixed in F16 (the write is conditional on the date and start time that were read; a mismatch re-reads, up to 3 times, then 409). The server's own date shift is now whole UTC days, independent of the server's time zone.
- Accepted risks (F16, stress log): signup answers 409 "An account with that email already exists" (needed for the form; login stays uniform); requests with no Origin/Sec-Fetch-Site pass the same-origin check (SameSite=Lax covers browsers); signup `formToken` is reusable for 6 hours (bot deterrent only); bare 405 with an empty body on POST-only routes is framework behaviour.
- `optimizeScheduleExact` and `scheduleCost` (src/lib/optimize-schedule.ts) are used only by tests, as oracles for the heuristic (Opus L8). Kept on purpose.
- `vercel-build` runs `scripts/migrate-turso.mjs` before `next build` (Opus L9), so a build that fails after the migration leaves the live database migrated while the old code stays live. Fine while migrations only add things; never ship a destructive migration in the same push as risky code.
- Optimizer tuning (A70): `DEFAULT_TUNING` in `src/lib/optimize-schedule.ts`; compare settings with `npx vitest run --config scripts/bench-optimize.vitest.mts` (env `CASES`, `MIX=1`, `ONLY=A,H`, `RESULT=<file>`). Road times in the benchmark are a model, so confirm on a real trip.

## T14 findings (2026-11-05, 10 testers; the owner approved all, fixed in F15 except what is listed under "Still open")

Still open after F15: item 9 (search for 9+ stops sometimes returns a worse order) could not be reproduced in 300 fuzz cases, so nothing changed; keep the exact failing trip if it shows up. The 200% text clipping, the 28 px Visited target and the light-hint orphan word were left alone. The shared page now shows visited stops on purpose (F15-11), so anyone with the link sees progress.

Original findings and the F16 accepted item (320x256 landscape with Extra large text: accepted, not changed): `docs/archive/BACKLOG-HISTORY.md`.

## Owner follow-ups moved from HANDOFF.md (2026-12-02)

**Owner follow-ups (not code):** PDF CJK fonts (F3-F6): for text with kana the app loads the Noto Sans JP subset (JIS X 0208 level 1+2, 2.28 MB, Latin Extended/Greek/Cyrillic merged in from Noto Sans); if that file lacks any of the text's characters (e.g. simplified hanzi such as 宫 们 这, or symbols like № ①) the Noto Sans SC file is loaded too and the one missing fewer characters is used (Japanese on ties). Remaining limits: a character in neither file still prints "?"; a text with both simplified-only hanzi and JIS level 2 kanji cannot be fully covered by one font, so the minority prints "?"; Han-only Japanese text (no kana) uses the SC font and can print "?" for JIS level 2 kanji; look at a real PDF in a viewer; try Optimize on the real Yosemite trip (A61: the zigzag is reduced, not eliminated; a 100-case random run showed median drive ratio 2.59 to 1.94 vs drive-only; fallback idea: reject out-and-back orders directly); create a free NPS key (https://www.nps.gov/subjects/developer/get-started.htm) and set `NPS_API_KEY` in Vercel (Production and Preview) and local `.env`; look at the real Mapbox map and a real PDF static map (light pins like `#e0a98a` may have a hard-to-read white label); real-browser geolocation permission flow; L3 (notice fetches may be frozen on Vercel after the response; consider `after()`) and L4 (NPS: only 10 parks, `limit=100` alerts, loose 35 km park matching); known gaps: ticks from the Stops tab list, drawer and OfflineView do not trigger auto-optimize, sparse trailing PDF page, no test for 503 busy with an origin. The macOS `StorageManagementService` process slows tests and causes load-only failures.

**Next steps after FINAL / open owner decisions (not started):** stop/place card covering the sheet header on portrait phones; background refresh of a stale tab; limiter 10,000-key lockout; Mapbox and Flickr cost caps; Google sign-in privacy copy; Mapbox `pk.` token URL restriction and spend cap. Owner follow-ups that are not code are in `docs/BACKLOG.md`. Ask the owner which to take next.

QA sweep leftovers: worktree `.claude/worktrees/qa+full-sweep` and branches `qa/full-sweep`, `worktree-qa+full-sweep` can be deleted. Owner items from the older dated sections (F22.1 Mac checks, `OWNER_USER_ID` step, `CRON_SECRET`, old photo location, Turso region and backups, Mapbox terms) are in `docs/archive/HANDOFF-ARCHIVE.md` under "Moved from HANDOFF.md on 2026-12-02" and in the private notes.

## Open decisions from the QA pass (2026-11-19; copied from the archived report, `docs/archive/reports/qa-2026-11-19/REPORT.md`)

1. Tap targets (P3-002, P4-005): enlarging markers, zoom button, checkboxes and footer links to 44 px changes how the stop list and map look.
2. iOS PWA metadata (P4-001): theme-color changes the browser chrome tint; an apple-touch-icon needs a new image asset.
3. Prisma major upgrade for the 3 high audit findings (`prisma` > `@prisma/config` > `effect`): since cleared by the `effect` override in `9e476ec`; decide only if a major upgrade is still wanted.
4. bfcache (P4-003): would need pages that are not `no-store`, which conflicts with the per-request CSP nonce.
5. Header height for very long names or XL text (P3-003).
6. `POST /api/trips` sent as `text/plain` reaches validation (SameSite=Lax probably prevents cross-site use; not tested cross-site). The 415-unless-`application/json` fix is in the working tree (`src/server/http.ts`), not yet pushed; mark done after the push.
7. Safe-area padding of the portrait bottom sheet on notched iPhones (installed PWA): needs a real device to judge.
Unfixed, low: P4-004 (editor LCP 3.9 s, lazy first thumbnail) and L-001 (email wiped when React takes over the login form, seen once).

## From the FINAL Opus check (2026-12-06), Low or owner decision

- F4 (Low): `reorderStops` (src/server/stops.ts) returns every stop tagged "last edited by <reorderer>", but the database `updatedById` is not changed by a reorder, so the names change back after a reload. Fix: return the stops without `by`, or set `updatedById` in the reorder.
- F5 (Low): the stop conflict check in `updateStopCascade` reads `updatedAt` and then updates, so two editors saving the same stop at once can both pass. Fix: add `updatedAt: row.updatedAt` to the update's where clause (compare and swap) and raise `StopConflictError` on a count of 0.
- F7 (Low): `BUDGET_FRACTION` is 0.8, so a capped product stops at 80% of the allowance, `budget_95` can never fire for capped products and `budget_80` fires when the feature stops. The labels in OwnerSecurityPanel `KIND_LABELS` ("reached 95%") can mislead. Fix: say "of the app's allowed share" or note it in the README budget section.
- F8 (Medium, owner decision): when the repo goes private (A111), the `public/.well-known/security.txt` Contact (GitHub private vulnerability reporting) becomes unreachable for outsiders, and the CodeQL workflow needs GitHub Advanced Security on a private repo, so it fails or uploads nothing and CI shows red. Pick a reachable contact (an email or a form) and drop or gate CodeQL (for example `if: github.event.repository.private == false`).
- F10 (Low): joins and leaves do not change `getTripVersion`, so other members' People lists stay stale until a reload, and the owner's open editor on a solo trip never starts polling when someone accepts an invite (a 409 still protects the data). Fix: add the member count or newest member `createdAt` to the version hash, or poll whenever the trip has members or open invites.
- F11 (Low): listing my invitations and a trip's invites count against the `invite-write` bucket that creating an invite uses, so heavy page reloads could block creating one. Fix: give the read routes their own read bucket.
- F9 (Low, left open): removing every tag character (U+E0000-E007F) turns subdivision flags (England, Scotland, Wales) in names into a plain black flag. Optionally keep tag characters that follow U+1F3F4.

- SEC3 A-1 (Low): the stop-move limit can stretch to about 2x through a race between the move check and the update, and a forced take-then-release at a window edge. Fix: take the slot inside the update transaction and release into the slot's own window. Own trips only.
- SEC3 A-3 (Low): a recipient's invitation list shows only the newest 10 and the pending cap is per inviter, so a few accounts can push a real invitation off the list. Nuisance only.
