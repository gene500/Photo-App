# Photo Op Planner

A web app for planning photo ops: plot a route, discover and curate scenic/photo-worthy stops along it, and see the best time of day to shoot each one.

Live site: <https://photo-app-pi2o.vercel.app>

## Contents

- [Setup](#setup)
- [Desktop app (macOS and Windows)](#desktop-app-macos-and-windows)
- [Offline mode and offline copies](#offline-mode-and-offline-copies)
- [Text, photo and search rules](#text-photo-and-search-rules)
- [Scripts](#scripts)
- [Optimize route](#optimize-route)
- [Trip tools](#trip-tools): shot list, alternatives, settings, sharing, export
- [Photos and suggestions](#photos-and-suggestions)
- [Weather and light-window forecast](#weather-and-light-window-forecast)
- [Monthly API budgets](#monthly-api-budgets)
- [Privacy policy and terms](#privacy-policy-and-terms)
- [How best time is computed](#how-best-time-is-computed)
- [Tunables](#tunables)
- [Deploying to Vercel](#deploying-to-vercel)

## Setup

```bash
npm install
cp .env.example .env
```

Fill in `.env`:

| Variable | Notes |
| --- | --- |
| `NEXTAUTH_SECRET` | Generate one with `openssl rand -base64 32`. |
| `NEXT_PUBLIC_MAPBOX_TOKEN` | The public `pk.*` token used by the browser map. Create a Mapbox account and token at [account.mapbox.com](https://account.mapbox.com). |
| `MAPBOX_TOKEN` | Used server-side for Directions, the Matrix API (route optimization) and Geocoding. It can be the same `pk.*` token. |
| `FLICKR_API_KEY` | **Optional**, server-only secret. Without it the app uses Wikimedia Commons + Wikipedia only (see [Photo sources](#photo-sources-attribution-and-licensing)). Flickr now restricts API keys to Pro accounts, so expect to leave it unset. |
| `NPS_API_KEY` | **Optional**, server-only. A free National Park Service API key; without it Optimize skips park closure alerts (opening-hours notes need no key). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | **Optional**. Google sign-in; the Google button is hidden unless both are set. |
| `OWNER_USER_ID` | **Optional**. The owner's account ID (shown under Settings, Account). The owner is exempt from per-user and per-address API budget limits and can open `/settings/usage`; when set it alone decides who the owner is. **Recommended: set this.** |
| `OWNER_EMAIL` | **Optional**. Used only when `OWNER_USER_ID` is unset: the owner's account email (case-insensitive), and only for an account that signed in with Google (Google verifies the address; a password account with that email is never the owner). If the owner's account is a password account, set `OWNER_USER_ID` instead. With both unset there is no owner. |
| `APP_PHOTO_LIMIT_GB` | **Optional**, server-only. Ceiling in GB for the stored photos of all accounts together (default 5; 0 pauses new uploads). |
| `CRON_SECRET` | **Optional** locally (needed on Vercel). Bearer secret for `/api/cron/photo-cleanup`; without it that route answers 404. |
| `DATABASE_URL`, `NEXTAUTH_URL` | Already have working local defaults in `.env.example`. |

Then set up the database and start the dev server:

```bash
npx prisma migrate dev
npm run dev
```

## Desktop app (macOS and Windows)

`apps/native` is a small Tauri 2 shell: a native window around the live site (<https://photo-app-pi2o.vercel.app>). It is for the owner's own use. Nothing is built into it except the window, so it needs an internet connection (no offline copies of the site) and always shows the current deployed version. Links to other sites open in the default browser. Downloads the app starts (the PDF and GPX exports) are saved to your Downloads folder under the suggested name; an existing file is never overwritten (a number is added, for example `trip (1).pdf`), and downloads that do not come from the app itself are refused. The app shows no message when a download finishes or fails, so check the folder. If the window stays blank or shows a connection error (for example, you opened it with no connection), quit the app and open it again. The Mac app is only ad hoc signed (no Developer ID signing or notarization).

**Mac (universal, Apple Silicon and Intel).** Rust is required (`rustup`, plus `rustup target add aarch64-apple-darwin x86_64-apple-darwin`).

```bash
cd apps/native
npm ci
npx tauri build --target universal-apple-darwin
```

The app is `apps/native/src-tauri/target/universal-apple-darwin/release/bundle/macos/Photo Op Planner.app` (a `.dmg` is next to it under `bundle/dmg`). Copy the `.app` to `/Applications`. If macOS blocks it (for example on another Mac), try to open it once, then go to System Settings, Privacy & Security, and choose Open Anyway (on macOS 14 and earlier you can instead right-click the app and choose Open). If macOS says the app is damaged and offers no Open Anyway button, and you trust where your copy came from, run `xattr -dr com.apple.quarantine "/Applications/Photo Op Planner.app"` in Terminal. Not yet tried on a real Mac: downloads, links to other sites and Start from my location. Before relying on them, download a PDF and a GPX file and check that both land in Downloads, open a trip's Google Maps link and check that it opens in your browser, and run Optimize route with Start from my location on for a trip planned for today.

**Windows.** The installer is built on GitHub, not locally: run the "Native Windows installer" workflow (`.github/workflows/native-windows.yml`) by hand from the Actions tab, or push a tag that starts with `native-v`. When it finishes, download the `photo-op-planner-windows` artifact (an NSIS `.exe`). This workflow has not been run on GitHub yet. The installer is unsigned, so Windows SmartScreen warns: choose More info, then Run anyway. The run's summary page lists the installer's SHA-256; to check that your copy matches, run `Get-FileHash` on the downloaded `.exe` in PowerShell.

## Offline mode and offline copies

### Offline mode (canned data)

Run against canned data with no network calls to Mapbox or Overpass (no tokens required):

```bash
EXTERNAL_APIS_FAKE=1 NEXT_PUBLIC_MAP_FAKE=1 npm run dev
```

- `EXTERNAL_APIS_FAKE=1` swaps in canned Mapbox Directions/Matrix/Geocoding and Overpass responses server-side.
- `NEXT_PUBLIC_MAP_FAKE=1` swaps the Mapbox GL map for an offline preview panel client-side.

### Offline copies of trips (PWA)

Open a trip while online and a read-only copy is kept in this browser.

- **What is kept:** localStorage, the 20 most recent trips, saved shortly after each change. The share token and uploaded photo URLs are never stored.
- **What you can browse offline:** open `/offline` to see the saved trips: stops, notes, shot lists, planned date and each stop's best light window.
- **What is missing offline:** there is no map (Mapbox terms forbid storing tiles) and no drive times (they need the routing API).
- **Clearing:** copies are cleared on sign-out and whenever a different user signs in on the device. Until then they are stored as plaintext in localStorage (anyone with access to the browser profile can read them), so sign out on a shared device.
- **Sign-out details:**
  - Sign-out also switches saving off so a pending autosave cannot bring a copy back, and the login page wipes any leftovers.
  - Sign-out also revokes that session's token on the server (each token carries a random `sid`; a signed-out `sid` is recorded in the existing `RateLimitCounter` table and refused by the session check; the next token refresh also stamps the token with session version -1, so a re-issued copy stays refused after the record expires), so a copied cookie stops working. Other server instances may accept a signed-out cookie for up to 15 s because of the per-instance cache. The user's other devices stay signed in. Tokens issued before `sid` existed cannot be revoked this way and end on expiry, password change, sign out everywhere or account deletion.
  - Sign-out is refused while the device is offline (with a message to reconnect first), because it could not end the session on the server. Nothing is cleared in that case.
  - The same holds when the server does not confirm the sign-out (an error answer): the copies stay and the button can be pressed again.
  - Delete account, sign out on all devices and change password finish with the same awaited sign-out and show an error with a retry if it fails.
- **Storage full:** a save that does not fit the browser's storage first measures the free room and only then drops the oldest other copies it needs. If even that cannot make room, nothing is deleted.

**Service worker.** `public/sw.js` is a minimal service worker (registered at scope `/` in production builds, or in dev with `NEXT_PUBLIC_SW=1`, which the e2e server sets).

- It caches only the `/offline` page, `/_next/static` and `/icons` assets and the PDF fonts (`/fonts/*.ttf`). `/offline` is a dynamic route: it is rendered per request so it carries the CSP nonce, and the worker caches that rendered copy.
- The cached `/offline` page is fetched again when a new build is deployed (on Vercel the worker's address carries the commit, `/sw.js?build=…`, from `VERCEL_GIT_COMMIT_SHA`) or when the copy is over 6 hours old. A cached font is used as is and checked for a changed file once it is over a day old.
- It never touches `/api/*` or `/s/*` and never stores authenticated pages.
- A failed navigation falls back to `/offline`.
- `src/app/manifest.ts` makes the app installable. The icons in `public/icons` are generated by `node scripts/generate-icons.mjs` (no dependencies).

## Text, photo and search rules

### Name and notes characters

- Trip names, stop names and shot-list items are one line: a tab or newline becomes a single space.
- Other control characters (C0, DEL, C1), bidi marks/overrides/isolates (LRM, RLM, ALM, ...) and U+2028/U+2029 are removed (not rejected) on the server.
- A name must keep at least one visible character (zero-width characters alone do not count).
- Notes and shot notes keep newlines and tabs but lose other control characters.
- Names that come from OpenStreetMap or Mapbox are cleaned the same way and cut to the limit without splitting a surrogate pair (an emoji ZWJ sequence can still be cut between its parts).
- Because the text is cleaned rather than refused, an older stored value with such a character never blocks an unrelated edit.
- Helpers live in `src/lib/text.ts`.

### Reference photo uploads

The server walks each JPEG, PNG or WebP file (`src/server/photo-sanitize.ts`, no image library).

- The contents must match the declared type and have a valid structure.
- A side over 30000 px or more than 50 megapixels is refused.
- Metadata is dropped before the file is stored:
  - EXIF (including GPS), XMP, IPTC, comments (also those between progressive scans), PNG text/time chunks.
  - Unknown WebP chunks (only VP8/VP8L/VP8X/ALPH/ANIM/ANMF/ICCP are kept).
  - Anything after the end of the image (a JPEG is cut at its first end-of-image, so an appended second image or a motion-photo video is gone).
- Pixels are copied, not re-encoded. A JPEG keeps only its EXIF orientation so a rotated phone photo still shows upright. The colour profile (ICC, up to 1 MiB) is kept; it can name the device maker.
- Photos uploaded between 2026-10-06 (upload shipped) and 2026-10-17 (sanitizer shipped) were never cleaned and are not re-sanitized; they may still carry GPS and camera details. The privacy page says so; deleting and re-uploading removes them.

**Storage limit (2 GB per account)** (`src/lib/photo-rules.ts`, `src/server/photo-quota.ts`, table `PhotoFile`):

- Each stored photo's size is recorded, linked to the account (`photoUrl`, `userId`, `bytes`). Usage is derived each time: recorded sizes of the photos the account's stops point at, plus uploads reserved in the last 15 minutes.
- Check and reserve is one SQL statement, so two uploads cannot both take the last space. A replacement counts new minus old; a replacement no bigger than the old photo is always allowed.
- Over the limit: 413 "You have reached your 2 GB photo storage limit. Remove a photo to make room." 503 (Retry-After 30) when only unmeasured older photos stop it from fitting (storage unreachable, or older photos still being added up).
- Older photos have no record: each upload asks storage for up to 200 unmeasured sizes (10 in parallel, 8 s) and saves them; anything still unknown counts as 5 MiB.
- The size record is removed with the photo, the stop, the trip or the account (also when file removal is queued for retry).
- All accounts together also have a ceiling: `APP_PHOTO_LIMIT_GB` (server env, default 5; 0 pauses new uploads), summed over every recorded size and checked in the same statement. An upload that fits the account but not the ceiling answers 507 "Photo uploads are paused because the app's photo storage is full. Your photo was not uploaded." and logs a line for the owner; a replacement no bigger than the old photo is still allowed. The owner is not held to this ceiling (the 2 GB account limit still applies, and their photos count in the sum). Older photos not yet measured and files waiting for removal are not in the sum. A size record that no stop uses and no upload is still saving (left by an interrupted request) counts until the daily clean-up removes it and its file (up to 100 a run; needs `CRON_SECRET`).
- Upload attempts (20 per 10 minutes per account) are counted in the database, so the limit holds across server instances (in memory only if the database counter fails).

### Place search

The search bar finds landmarks, viewpoints and other points of interest by name ("Horseshoe Bend", "Griffith Observatory"), plus towns and addresses. It uses the Mapbox Search Box API.

- `GET /api/geocode?q&session[&proximity]` calls `suggest` (5 results, `types=poi,address,place,locality,neighborhood`) and answers `{ suggestions: [{ name, subtitle?, mapboxId?, lat?, lng? }] }`, points of interest first (stable: Mapbox's order is kept within a group).
- A trip with no stops uses its name to frame the map: `GET /api/locate` looks the name up ("Arches National Park", "LA", "Utah") and the map moves and zooms to that area. The name only moves the map; it never adds a stop (a park's centre would drag the optimized route across the park). A failed lookup does nothing.
- Suggestions carry no coordinates, so picking one calls `GET /api/geocode/retrieve?id&session`, which answers `{ place }` named like "Horseshoe Bend, Page, Arizona".
- The client makes one uuid `session` per search (shared by every suggest and the retrieve, which Mapbox bills as one) and renews it after a pick or when the search is cleared.
- If `suggest` fails, the old v6 forward geocoder answers instead. Its rows already carry `lat`/`lng`, so no retrieve is needed.
- Both routes need sign-in, are rate limited (`geocode`, `geocode-retrieve`, 60/min) and cache for 10 minutes.
- In fake mode `suggest` returns canned landmarks that match the query plus the old fake address.

### Confirm dialogs

Deleting a trip or a stop asks through an in-app, themed dialog (`src/components/ui/Dialog.tsx`, `useConfirm` in `ConfirmDialog.tsx`), not the browser's `window.confirm`.

- Cancel is focused first, Tab stays inside, Escape or a press on the backdrop cancels, and focus returns to the button that opened it.
- Only one confirm is open at a time.

## Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `next dev` | Start the local dev server |
| `build` | `next build` | Production build |
| `start` | `next start` | Serve the production build |
| `vercel-build` | `node scripts/migrate-turso.mjs && next build` | Vercel build: migrate Turso, then build |
| `test` | `vitest run` | Unit/API tests |
| `test:watch` | `vitest` | Unit/API tests in watch mode |
| `e2e` | `playwright test` | Playwright end-to-end suite |
| `e2e:server` | `node scripts/e2e-server.mjs` | The e2e server (fresh `e2e.db`, fake externals, port 3100); Playwright starts it for you |
| `lint` | `eslint --max-warnings 0` | Lint the codebase |
| `typecheck` | `next typegen && tsc --noEmit` | Type-check the codebase |
| `db:migrate` | `prisma migrate dev` | Apply/create Prisma migrations |

Limits: trip name 120 characters, stop name 200, stop notes 5000, 100 trips per user, 25 stops per trip.

## Optimize route

The **Optimize route** button (on the **My trip** tab; 2+ stops) reorders the stops for the shortest total drive time.

- The first stop stays the starting point and the last stop is free (an open path, not a round trip).
- The server (`POST /api/optimize`) asks the Mapbox Matrix API (`directions-matrix/v1/mapbox/driving`, `annotations=duration`) for pairwise drive times, then solves the order in `src/lib/optimize-order.ts`: exact (Held-Karp) for up to 12 stops, nearest-neighbour plus 2-opt/or-opt above that.
- The Matrix API allows at most 25 coordinates per request, which matches the app's 25-stop limit.
- **Undo** restores the previous order until the stops change again.
- With exactly 2 stops there is nothing to reorder, so Optimize only marks the trip optimized.

### The My trip tab

The panel has three tabs: **Stops** (the places to go), **My trip** and **Suggestions**.

**Stops tab**

- A row shows only a small rounded photo (your upload, else the place's photo loaded when the row scrolls into view, else a placeholder), the name, the drag handle and Delete.
- Visited, times and weather are on My trip.
- A swap's "Swapped X for Y" note with **Undo swap** shows on both Stops and My trip.

**My trip tab**

- It holds the start time, **Optimize route** and Undo, the route totals (`62 mi · 1 h 0 min`) and the itinerary.
- The itinerary has one row per stop with its number inside a **Visited** checkbox (tick a stop when you have been there), name, Start/End badge and, for a stop with a best light, the **Priority** pill (Normal / High / Must).
- Once the route is optimized each row also shows the light window or arrival, the weather and any poor-light warning.
- Before that the totals read "Optimize the route to see drive times and the route line". If the stops or their settings changed since, it reads "Your stops changed. Optimize again to see the route."
- The panel's collapsed one-liner shows the stop count and drive time only while optimized.

**Map**

- The editor map draws no route line until the trip is optimized (Export still uses the real route).
- Before that the stops are bold numbered discs (`STOP_MARKER_CLASS`), clearly unlike the small faded suggestion dots, and the map frames the stops.
- The public share page keeps its line: it is rendered fresh on every load from the saved stop order, so it always follows the owner's latest Optimize (it does not auto-refresh; reload to see a change).

### Hikes and parking-lot routing

When a stop has a hike (a mapped trail to it), the car is routed to the parking lot the walk starts from, not to the stop itself.

- **Lookup order** (`src/server/hike/service.ts`): OpenStreetMap first, with parking lots (nodes, ways and relations) preferred and trailhead markers second; only then National Park Service trails (no lot) and, last, the walk from a trail dead end (no lot). A dead end is never a parking place.
- **What counts as a lot:** within 2.5 km of the stop (a true circle by straight-line distance; the query box is clamped to valid latitudes and longitudes and its corners are cut off), within 150 m of a trail, nearest by walking distance first, and at most 5 km of walking (`LOT_MAX_WALK_M`, applied to lots and to trailhead markers alike); a lot farther than that is skipped and trailhead markers are tried, and a marker farther than that is skipped too (the walk then starts at a trail dead end and the car goes to the stop itself). Parking tagged `access=private|no|customers|permit` or `parking=street_side|lane|underground` is never a lot. Lot names are stripped of control and bidi characters and cut to 120 characters (without splitting an emoji) when saved and again when read; a name with nothing visible (only zero-width characters) is saved and read as no name, and the itinerary then says "the parking lot". When Overpass answers that a dense area is too big for one query, a second mirror is asked once: only if it also says so does the lookup finish as "no lot" (saved); if the second mirror answers normally its answer is used, and if it fails the lookup counts as failed and is retried later. A lot within 150 m of the stop is not a separate drive: the stop keeps routing to itself. The lot may be on a different road than the stop; there is no extra Directions check.
- **Moving a stop on the map:** Stop markers on the trip map are locked, so panning cannot move a stop by accident: they can be dragged only while the **Move stops** toggle (the four-arrow button to the left of Zoom to fit, or under it on short screens, where both stand left of the zoom buttons; shown once the trip has stops) is on. It starts off on every load and is not saved; turning it off in the middle of a drag puts the marker back without saving, and so does releasing a mouse drag off the map (over a button, the search box or the trip panel). Clicking, tapping and keyboard use of markers and reordering the list work either way, and shared links and the simple preview cannot move stops at all.
- **The saved access point:** the editor calls the owner-only `POST /api/stops/:id/access` after a stop is added, and for stops not yet looked up when a trip opens (3 at a time). The result is stored on the stop (`access`: lot coordinates, its OpenStreetMap name and the walk length in metres; `accessResolvedAt` marks a finished lookup, with or without a lot). A failed lookup (service down) saves nothing and is retried on the next open, and again when the browser comes back online. Optimize (manual and automatic) waits for pending lookups, at most 8 s, so it orders by drive times that include the lots; the first route request goes out at once, and while lookups are still pending later ones wait 1.2 s after the last change (at most 5 s since the first change held back), so lots that arrive close together cost one request. Moving a stop or swapping in an alternative clears the access point, and it is looked up again; a stop whose move is still being saved counts as pending for Optimize. Dragging a stop again before the first save answers is safe: only the answer to the latest move sets the position, and a failed older save never rolls back a newer one.
- **Where it is used:** editor directions, Optimize and the public share page all route through `routePoints` (`src/lib/route-points.ts`), which uses the lot coordinates. Stop markers stay at the stop; every stop with a lot also shows a green "P" marker at it on the editor and share-page maps, with the lot name beside it (cut to 18 characters; "Parking" when unnamed; lots within 30 m merge into one "Parking ×N" marker; lots chain: one within 30 m of ANY member joins, whatever the order; labels hide below zoom 11 and wherever they would overlap an earlier one (the selected lot wins; the P stays; `hiddenLotLabels`); the P is drawn below the stop markers and to the lower right of its point so a stop number stays readable; the selected stop's marker is larger; plain DOM markers, not clickable, `src/lib/lot-markers.ts`), and the dotted hike line starts there. The stop card, stop drawer and My trip rows, the offline copy (`OfflineView`, with the walk time, no arrival times), the itinerary, PDF and share view say "Park at <name>, walk <distance> (~N min) to <stop>"; the share popover lists the parking spot among what the link shows.

- **Road end and trail (stops with no lot):** a stop that has no parking lot and is more than 100 m from a road is routed to the nearest road a trail connects it to (`src/server/hike/road-end.ts`, `road-end-lookup.ts`, OpenStreetMap via Overpass, 5 km search). The access point is then a "Road end" (`kind: "road-end"`, stored with `accessTrail`, a capped polyline) and behaves like a lot everywhere: the car goes there, the stop card, My trip, share page, itinerary and PDF say "Park at Road end, walk ...", and the walk time is in the schedule (4 km/h). The trail is drawn dashed (`#8c6a35`) on the editor, share and static PDF maps; where no trail is mapped the line is straight and the text says "no mapped trail". When OpenStreetMap has no mapped trail, one Mapbox walking request can supply the line; it counts against the monthly Mapbox budget (user share and global). The result is stored once per stop (moving the stop clears it), so viewing never costs a lookup; a failed lookup is retried, never stored as "no road". A real lot always wins over a road end. Roads a car cannot be left on are never chosen (tunnels and covered roads are ignored; motorways and links, `motorroad=yes`, one-way or expressway trunks, destination/customers roads and roads whose car access is no/private/forestry/agricultural/delivery/military/emergency/permit; bridges and building passages count as near a road but are not a parking point). Trails respect `foot`, else `access` (private, customers and no are rejected). With no parkable road within 5 km there is no access point. Without a mapped trail the point is named "Nearest road" (with one it stays "Road end"). A route longer than 5 km, or Mapbox answering NoRoute, saves "Nearest road" with no walk length and no line; the text says "No known walking route to <stop>, so no walk time is included". When the service cannot tell (NoSegment, InvalidInput, an ends-far-from-the-points route) the straight-line length is kept and worded "walk at least <d> (~N min) to <stop> (straight line, no mapped trail)". A lookup that outlasts the request saves its own result (the access route hands the running work to `after()`). Stops that had already finished with no parking lot before road ends existed are looked up once more on their next open: migration `20261123230000_stop_road_end_backfill` clears their finished mark. Migration `20261123140000_stop_road_end`.
- **Walk time** (`src/lib/walk-time.ts`): the walk from the lot to the stop is part of the plan. One-way minutes = the saved walk length (metres) / 66.7 m per minute (4 km/h), rounded up to the next 5 minutes (a 1.9 km walk is 30 min); no saved length means no walk time. It is a flat estimate: it ignores elevation, surface and rests, so a steep trail takes longer. The car reaches the lot at the time the drive says; the stop (the subject) is reached one walk later; the stop's Time here is spent there; the car leaves the lot walk + Time here + walk after arriving, and the next drive starts then. So a stop with a lot adds twice its walk before the next leg. "Arrive ~" on the stop cards, the share page and the PDF is the time at the stop; the itinerary, PDF and share page also say when the car reaches the lot ("Park at North lot ~5:17 AM, walk 1.2 mi (~25 min) to Viewpoint"). Light checks (best-time window, "Misses sunrise by N min", dark visits, opening-hours notices) and Optimize use the time at the stop, not at the lot; Optimize receives each stop's one-way walk minutes (`walkMinutes`, optional, 0-300; an older client without it is planned as before) and searches start times back by the first stop's walk plus the longest walk to a light-constrained stop (so a long walk to a sunrise stop still finds a start that meets the light); the missed minutes it reports are those of the start it returns, rounded by the same `roundMissMinutes` the editor uses. The share page's fallback drive times (no routing) are estimated between the lots. Route geometry and drive times are unchanged, and a lot arriving only recomputes the times (it does not make the trip "changed since Optimize"). Nothing new is stored.
- **Sunrise and sunset maths** (Optimize light windows, the sun lines) use the same lot coordinates; a lot is a few km at most from the stop, so the times shift by seconds.
- Share-page viewers never trigger lookups or writes. The lookup sends the area around the stop to OpenStreetMap (Overpass) and NPS, as the hike lookup already did; for a stop far from any road with no mapped trail, the stop and its nearest road end also go to Mapbox for walking directions (see Road end above).

### Light-aware optimization

Each stop has a **Best light** (Any, Sunrise, Golden hour, Sunset; default Any) and a **Time here** in minutes (0-480, default 30), both edited in the stop drawer. Escape closes the drawer; with unsaved edits it asks first (Discard edits / Keep editing) instead of throwing them away.

Stops added from a viewpoint or peak suggestion start as Golden hour; attractions and manual stops start as Any. When any stop has a preference, **Optimize route** chooses the visiting order *and* the departure time (`src/lib/optimize-schedule.ts`):

- **Light windows.** A stop's good light is a window on the solar day it is reached.
  - Sunrise = 20 min before sunrise until the end of morning golden hour.
  - Sunset = start of evening golden hour until 20 min after sunset.
  - Golden hour = both.
  - In polar day or night there is no window and no constraint.
- **Score.** Total drive seconds + 20 x minutes of missed light (a missed minute costs 20 s of driving; changed from 60 in A70 because Normal stops were buying long out-and-back detours). A route whose drive exceeds 1.3 x the shortest drive-only order (1.6 x when, under Priority focus, a High or Must stop has a light preference) pays 4 s for every extra second, so light alone never justifies a big detour. For a Normal stop a miss counts in full up to an hour, then at 0.2 per extra minute, so a stop that cannot get its light anyway does not buy a long detour; High and Must stops are not capped. A minute in the dark counts three times a missed minute. A visit counts as met if `[arrival, arrival + time here]` overlaps a window; otherwise the miss is the gap to the nearest window.
- **Search.**
  - Departures tried: the default (sunrise at the first stop) plus every 15 minutes from 1 h before it to 14 h after it.
  - Up to 7 free stops (8 total) the search is exact over all orders (8 stops held the server for about a second per request).
  - Above that it is a deterministic local search (swap, 2-opt, or-opt) seeded from nearest-neighbour and sunrise-first/sunset-last orders.
- **Daylight.**
  - A visit that falls wholly in the dark (outside sunrise to sunset and outside the stop's own preferred light) is penalised like a missed window, weighted by the stop's priority, so the departure moves to keep stops lit.
  - Under Time focus dark visits are only reported, not penalised.
  - The result names them ("Can't fit 2 stops in daylight: ...").
  - A stop with no sunrise or sunset that day (polar day or night) gets no daylight rule and is named in the note ("No sunrise or sunset that day at ..., so no daylight rule applies there."). It also does not make the start move, even when it asks for sunrise or sunset light.
  - A visit is checked against the solar day it arrives on.
- **Visited stops.** Once stops are marked visited, Optimize re-plans only the stops after the last visited one and keeps the start time the editor shows (`fixDeparture: true` in the request). It does not search for a new start.
- **Re-optimize when I tick a stop (Settings, per device, on by default).** About 600 ms after you tick or untick a stop, Optimize quietly re-plans the stops not yet visited: no busy state, no error message, Undo available. It only reorders: it never moves the start time. A manual Optimize cancels or waits for a quiet run, and a tick during a manual run is queued until it ends.
- **Start from my location (Settings, per device, off by default).** When on, clicking Optimize asks the browser for your position (never on page load) and the drive starts there, so the first stop is chosen too. It is used only when nothing is visited yet, the trip is planned for today (your local date) and the position is within 500 km of a stop; otherwise it is left out (a short note says so when it is far away or unavailable). The position is sent for that one request only, is not stored or logged, and the Matrix response is not cached. If the browser never answers the permission prompt, Optimize carries on without it after 10 s. It cannot be combined with a fixed start time.
- **Heads-ups.** Optimize also lists notices for your stops from free public data, shown under the button and in the status note: National Park Service alerts and closures near a stop (needs the optional `NPS_API_KEY`; only for a trip within about two weeks) and OpenStreetMap opening hours at the estimated arrival time ("Probably closed at arrival"). Only coordinates and the date leave the server, and the lookup never blocks or fails Optimize (3 s limit). The local time comes from a small bundled time-zone grid (`@photostructure/tz-lookup`, no network; coarse near borders), falling back to an estimate from the longitude when the zone is unknown, so a "closed" note is only given when the place is closed throughout a 2.5 hour margin around the estimate, and a closed day is never named close to midnight. Only simple hours are understood (for example `Mo-Fr 09:00-17:00; Sa 10:00-14:00`, `24/7`, overnight ranges); anything else is ignored. Park matching is by nearby coordinates and can miss or mis-match small sites.
- **No preferences.** It is exactly the shortest-drive order and the departure stays at the start time the editor shows (now on the planned day, or the saved start time).

**Start time and results**

- The chosen departure is saved on the trip (`departAt`); the panel has a **Start time** field (it shows "Now" until a time is saved) with **Reset to now** once a time is saved.
- A start time you already saved is kept when it costs nothing (it is tried first and wins ties); the search window still follows sunrise.
- The result (moved start time, stops that cannot be fitted, heads-ups) is shown in a short note under the button and announced to screen readers.
- **Undo** restores the previous order and departure.
- Each row shows the window and arrival, or "Misses sunset by 40 min".

**Optimize focus (Settings, per device).** Settings has an "Optimize route" section (`/settings#optimize`, also reached by the gear button beside Optimize route) with **Priority focus** (default) and **Time focus**.

- Priority focus weights missed light by each stop's priority (Normal 20 s of driving per missed minute, High 480, Must 60,000: the Normal weight can change, High and Must keep their strength), so the route may be longer to fit in higher-priority stops.
- Time focus weights every stop the same, so the shortest schedule wins.
- The choice is sent as `focus` to `POST /api/optimize`. It only matters for stops with a best-light preference.

**Sun position.** Once a stop has an arrival time, My trip shows a line such as "Sun SW, 34° high" (`describeSunPosition` in `src/lib/sky.ts`), or "Sun below the horizon". The light hint reads like "Sunset 6:10-7:40 PM · arrive 6:25 PM", wrapping on narrow screens.

## Trip tools

### Shot list per stop

The stop drawer has a **Shot list** section: free-text **Shot notes** (up to 2000 characters) and a checklist of up to 20 shots (1 to 120 characters each).

- Type a shot and press Enter to add it, tick it off, or delete it with the x.
- It saves with the rest of the drawer (only changed fields are sent).
- The selected-stop card shows "2/5 shots" when the list is not empty.
- The uploaded stop photo is the **Reference photo**.
- Stored as `shotNotes` and a JSON `shotChecklist` column (additive migration).

### Alternative stops

Open a stop's details and press "Find alternatives" to list up to 8 photo spots within 10 km of it (same ranking, popularity caption and thumbnail as suggestions; spots within 100 m of any current stop are left out).

- "Swap in" replaces the stop's name and place in place. Its order, notes and shot list are kept, while it becomes unvisited, `suggested`, and loses its uploaded reference photo (that file is deleted, as the old photo no longer matches the place).
- The route, arrival times and weather refresh.
- A "Swapped A for B · Undo swap" row appears in the stop list. Undo restores the previous name, place, source and visited flag (not the deleted photo) and is forgotten on reload or when the stop moves.
- `POST /api/suggestions` accepts an optional `radiusKm` (1 to 30, with `around` only).

### Settings (per device)

`/settings` (login required; gear icon in the trips/editor header) stores display preferences in this browser's localStorage under `rtpp.settings.v1`. The settings themselves are not stored on the server (two values, the Optimize route focus and the default time at a stop, are sent with the request that uses them) and need no DB change. The app works with storage blocked; changes then last for the visit.

- **Theme:** System / Light / Dark.
- **Text size:** Default / Large (112.5%) / Extra large (125% of the root font size).
- **Reduce motion:** the device's own preference is always honoured too.
- **Distance:** km / mi.
- **Time format:** System (the en-US 12-hour clock as before), 12h, 24h.
- **Map style:** beige recolour or the stock Mapbox style (read when the map loads).
- **New stops:** minutes for a new stop (0-480) and whether suggested stops get an automatic best light or "any".
- **Account:** clear saved offline copies, the signed-in email, sign out, reset to defaults.

How it applies:

- An inline script in the root layout `<head>` (constant string) sets `data-theme`, `data-text-size` and `data-reduce-motion` on `<html>` before first paint, so every page including `/s/*`, `/offline` and `/login` honours them.
- `globals.css` lets an explicit `data-theme` beat the OS colour scheme (and Tailwind's `dark:` variant follows it).
- Changes made in another tab apply live.

### Read-only share link

The **Share** button in the trip header creates a link (`/s/<token>`) anyone can open without an account.

**What the page shows**

- The map with numbered pins and a straight route line.
- The stops with their shot notes and shot checklists, ticked items included (these ARE visible to anyone with the link; the private stop notes are not).
- The trip name, planned date and start time; per stop: name, exact location, parking spot or road end with its trail line and walk, light preference, priority, time planned there and whether it came from a suggestion (marker colour). The "Visited" tick is NOT shared (`toPublicTripDto` leaves it out), so a viewer cannot follow the owner's progress.
- Estimated arrival and light hints.

**Links**

- **Revoke link** kills it at once (the URL then 404s); sharing again issues a new token.
- The token is 32 random bytes (43 base64url chars) stored in `Trip.shareToken` (nullable, unique; additive migration `20261010120000_share_token`).
- Owner-only API: `POST /api/trips/[id]/share` (create or return the existing token) and `DELETE` (revoke).

**What is hidden**

- The public page reads a dedicated sanitized DTO (`toPublicTripDto`): no email, user id, database ids, uploaded photos or stop notes.
- Shot notes and the shot checklist (with ticks) are shared and visible to anyone with the link; the private `notes` are omitted from the page and its PDF.
- The page is `noindex, nofollow` with `referrer: no-referrer`.

**Route**

- `/api/directions` stays login-only, but the share page fetches the real driving route on the server (`routeFor` in `src/app/s/[token]/page.tsx`).
- Straight lines and distance-based time estimates are only the fallback when routing is unavailable.

### Login lockout

Failed logins are counted per email and hashed client address (8 per 15 minutes), so someone guessing a victim's password locks out only their own address; the owner can still sign in from elsewhere.

- A per-IP limit (30 attempts per 15 minutes) still applies.
- After 50 failures per hour per email only addresses that already failed for it are refused.
- Guesses against one account are therefore bounded by the per-IP limit plus a hard ceiling: at 200 failures per hour an email refuses every address (the owner included) until the window clears.
- **Trade-off:** a determined distributed attacker can lock the owner out of password login for as long as they keep spending about 200 failures per hour (the window is fixed, so they can renew it every hour; Google sign-in is unaffected), in return for a firm bound on guessing.
- The client address comes from proxy headers only where they can be trusted (see [Client address and proxies](#cautions)); elsewhere all clients share one address key.
- Counting happens before the bcrypt check; bodies over 16 KB are refused.

### Export and navigation links

The **Export** menu in the trip header (enabled with 2+ stops) downloads a GPX 1.1 file and opens the trip in Google Maps or Apple Maps.

- The Google and Apple links send the car to a hike stop's parking lot when it has one (the stop itself otherwise); GPX waypoints always stay at the stop.
- The GPX has a waypoint per stop with its notes, plus a track along the driven route when one is loaded.
- It is all built in the browser from the loaded stops (`src/lib/export.ts`), no server route.
- Google allows 11 points per link, so longer trips get "Part 1/2", "Part 2/2" links that share an end point.
- User text is XML-escaped and stripped of characters illegal in XML 1.0; the file name is reduced to `[A-Za-z0-9_-]`; URLs use `URLSearchParams` only.

**Download PDF** (editor Export menu and the public share page) builds a printable itinerary in the browser with jsPDF 4.2.1, loaded only when the button is clicked.

- **Look:** the PDF uses the app's light theme colours, and the numbered stop discs match the map (manual and suggested stops differ; visited stops differ in the editor's PDF only, because the share page never receives which stops are visited).
- **Contents:** a trip summary, a Mapbox Static Images map (route and numbered pins) and a stop schedule with arrival time, best light, weather (editor only) and notes.
- **Map image look:** beige like the in-app map (whatever the Map style setting). It is `light-v11` with one added background layer in the app's land colour under the water layer (`addlayer` + `before_layer=waterway`), and a white casing under the route when the URL has room. The Static Images API allows only that one style change per request, so water, roads, buildings and labels keep their stock `light-v11` colours; an exact match needs a custom Mapbox Studio style.
- **Map token:** it uses the public `NEXT_PUBLIC_MAPBOX_TOKEN`, one request per download, so it counts toward your Mapbox usage.
- **Fallback map:** with no token, in fake-map mode, or when the map request fails (8 s timeout), a drawn fallback map is used instead. When a limit on map images refused the request, the download dialog says that the PDF uses the drawn map. A URL-restricted public token may make the share page's static-map request fail (the page sends no Referer); the PDF then falls back to the drawn map.
- **Fonts:**
  - The PDF embeds Noto Sans (SIL OFL, `public/fonts/OFL.txt`; about 0.6 MB transferred, fetched only when you click Download PDF and reused until the page is left), so Latin (including Latin Extended and Vietnamese), Cyrillic and Greek names and notes print correctly.
  - Chinese, Japanese and Korean text also prints: when the trip text has Han, kana or Hangul, one other font file (Noto Sans SC, JP or KR, regular weight only, so no bold) is fetched instead and the whole document uses that family; the two base files are fetched only if it cannot be used. More Hangul than Han/kana gives Korean; Han-only text gives Simplified Chinese (GB2312 level 1 plus JIS level 1 kanji; a JIS level 2 kanji such as 綺 prints "?" there, and Han-only Japanese text cannot be told from Chinese). Text with kana starts with Japanese (a 2.3 MB subset: JIS X 0208 level 1+2 kanji, kana, plus Latin Extended, Greek and Cyrillic merged in from Noto Sans); only if that file lacks some of the text's characters (for example simplified hanzi such as 宫 or symbols such as №) the Chinese file is fetched as well and the file missing fewer of the text's characters is used (Japanese on a tie, for its glyph forms). Limits: a character in neither file prints "?", and a text with both simplified-only hanzi and JIS level 2 kanji cannot be fully covered by one font, so the minority prints "?". If the file cannot be loaded, those characters print as "?". Arabic, Hebrew, Thai and the Indic scripts other than Devanagari are not supported (no text shaping) and print as "?". Devanagari is in the base font and prints correctly (checked with a shaped conjunct).
  - Other scripts (Arabic, Hebrew, Thai, emoji and so on) are not in the font (no text shaping or right-to-left support): each run of such characters prints as a single "?".
  - If the font cannot be fetched (offline), the PDF is still produced with the built-in fonts, where anything outside Western European alphabets is "?".
- The static map was verified against real Mapbox on 2026-10-16 from the editor and the share page with an unrestricted token (with the earlier `outdoors-v12` style; the beige request has not been tried against real Mapbox yet).

## Photos and suggestions

### Photo popups and beige map

- With a single stop, suggestions within about 15 miles (24 km) of it load automatically; from two stops on they follow the route and are found with "Find photo spots".
- Hovering (or keyboard-focusing) a suggestion dot on the map, or hovering its card in the panel, shows a popup with a photo of the place. Picking a suggestion shows the same photo (with its credit) in the place card.
- On touch devices there is no hover popup (it would make iOS swallow the first tap); tap a dot to open the card.
- The Mapbox `light-v11` basemap is recoloured to the beige theme at runtime (`src/lib/map-theme.ts`, applied on style load). Since 2026-10-19 it uses a slightly darker palette with clearer roads and paths; dark mode dims the canvas with a CSS filter. Our own `route*` layers are never touched.

### Photo sources, attribution and licensing

`GET /api/place-photo` -> `src/server/external/place-photo.ts` queries the providers together and uses the first one in this order that has a photo:

1. **Flickr** (only if `FLICKR_API_KEY` is set): `flickr.photos.search` within 300 m, most "interesting" first, restricted to Creative Commons / public-domain licences (ids 1,2,3,4,5,6,9,10; note 1-3 are NonCommercial variants, fine for a personal non-commercial project). Credit: `Photo: {owner} via Flickr (CC BY 2.0)`. Only https images on `*.staticflickr.com` are passed on.
2. **Wikimedia Commons** file geosearch (300 m): featured/quality/valued images first, then name match, then nearest; only jpeg/png/webp. Credit: author and licence from the file metadata, e.g. `Photo: Jane Doe via Wikimedia Commons (CC BY-SA 3.0)`.
3. **Wikipedia** article image (name match, else nearest within 300 m). Credit: `Photo: Wikipedia`.

Notes:

- No key means Commons + Wikipedia only.
- Every photo is shown with its plain-text credit; any failure just means no photo.
- Results are cached on the server (1500 entries LRU, 24 h for hits, 15 min for misses, concurrent lookups shared) and in the browser; browser failures are remembered for 60 s.
- Names are matched strictly (an "Eagle Peak" never matches "Eagle Rock").
- The lookup sends the stop's name and coordinates to these providers (no account details).
- The Stops-row thumbnail skips it for a dropped pin named only by coordinates or a street address (`isAddressOrCoordsName`) and shows the placeholder.

### Popularity ranking

After OpenStreetMap candidates are ranked and capped, the first 40 are enriched (5 at a time, 5 s timeout each, failures ignored) with a "photos nearby" count and re-ranked within each kind (viewpoint / peak / attraction) by it.

- **Count source:** the Flickr `photos.total` within 250 m when `FLICKR_API_KEY` is set, otherwise the number of geotagged Wikimedia Commons files within 250 m (capped at 50, shown as "50+"; a weaker signal than Flickr).
- **Limits:** the route takes at most 5 places per request and 10 requests per minute per user. Flickr calls (counts and place photos) share an app-wide budget of 3000 per hour (`flickr-app`), after which counts come from Commons and place photos skip Flickr, without an error.
- **Display:** a muted "≈N photos nearby" caption on the suggestion card and popup.

### Suggestion sources and local places

Suggestions come from three layers (`src/server/suggestions/service.ts`), tried in order:

1. **Local copy.** The `Place` table holds viewpoints, peaks and attractions imported from OpenStreetMap, looked up by a global grid (`places-grid.ts`). It covers the lower 48 states, Alaska, Hawaii, Canada south of 76 N, Mexico, South Korea and Japan (the rings in `src/server/suggestions/local-places.ts`). A query with fewer than 5 local places, or one outside the rings, falls through.
2. **Overpass.** The public OpenStreetMap API: slow outside the local copy (tens of seconds) and it can fail with a 502 "Couldn't load suggestions".
3. **Caches.** Overpass answers are cached in memory (30 min, served stale for up to 6 h more) and in the `SuggestionCache` table, shared by every server instance (a slow read falls back to Overpass after 800 ms). The daily cron (`/api/cron/photo-cleanup`) drops entries too old to serve.

Importing places:

- Run `node scripts/import-places.mjs <dir>` (upserts by id; it writes to Turso when `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are set).
- The extracts are built by `scripts/build-places-intl.sh` (Canada, Mexico) and `scripts/build-places-asia.sh` (South Korea, Japan) into the git-ignored `data/` folder.
- Import into Turso **before** deploying a change to the coverage rings, or those areas will fall back to Overpass until it is done.

## Weather and light-window forecast

Every stop with an estimated arrival shows a small line icon for the sky and the temperature.

- **Icons:** clear, partly cloudy, mostly cloudy, overcast, rain likely; drawn in the theme's muted or sand colour, never an emoji. Snow, fog, storm and wind icons would need weather codes the forecast does not carry yet.
- **Temperature:** e.g. "18°C"; °F when distances are in miles.
- **Where:** under the stop's row on My trip (once the route is optimized) and on the selected-stop card.
- **Which time is read:** a stop with a preferred light (sunrise, golden hour, sunset) is read at the middle of its light window (the window the visit is in, else the nearest); other stops at their arrival.
- **Hover and colour:** hovering shows the words ("mostly cloudy, 15% rain"), and the colour turns red when the weather is poor for the chosen light.
- **Cards:** the add-place card and every suggestion card show the evening golden-hour weather for the trip date.

### Data sources and limits

Data comes from Open-Meteo (free, no key).

- **Forecasts** (`api.open-meteo.com`) reach about 16 days ahead through the signed-in-only `GET /api/weather?lat&lng&date`. They are cached 30 minutes per ~1 km and day (failures 60 s); each request covers the day before to the day after.
- **Typical weather** is shown for later dates (up to about two years ahead), labelled "Typical 18°C" beside the sky icon. These are averages of the same calendar date (plus or minus 3 days) over the previous 3 years from the Open-Meteo archive (`archive-api.open-meteo.com`), with "rain on ~N% of days" as the rain figure. Typical answers are cached 24 hours.
- **Suggestion cards** use `POST /api/weather/batch` (up to 10 places per request, one upstream request per batch, 20 requests a minute per user).
- Dates beyond the typical range (about 800 days ahead) show "Forecast not available yet" on each row, without a request; dates already past, and failed lookups, show nothing; a reached daily limit shows "Weather paused: daily limit" (see "App-wide limits on free services").

### Weather is the last thing fetched

- The client holds every weather request (`holdWeather` in `src/lib/weather-cache.ts`) while suggestions are being found or ranked by popularity.
- Suggestion weather is requested only once all the suggestions are loaded and ranked, then goes down the list from the top, five places at a time (one batch after another, so the best cards fill in first).
- A hold that is never released lets go by itself after 45 s.
- Open-Meteo labels hours in the location's local time, so `src/lib/weather.ts` converts with `utc_offset_seconds` before matching them to arrival instants.
- The public share page does not show weather. Offline mode returns canned data.
- No new environment variables.

## Monthly API budgets

The app counts its paid-provider calls per UTC month in the `RateLimitCounter` table and stops at 80% of each free allowance (`BUDGET_FRACTION`). One signed-in user may spend at most 30% of that capped amount per product per month (`USER_SHARE_FRACTION`), and one client address at most 60%, however many accounts it uses (`ADDRESS_SHARE_FRACTION`); the owner is exempt from both. Figures live in `src/server/budget-config.ts`.

| Product | Monthly allowance | Cap at 80% | One user's share (30%) | Confirmed |
|---|---|---|---|---|
| Mapbox place search (Geocoding) | 10,000 | 8,000 | 2,400 | no, check the dashboard |
| Mapbox directions | 10,000 | 8,000 | 2,400 | yes |
| Mapbox travel-time matrix (elements) | 10,000 | 8,000 | 2,400 | yes |
| Mapbox map loads | 5,000 | 4,000 | 1,200 | yes |
| Mapbox static images | 10,000 | 8,000 | 2,400 | no, check the dashboard |
| Flickr | no monthly cap | none | none | the hourly `flickr-app` limit applies |

- A 10-stop Optimize costs 100 Matrix elements (10 x 10), so the 8,000 cap allows about 80 such runs a month.
- Only a call really made is counted. Each server instance keeps drive times for 12 hours (the newest 100 answers) and answers any subset of the same points from them, so re-planning the rest of a trip after a Visited tick costs nothing on that instance; a new or serverless instance asks again. With "Start from my location" every such run is a new call and nothing about the position is kept, but the times between the stops are. Identical lookups made at the same moment share one call, and a driving route that can never be found (`NoRoute`, `NoSegment`, `InvalidInput`) is remembered for an hour.
- The address limit covers place search, directions and travel-time calls made for a signed-in request (the walking path of a parking lookup included). A paid call is taken from the monthly budget, the user's share and the address's allowance together, or from none of them. It does not cover map loads and static images (counted by the browser ping, which has the limits listed below) or the driving route of a public share page (charged to the owner's share and the budget). The address is the one the per-address rate limits use (IPv6 cut to its /64) and is stored only as a keyed hash that changes every month; without a trusted proxy all clients share one address (see "Client address and proxies").
- Map loads are counted from the browser: `POST /api/usage/ping` (`kind` is `map-load` or `static-map`) is called when a map starts or an itinerary map image loads. It is public (shared pages load a map without sign-in) and same-origin only, and it needs a signed usage pass (403 without one). The server issues the pass with the page (a keyed signature over an expiry, a nonce and a scope: one signed-in account or one share link; it lives 12 hours), so a script cannot count loads that never happened. Each ping claims one count atomically. Signed-in loads and anonymous share-page loads are kept in two separate counters.
- Ping limits: 30 a minute and 300 a day per address; 40 per signed-in pass and 5 per anonymous pass; 30 map loads a day per account; 100 map loads a day per share link. Map loads past those two numbers are still counted, on the anonymous row, not refused. `static-map` pings are refused past their own counts: 20 a day per account, 30 a day per share link, and for signed-in pages 300 a month per account and 1,000 a month per address (an IPv6 address counts by its /48), each taken together with the monthly budget or not at all. Share-page static pings may use at most 40% of the monthly static-image cap (`ANON_STATIC_IMAGE_FRACTION`). A shared page whose link has used its 100 map loads is served with the stop list instead of a live map only while the month's map-load total is also at the 70% warning or higher (from 80% no shared page starts a map). The owner's share panel says when the link has used its daily map loads or images (`GET /api/trips/[id]/share`). Signed-in map loads count toward the signed-in counter only up to 150 a month per account and 500 a month per address. Only a keyed hash of the address is kept, per month. The owner is exempt from the per-account and signed-in per-address numbers when `OWNER_USER_ID` is set.
- A `map-load` ping is only counted, never refused for the budget (the map has already loaded), so the count keeps rising past the cap; a `static-map` ping is refused with 429 at the cap, and a ping over any limit above also answers 429. At 70% of the monthly Mapbox load allowance a banner warns. At 80% of the combined count (signed-in plus anonymous) the shared trip page shows the stop list instead of a map; at 95% of the signed-in count alone the editor map is switched off, so anonymous visitors cannot switch off the owner's editor. Past the cap, server calls answer 429; if the counter store is down, paid server calls answer 503 (the map-load ping then answers 503 and the load is not counted).
- The owner account is exempt from the per-user share and the per-address limit, and can open `/settings/usage` (everyone else gets a 404). Name it with `OWNER_USER_ID` (env): the account ID shown under Settings, Account, with a copy button. When it is set it alone decides, and an email match no longer counts. When it is unset, `OWNER_EMAIL` (env, case-insensitive) names the owner by the email they signed up with.
- Dashboard checklist for what code cannot cap: Mapbox, restrict the public token to the site's URLs and turn on usage emails; Turso, usage alerts for rows read, rows written and storage; Vercel, usage alerts (and 2FA on the account).

## App-wide limits on free services

Counted for all users together in the `RateLimitCounter` table (`POLICIES` in `src/server/rate-limit.ts`, `src/server/provider-limits.ts`), only for requests really sent. Past a limit, or when the table cannot be reached, nothing is sent and the feature behaves as when the service is down. The providers' terms behind these figures have not been checked recently.

| Limit | Allowed | What counts | Past it |
|---|---|---|---|
| `openmeteo-app` | 8,000 per 24 hours | one per location per request (typical weather: 3 per location) | weather says "Weather paused: daily limit" |
| `overpass-app` | 4,000 per 24 hours | one per search or opening-hours lookup, whichever mirrors answer | suggestions outside the local copy, trail lines and road-end lookups fail as when Overpass is down; opening hours from OpenStreetMap are left out |
| `nps-app` | 800 per hour | one per request to the NPS developer API | no NPS alerts |

Each account also has a share of each ceiling over the same window, counted for the lookups a signed-in request makes (weather, suggestions, hikes, parking and road-end lookups, Optimize notices):

| Share | Allowed | Why that much |
|---|---|---|
| `openmeteo-user` | 4,000 per 24 hours (half) | a typical-weather search over 40 places costs 40 x 3 years = 120, so 33 such searches a day; a near-date one costs 40, so 100 |
| `overpass-user` | 2,000 per 24 hours (half) | re-checking a trip costs at most 2 per stop (hike, road end), so 1,000 stops a day; a 401-stop re-check needs at most 802 |
| `nps-user` | 160 per hour (a fifth) | |

A lookup takes the share and the app ceiling together or neither, so a refused request costs nothing and can be followed by a smaller one that fits. A refusal by one account's share is not cached as a failure for others, and someone who joined that account's lookup asks again under their own. Opening-hours and NPS lookups do not cache a refusal by the app ceiling either, so each caller is told. The owner has no share but stays under the app ceiling.

A reached limit is said in words, naming whether it is the account's share or the app's ceiling: new suggestions and a hike lookup answer 429 (`reason: "provider-limit"`) with a message and `Retry-After`; refused parking and road-end lookups answer the same way, save nothing, and the editor shows the message in a banner; weather answers `{ available: false, reason: "limit", by: "account" | "app" }` and rows and cards show "Weather paused: daily limit". When a limit leaves out opening hours from OpenStreetMap or NPS alerts, `POST /api/optimize` adds `noticeLimits` (one sentence each) and the editor shows them in the optimize note.

The public NPS trail layer is not counted yet. `flickr-app` (3,000 per hour) is described under "Popularity ranking".

## Privacy policy and terms

`/privacy` and `/terms` are public pages (`src/app/privacy`, `src/app/terms`), linked from sign-up, log-in and Settings.

- They describe what is actually stored and which providers receive data; update them (and their date in `src/components/legal/LegalPage.tsx`) when that changes.
- They have not had legal review, and contact goes through the GitHub issues link in `CONTACT_URL`; replace it with a proper contact address before relying on them.
- **Breached-password check (Have I Been Pwned):** when a password is created or changed (sign-up, Settings, Change password), `src/server/external/pwned-passwords.ts` sends only the first 5 characters of its SHA-1 hash to `api.pwnedpasswords.com/range/` (k-anonymity, padded answers, 3 s timeout, no redirects, 512 KB cap) and compares the rest locally; a listed password gets a 400. It fails open (service slow or down: the password is accepted, nothing cached) and never runs at sign-in. Answers are cached in memory for 10 minutes. With `EXTERNAL_APIS_FAKE=1` there is no network call and only `breached-password-for-tests` counts as breached.
- **Account deletion** is `DELETE /api/account` (password-confirmed, 5 tries per 15 minutes per sign-in), reachable from Settings.
- A Google-only account has no password, so it confirms by typing its email address (never shown in the prompt) and must have signed in within the last 5 minutes. Otherwise the prompt offers "Sign in with Google again" (Google's account chooser) and the user retries.

## How best time is computed

Each stop's best shooting window is derived, not stored.

1. **Departure.** In the editor, a trip with no saved start time starts now (fixed when the editor opened) on the trip's planned day; a saved start (`departAt`, set in the Start time field or by light-aware optimization) wins. Where there is no `departAt` and no editor (server code), the departure falls back to sunrise at the first stop on the planned date. The shared page and its PDF use the viewer's clock when the page opens (like the editor) once it has mounted, and show sunrise only until then.
   - The API refuses a changed `departAt` that is not on the planned day at the first stop.
   - It accepts a value that equals the stored one, is on the stored one's day, or equals the server's shift of it on a date change, so old off-day rows stay editable.
   - A PATCH which also changes the planned date takes only the server's own shift of the stored value or a time on the new day.
2. **Arrival.** The estimated arrival at each stop is that departure plus the cumulative Mapbox Directions leg durations and the "time here" minutes (default 30) of every earlier stop.
3. **Bucket.** The arrival time is bucketed against that stop's own sunrise/golden-hour/sunset times (computed from its coordinates via `suncalc`, for the local solar day the arrival falls on, so a trip spanning several days is judged day by day):
   - before morning golden hour ends: *sunrise*
   - before evening golden hour starts: *midday*
   - before sunset: *golden hour*
   - after sunset: *sunset* (the window just missed)
4. **No route.** With fewer than two stops (so no route), the display defaults to evening golden hour.

See `src/lib/best-time.ts`.

## Tunables

| Constant | File | Meaning |
| --- | --- | --- |
| `AROUND_RADIUS_KM` | `src/server/suggestions/corridor.ts` | Radius (24 km, about 15 miles) searched around a trip's first stop, before there is a route |
| `CORRIDOR_KM` | `src/server/suggestions/corridor.ts` | Buffer radius (km) around the route searched for OSM suggestions |
| `SUGGESTION_CAP` | `src/server/suggestions/parse.ts` | Max number of suggestion candidates returned per query |
| `DUPLICATE_RADIUS_M` | `src/server/suggestions/parse.ts` | Distance (m) under which two candidates are treated as duplicates |
| `SUGGESTION_CACHE_TTL_MS` | `src/server/suggestions/service.ts` | How long a route's suggestion results are cached server-side |
| `OVERPASS_TIMEOUT_MS` | `src/server/suggestions/overpass.ts` | Per-attempt timeout for Overpass API requests |
| `MAX_PHOTO_BYTES` | `src/lib/photo-rules.ts` | Max reference-photo upload size (4 MB: Vercel caps request bodies at 4.5 MB), enforced client- and server-side |
| `ACCOUNT_PHOTO_LIMIT_BYTES` | `src/lib/photo-rules.ts` | Total photo storage per account (2 GB) |
| `APP_PHOTO_LIMIT_DEFAULT_GB` | `src/server/photo-quota.ts` | Photo storage for all accounts together when `APP_PHOTO_LIMIT_GB` is unset (5 GB) |
| `LEGACY_MAX_PHOTO_BYTES` | `src/lib/photo-rules.ts` | Size counted for an older photo whose real size is not known yet (5 MiB) |
| `PENDING_UPLOAD_MS`, `MEASURE_BATCH` | `src/server/photo-quota.ts` | How long an upload reserves space (15 min) and how many older photos are measured per upload (200) |

## Deploying to Vercel

The app runs on Vercel with a Turso database (hosted SQLite) and a Vercel Blob store for photos. Locally nothing changes.

### Steps

1. **Turso:** create a free account at turso.tech, then `turso db create photo-app`, `turso db show photo-app --url`, and `turso db tokens create photo-app`.
2. **Vercel:** import this GitHub repo at vercel.com/new. In the project, open Storage, create a **Blob** store (set to Private) and connect it; this adds `BLOB_READ_WRITE_TOKEN` automatically.
3. Add these Environment Variables in Vercel:

   | Variable | Value |
   | --- | --- |
   | `TURSO_DATABASE_URL` | the `libsql://...` URL from step 1 |
   | `TURSO_AUTH_TOKEN` | the token from step 1 |
   | `NEXTAUTH_SECRET` | `openssl rand -base64 32` |
   | `NEXTAUTH_URL` | your site URL, e.g. `https://photo-app.vercel.app` |
   | `NEXT_PUBLIC_MAPBOX_TOKEN` | Mapbox `pk.*` token |
   | `MAPBOX_TOKEN` | same token |
   | `CRON_SECRET` | any long random string (the maintenance cron answers 404 without it) |
   | `OWNER_USER_ID` (or `OWNER_EMAIL`) | optional: the owner's account ID (Settings, Account), or their email when the ID is unset, which only works for a Google-verified account; setting `OWNER_USER_ID` is recommended); enables `/settings/usage` and the owner's budget exemption |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | optional: Google sign-in (both or neither) |
   | `FLICKR_API_KEY`, `NPS_API_KEY` | optional: Flickr photos, National Park Service alerts |
   | `APP_PHOTO_LIMIT_GB` | optional: photo storage for all accounts together, in GB (default 5); set it to fit your Blob plan |

4. Deploy. The build command (`npm run vercel-build`) applies database migrations to Turso, then builds. Every push to `main` redeploys.

The Mapbox token is visible in the browser by design; in the Mapbox dashboard, restrict it to your site's URL.

Tip: when setting variables from the CLI, use `vercel env add NAME production --value "..." --type secret --yes`. Piping values through stdin or pasting into the web form can add stray whitespace, which shows up as a Turso `401` during the build.

### Cautions

- **Scope.** Scope `TURSO_*` and `BLOB_READ_WRITE_TOKEN` to **Production only**. Preview builds also run `vercel-build`, which migrates the database named by `TURSO_*`, so a preview build would change the production database.
- **Migrations.**
  - `vercel-build` migrates the database **before** `next build`. A build that fails after the migration step still leaves the database migrated.
  - Each migration runs in one transaction with its bookkeeping row, so a failed migration applies nothing.
  - Write migrations so the previous app version still works against the new schema (add columns and tables first, remove old ones in a later release).
- **Restore.** Turso keeps point-in-time restore for your database: before a risky migration, note the time (or create a branch/fork of the database in the Turso dashboard) so you can restore if needed.
- **Maintenance cron.** `vercel.json` schedules `/api/cron/photo-cleanup` daily. It removes recorded photo files that no stop uses, retries photo-file deletions that failed earlier, clears expired rate-limit counters and drops expired `SuggestionCache` rows. Set `CRON_SECRET` (any long random string) in Vercel; without it the route answers 404 and does nothing.
- **Rate limits.**
  - Limits for login, signup, password change, account deletion and every route that spends paid-service quota (geocoding, retrieve and reverse geocoding, locate, directions, optimize, popularity/Flickr, place photos, and the app-wide Flickr budget) are counted in the database, so they hold across serverless instances.
  - The paid routes fail closed: if the database cannot be reached they answer 503 with `Retry-After` instead of letting requests through.
  - The cheap limits (suggestions, weather, trip writes, photo reads, uploads, the `/s/[token]` page render limit of 300/min per address) stay per instance; put Vercel's WAF rate limiting in front if you need exact global limits.
  - The one exception among paid calls is the driving route the public share page fetches on the server: it is limited per share token and per owner (`directions` and `share-directions`), both in memory per instance, so it is a cap per instance, not exact.
- **What the rate-limit rows store.**
  - The shared counters (table `RateLimitCounter`) are keyed by account id, email or client address, and live only until their window ends (swept by the daily cron and opportunistically).
  - The same table holds the monthly budget counters: per product, per user, and per client address (a keyed hash of the address, never the address itself), until the month ends.
  - It also holds a hash of each sign-up form token that has made an account, until that token would have expired (about 6 hours).
  - Client addresses appear there as the limiter sees them: IPv4 as is, IPv6 cut to its /64; login-failure keys hold only a truncated SHA-256 of the address next to the email.
  - The in-memory limiter holds the same keys and is lost on restart.
- **First Node proxy deploy.** `src/proxy.ts` runs on the Node runtime (Next 16), not the edge. The first deploy that includes it changes how every page request is routed and every page becomes dynamic (the CSP nonce is per request). Watch the first production deploy, check a page's response headers for the nonce policy, and have the previous deployment ready to promote back if pages fail to render.
- **Client address and proxies.** Per-IP limits (signup, login, share page, the monthly per-address budget) key on the client address, which is only read from headers a trusted proxy sets:
  - On Vercel (the `VERCEL` variable is set) the address is `x-vercel-forwarded-for`, else the last `x-forwarded-for` entry. `x-real-ip` and the first entry are never used.
  - Elsewhere set `TRUST_PROXY_HEADERS=1` only if every request really passes through your own reverse proxy; the address is then the `x-forwarded-for` entry `TRUSTED_PROXY_DEPTH` places from the right (default 1 = the address your proxy appended; use 2 behind two proxies).
  - Otherwise (the default) every client header is ignored and all clients share one address key, so the per-IP limits become global ones: safe, but one busy client can use them up for everybody. A production server in this state logs a one-time warning (`[rate-limit] No trusted proxy configured ...`) on the first request. `X-Forwarded-Host` is likewise only believed for the same-origin check under the same two conditions; otherwise the `Host` header is used.
- **Request checks that are by design.** A state-changing request with neither `Origin` nor `Sec-Fetch-Site` passes the same-origin check (curl, server-to-server): browsers always send one of them, and the session cookie is `SameSite=Lax`. The signup `formToken` is valid for 6 hours and creates at most one account (it is used up only when an account is made); it is still only a bot deterrent, since a script can load the page for a new one. A URL with broken percent-encoding gets a 400 from `src/proxy.ts` (checked against a production build). `TRACE` answers 500 from the framework before the proxy runs; no app route uses it, so it is left as is.
- **Security headers.** Every response carries `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin` (Google sign-in is a full-page redirect, not a popup; switch COOP to `same-origin-allow-popups` if a popup flow is ever added). Pages served over https in production also get `upgrade-insecure-requests` in the CSP.
- **Security contact.** `public/.well-known/security.txt` (RFC 9116) points researchers to the GitHub private advisory page (no email address). Its `Expires` must be renewed yearly: `src/lib/security-txt.test.ts` starts failing 30 days before it runs out.
- **Optimize load.** `/api/optimize` runs at most 2 optimizations at once per server instance (`OPTIMIZE_MAX_CONCURRENT`); more get 503 with `Retry-After` and the editor shows "The route optimizer is busy right now". A solve yields to other requests as it works and stops improving after `OPTIMIZE_BUDGET_MS` (default 1000), returning the best order found so far.
- **CI** (`.github/workflows/ci.yml`) runs type-check, lint, unit tests, build, `npm audit` (high and above, production dependencies) and the Playwright suite on every push and pull request. Jobs: `check`, `e2e` (the desktop project, plus screenshot comparison) and `e2e-phone` (the three phone projects).
- **Local env.** A local `.env.local` created by `vercel env pull` makes `npm run dev` use the production Turso database and Blob store. Remove `TURSO_*` and `BLOB_READ_WRITE_TOKEN` from it (or do not pull them) for local work.

## Project files

- `docs/HANDOFF.md`: the task board and handoff notes.
- `docs/BACKLOG.md`: owner follow-ups and known gaps.
- `docs/LOCAL-PLACES.md`: local map data for suggestions.
- `docs/design/`: design specs and notes.
- `docs/archive/`: history (progress log, old board rows, plans, test reports).
