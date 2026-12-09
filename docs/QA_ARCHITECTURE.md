# QA architecture and test checklist

Generated 2026-11-19 for the qa/full-sweep branch. Part 1: routes, APIs, features. Part 2: platform, PWA, audit risks.

# Architecture and route map (read-only mapping)

Stack: Next 16 app router, NextAuth (credentials + optional Google), Prisma 7 (SQLite local, libsql/Turso prod), Mapbox, Open-Meteo-style weather, Overpass/local Place table, Wikimedia/Flickr/Commons photos, Vercel Blob uploads, Vercel Cron.
Paths below are relative to the worktree root.

## 1. Page routes (src/app)

| Path | File | Purpose | Auth |
|---|---|---|---|
| `/` | `src/app/page.tsx` | Redirect: signed in -> `/trips`, else `/login` | none (redirect) |
| `/login` | `src/app/login/page.tsx` | Sign-in form, optional Google button, login notices, clears offline copies; signed-in users redirected to `returnTo` or `/trips` | public |
| `/signup` | `src/app/signup/page.tsx` | Sign-up form; signed-in redirected to `/trips` | public |
| `/trips` | `src/app/trips/page.tsx` (+ `layout.tsx`) | Trip list, new-trip form, map backdrop | session; else redirect `/login?returnTo` |
| `/trips/[id]` | `src/app/trips/[id]/page.tsx` | Trip editor (TripEditor); `notFound()` for other users' trips | session |
| `/settings` | `src/app/settings/page.tsx` | Units/theme/etc, change password, sign out all, delete account, clear offline copies | session |
| `/s/[token]` | `src/app/s/[token]/page.tsx` | Public read-only shared trip (noindex, no-referrer, force-dynamic, fetches directions server-side with its own limits `directions` per token and `share-directions` per owner); 429 from proxy via `share-view` | public (token) |
| `/offline` | `src/app/offline/page.tsx` | Service-worker offline fallback listing saved trips | public (client data) |
| `/privacy`, `/terms` | `src/app/privacy/page.tsx`, `src/app/terms/page.tsx` | Legal pages (LegalPage) | public |
| `/manifest.webmanifest` | `src/app/manifest.ts` | PWA manifest | public |
| error/404 | `error.tsx`, `global-error.tsx`, `not-found.tsx` | Error boundaries | public |

Cross-cutting: `src/proxy.ts` (Next 16 proxy) applies per-request CSP nonce, 400 on bad percent-encoding (also `/api` paths containing `%`), `share-view` rate limit on `/s/*`. API paths otherwise skip the proxy. `public/sw.js` is the service worker.

## 2. API routes (src/app/api)

All JSON routes use `handle()` + `requireUserId()` from `src/server/http.ts` unless noted. `enforceLimit` = in-memory per instance (`src/server/rate-limit.ts` POLICIES); `enforcePaidLimit`/`enforceSharedLimit` = DB-backed counters (`RateLimitCounter`, `src/server/shared-limit.ts`). Schemas are zod (mostly `src/lib/api-shapes.ts`).

| Method path | Auth | Rate limit (policy) | Validation | External |
|---|---|---|---|---|
| POST `/api/signup` | public | shared `signup-ip` 5/h, `signup-email` 3/h; honeypot `website` + `formToken` (`signup-guard.ts`) | `signupSchema` | none |
| GET/POST `/api/auth/[...nextauth]` | public | `login-guard.ts` (login-ip 30/15m, email failures 8/15m, email global 50/h); callbackUrl sanitized | NextAuth | Google OAuth (optional) |
| POST `/api/account/password` | session | shared `password-change` 5/15m per session, plus 8 wrong passwords per account per 15m (`password-proof`, its own map and not fail-closed, shared with `DELETE /api/account`; its 429 names "Sign out everywhere"); a successful change also deletes the invitations the account created | `changePasswordSchema` | none |
| DELETE `/api/account` | session | shared `account-delete` 5/15m | `deleteAccountSchema` (proof) | Vercel Blob (photo deletes) |
| DELETE `/api/account/sessions` | session | none (deliberately) | none | none (bumps `sessionVersion` and deletes every invitation the account created) |
| GET `/api/trips`, POST `/api/trips` | session | POST `trip-write` | `tripCreateSchema` | none |
| GET/PATCH `/api/trips/[id]` | session, owner or editor | PATCH `trip-write` | `tripPatchSchema` | Blob on delete |
| DELETE `/api/trips/[id]` | session, owner only (an editor gets 403) | `trip-write` | none | Blob on delete |
| POST/DELETE `/api/trips/[id]/share` | session, owner only | `trip-write` | none | none |
| PATCH `/api/account` | session | `trip-write` | `accountPatchSchema` (display name, up to 60 chars) | none |
| GET `/api/invites` | session | `invite-write` | none | none (the account's pending email invitations) |
| POST `/api/invites/accept` | session | `invite-accept` 10/min per account, `invite-accept-ip` 20/min per IP | `inviteAcceptSchema` (link token or invitation id) | none |
| POST `/api/invites/[id]/decline` | session | `invite-write` | id | none |
| GET/POST `/api/trips/[id]/invites` | session, owner only | `invite-write`; POST with an email also `invite-email-day` 20/day per account | POST `inviteCreateSchema` | none |
| DELETE `/api/trips/[id]/invites/[inviteId]` | session, owner only | `invite-write` | ids | none (revokes the invitation) |
| DELETE `/api/trips/[id]/members/[userId]` | session, owner only | `invite-write` | ids | none (removes an editor and cancels the trip's open invitations) |
| POST `/api/trips/[id]/leave` | session, editor | `invite-write` | id | none (writes a `member_left` activity row; joins and owner removals write `member_joined` / `member_removed`) |
| GET `/api/trips/[id]/version`, GET `/api/trips/[id]/activity` | session, owner or editor | `trip-version`, `trip-activity` (30/min per account) | none | none |
| GET `/api/owner/security-events` | session, app owner only (401 signed out; 404, same as a missing route, for everyone else) | `owner-security-events` (20/min per account, counted after the owner check) | none | none (reads `SecurityEvent`; newest 100 plus counts per kind for 24 h and 7 d) |
| POST `/api/trips/[id]/stops` | session, owner or editor | `trip-write` | `newStopSchema` | none |
| PUT `/api/trips/[id]/stops/order` | session, owner or editor | `trip-write` | `reorderSchema` | none |
| PATCH/DELETE `/api/stops/[id]` | session, owner or editor (PATCH takes `expectedUpdatedAt` and a field-level `base` of the opened-with name, notes, shotNotes, lightPref and dwellMinutes; 409 if another account changed the stop, or if a field being changed no longer equals its base even when the caller wrote last; the base is compared with the stop as the client receives it (cleaned text, mapped lightPref); the 409 body carries the current stop; the drawer resends once quietly with the new stamp when none of its edited fields changed, and "Keep mine" merges the checklist against the list the drawer opened with) | `trip-write`; a PATCH with lat/lng and a POST of a stop also count `stop-move` 20/min per account and trip (database-backed, generic 429) | `stopPatchSchema` | Blob on photo removal |
| POST `/api/stops/[id]/access` | session, owner or editor | `access` 60/min | id | Mapbox (parking/access resolve) |
| POST/DELETE `/api/stops/[id]/photo` | session, owner | POST `photo-upload` 20/10m, DELETE `trip-write` | multipart, `MAX_PHOTO_BYTES`, `readBodyBytes`, magic-byte sanitize (`photo-sanitize.ts`) | Vercel Blob |
| GET `/api/uploads/[name]` | session | `photo-read` 300/min (memory) plus shared `photo-read-shared` 150/min and shared `photo-read-bytes` 400 MB/day per account (counted in 100 KB units; an unmeasured photo costs 1 unit) | name | Blob / local files; `Cache-Control: private, max-age=3600` |
| GET `/api/geocode` | session | paid `geocode` 60/min | q 2..200 chars, session uuid, proximity | Mapbox Search Box (suggest) + v6 fallback |
| GET `/api/geocode/retrieve` | session | paid `geocode-retrieve` | id regex <=300, session | Mapbox Search Box retrieve |
| GET `/api/locate` | session | paid `locate` 20/min | q | Mapbox (area/landmark) |
| GET `/api/reverse-geocode` | session | paid `reverse-geocode` | lat/lng `pointQuerySchema` | Mapbox |
| POST `/api/directions` | session | paid `directions` 60/min | `directionsRequestSchema` | Mapbox Directions |
| POST `/api/optimize` | session | paid `optimize` 10/min | `optimizeRequestSchema` | Mapbox Matrix, place-notices (NPS alerts, OSM hours) |
| POST `/api/suggestions` | session | `suggestions` 30/min (memory) plus shared `suggestions-shared` 30/min, deadline `DEADLINE_SUGGESTIONS_MS` | `suggestionsRequestSchema` | local Place table, Overpass, Wikipedia/Wikidata notability, cache |
| POST `/api/suggestions/popularity` | session | paid `popularity` 10/min | `popularityRequestSchema` | Flickr/Wikimedia counts |
| GET `/api/place-photo` | session | paid `place-photo` 60/min | name+lat/lng | Wikimedia/Commons/Flickr |
| GET `/api/weather` | session | `weather` 60/min | `weatherQuerySchema` | weather forecast API (+ typical weather) |
| POST `/api/weather/batch` | session | `weather-batch` 20/min | `weatherBatchSchema` | same |
| GET `/api/hike` | session | `hike` 60/min, deadline | lat/lng | NPS trails + OSM graph (`src/server/hike`) |
| GET `/api/cron/photo-cleanup` | `CRON_SECRET` bearer, else 404 | none | none | Blob; sweeps rate-limit and suggestion cache; scheduled `17 4 * * *` in `vercel.json` |
| ANY `/api/[...unknown]` | public | none | none | JSON 404 for all methods |

Env vars touched: `MAPBOX_TOKEN`, `NEXT_PUBLIC_MAPBOX_TOKEN`, `EXTERNAL_APIS_FAKE` (fake mode for e2e), `NEXTAUTH_SECRET`, `GOOGLE_CLIENT_ID/SECRET`, `FLICKR_API_KEY`, `NPS_API_KEY`, `OVERPASS_URL`, `CRON_SECRET`, `VERCEL`.

## 3. User-facing feature checklist

Auth and account
- [ ] Sign up with email/password, honeypot ignored, rate-limited: `components/auth/SignupForm.tsx`, `api/signup`
- [ ] Log in, error/notice messages, returnTo safe-callback: `components/auth/LoginForm.tsx`, `credentials-login.ts`, `login-notice.ts`, `lib/safe-callback.ts`
- [ ] Google sign-in button (only when configured): `components/auth/GoogleButton.tsx`
- [ ] Sign out: `components/SignOutButton.tsx`
- [ ] Change password; sign out all sessions; delete account: `components/settings/SettingsView.tsx`
- [ ] Session expiry handling mid-edit: `lib/session-expired.ts`, `lib/api-client.ts`
Trips list
- [ ] Create trip (name, date), list, delete: `components/trips/NewTripForm.tsx`, `TripList.tsx`, `TripMapBackdrop.tsx`; stale refresh `RefreshWhenStale.tsx`
Editor (`components/editor/TripEditor.tsx` orchestrates)
- [ ] Map (Mapbox GL) with stop markers, marker fan-out, zoom-fit, route flow, hike layer: `MapView.tsx`, `MapPanel.tsx`, `FakeMapPanel.tsx` (fake mode), `marker-fan`, `zoom-fit.ts`, `map-fit.ts`, `route-flow*.ts`, `hike-layer.ts`
- [ ] Place search (geocode suggest/retrieve, POIs, area/landmark locate): `SearchBar.tsx`, `PlaceCard.tsx`
- [ ] Add stop by map click / search / suggestion; reverse geocode naming
- [ ] Stops list: reorder by drag and by keyboard, visited toggle, delete, undo swap: `StopList.tsx`, `StopCard.tsx`, `StopsPanel.tsx`, `StopDrawer.tsx`, `swap-undo.ts`, `keyboard-coordinates.ts`
- [ ] Stop details: notes, priority pill (Normal/High/Must), light preference, dwell minutes, shot notes and checklist: `PriorityPill.tsx`, `StopCard.tsx`, `ui/ShotListReadOnly.tsx`
- [ ] Stop photo upload/remove and suggestion hover photo: `StopPhoto.tsx`, `SuggestionHoverPhoto.tsx`
- [ ] Parking/access point resolve and walking line: `ParkLine.tsx`, `use-access-resolver.ts`
- [ ] Suggestions panel (along-route, ranking, popularity, prewarm, survive across edits): `SuggestionsPanel.tsx`, `lib/suggestions-store.ts`, `suggestion-*.ts`
- [ ] Alternatives panel: `AlternativesPanel.tsx`
- [ ] Optimize route / auto-optimize, start-time and depart control, schedule, Must-have anchors, notices: `TripPlan.tsx`, `TripPlanList.tsx`, `StartTimeControl.tsx`, `TripHeader.tsx`, `lib/optimize-*.ts`
- [ ] Sky card (sun/golden hour) and light-aware ordering: `SkyCard.tsx`, `lib/sky.ts`, `light-windows.ts`
- [ ] Weather per stop: `components/weather/WeatherIcon.tsx`
- [ ] Hike overlay (`use-hike.ts`, `/api/hike`)
- [ ] Share link create/revoke/copy: `ShareControl.tsx`, `api/trips/[id]/share`
- [ ] Export menu: PDF itinerary, GPX, Apple/Google Maps directions (11 stops/link split): `ExportControl.tsx`, `itinerary/DownloadDialog.tsx`, `use-itinerary-download.ts`, `lib/itinerary-pdf.ts`, `pdf-fonts.ts`, `export.ts`, `static-map.ts`
- [ ] Offline copy of a trip and `/offline` view; clear on logout: `lib/use-offline-copy.ts`, `offline-store.ts`, `components/offline/*`, `public/sw.js`
Shared view
- [ ] Public `/s/[token]` read-only trip, route line, no edit controls, revoked token 404: `components/share/SharedTripView.tsx`
Settings and chrome
- [ ] Units (imperial/metric), theme/dark mode, 12/24h clock, forced-colors, short-landscape layout: `settings/SettingsProvider.tsx`, `InitScript.tsx`, `lib/settings.ts`
- [ ] Error banner, confirm dialogs, Escape closing: `ErrorBanner.tsx`, `ui/ConfirmDialog.tsx`, `ui/Dialog.tsx`
- [ ] Legal pages and contact link: `legal/LegalPage.tsx`

## 4. Data layer

Prisma (`prisma/schema.prisma`, client generated to `src/generated/prisma`, SQLite):
- `User` (email unique, passwordHash, googleSub, passwordSet, sessionVersion)
- `Trip` (userId cascade, name, plannedDate, departAt, shareToken unique, routeOptimizedFor)
- `Stop` (tripId cascade, order, lat/lng, notes, source, photoUrl, visited, lightPref, priority, dwellMinutes, shotNotes, shotChecklist JSON string, access* fields)
- `Place` (local POI table, grid `cell`), `RateLimitCounter`, `PendingPhotoDeletion`, `SuggestionCache`

Server modules (`src/server`): `auth.ts`, `session.ts`, `session-revocation.ts`, `db.ts`/`db-adapter.ts`, `http.ts`/`http-error.ts`, `rate-limit.ts`, `shared-limit.ts`, `login-guard.ts`, `signup-guard.ts`, `trips.ts`, `stops.ts`, `stop-access.ts`, `share.ts`, `photos.ts`, `photo-sanitize.ts`, `mappers.ts`, `optimize-slots.ts`, `prisma-helpers.ts`; `external/` (mapbox, weather, flickr, wikimedia, commons, place-photo, place-notices, nps-alerts, osm-hours, typical-weather, fake); `suggestions/` (service, corridor, local-places, overpass, popularity, parse, cache, shared-cache, places-grid); `hike/` (graph, nps, osm, service). Migrations in `prisma/migrations`; prod migrate via `scripts/migrate-turso.mjs`.

## 5. Dead, duplicated, unfinished

- No `TODO/FIXME/HACK` markers in src, e2e or scripts.
- Unreferenced by import path: only `src/proxy.ts` (expected, framework entry). Heuristic by basename; exports-level unused not checked.
- Stray files at worktree root: `test-56395.db` (leftover test DB), `tsconfig.tsbuildinfo` (check they are gitignored). `scripts/bench-*`, `perf*`, `build-places*.sh` are dev tools, not app code.
- Docs: `docs/BACKLOG.md` lists owner follow-ups that are unfinished, relevant to QA: real-Mapbox Search Box smoke test never done; Apple Maps multi-`daddr` link unverified on iPhone; Google Maps link split unverified; `CRON_SECRET` and Google OAuth env must be set; `CONTACT_URL` placeholder (GitHub issues) in `LegalPage.tsx`; legal text not reviewed; Google accounts never auto-linked to same-email password account (by design).
- Duplication to eyeball: two rate-limit mechanisms (in-memory `enforceLimit` vs DB `enforceSharedLimit`/`enforcePaidLimit`), so limits are per-instance for the in-memory ones (suggestions, hike, weather, trip-write, photo-upload, access); `MapPanel` vs `FakeMapPanel` fork for e2e.
- Public share page calls `enforceLimit("directions", share:token)` in-memory only.

## 6. e2e coverage vs features (e2e/*.spec.ts, 34 specs)

Covered: golden path, reopen trip, alternatives, change password, delete account, CSP, empty hint, export/PDF (incl. CJK, offline fonts), first-stop suggestions, hike, hydration timezone, keyboard reorder, layout fill, light-aware, marker fan, offline, optimize route, parking route, popover placement, POI search, reorder visited, route flow, settings, share link, shot list, short landscape, sky preview, suggestion photo, suggestions survive, weather, zoom-fit.

Gaps (no dedicated e2e found; verify only in unit tests `src/**/*.test.*` and `tests/api`):
- Sign-up flow and login failure/lockout/rate-limit UI; Google sign-in; sign-out-all-sessions; session expiry redirect with returnTo.
- Trip list: create/delete trip UI, trips list empty state; 404 for another user's trip.
- Stop photo upload (size/type rejection) and removal; photo `uploads` access control.
- Share link revoke then `/s/[token]` 404; share-view 429; shared-page noindex headers.
- GPX export and Apple/Google Maps links (only PDF paths clearly covered; check `export.spec.ts`).
- Cron endpoint auth (404 without secret) and `/api/[...unknown]` 404; bad percent-encoding 400.
- Dark mode, forced-colors, units/clock toggles on editor (settings.spec covers some).
- Priority "Must" optimize behavior on real data; undo of swap; delete stop; visited toggle outside reorder.
- Privacy/terms/offline fallback page rendering and `/manifest.webmanifest`.
- Real-service behavior (all e2e run with `EXTERNAL_APIS_FAKE=1`), so real Mapbox/Overpass/weather paths are untested end to end.


---

# Platform architecture map (Photo Op Planner, Next 16.4.6, React 19.3, Prisma 7)

Read-only mapping. No .env files opened (only .env.example). Line numbers refer to this worktree.

## 1. Build tooling and config
- package.json scripts: dev=`next dev`; build=`next build`; vercel-build=`node scripts/migrate-turso.mjs && next build`; typecheck=`next typegen && tsc --noEmit`; lint=`eslint --max-warnings 0`; test=`vitest run`; e2e=`playwright test`; e2e:server=`node scripts/e2e-server.mjs`; postinstall=`prisma generate`; db:migrate=`prisma migrate dev`.
- next.config.ts: poweredByHeader off; `distDir` from NEXT_DIST_DIR; `serverExternalPackages:["better-sqlite3"]`; headers(): security headers on `/:path*`, API CSP `default-src 'none'; frame-ancestors 'none'` on `/api/:path*`, `/sw.js` no-cache/no-store, `/s/:path*` no-referrer + noindex + `private, no-store`. Turbopack rule for tailwind css. `reactStrictMode` not set (Next default applies).
- vercel.json: region pdx1; cron `GET /api/cron/photo-cleanup` daily 04:17 (needs CRON_SECRET, else 404).
- vitest.config.mts: two projects: `db-and-server` (serial, per-pid sqlite file test-<pid>.db, globalSetup) and `no-database` (src/components, src/lib; jsdom opt-in per file). Env forced: RATE_LIMIT_DISABLED=1, TRUST_PROXY_HEADERS=1, SIGNUP_MIN_SECONDS=0, NEXTAUTH_SECRET=test-secret. tdd-guard reporter skipped on CI.
- playwright.config.ts: chromium only, 1 worker, port E2E_PORT (default 3100), webServer `npm run e2e:server`, retries 1 on CI.
- prisma.config.ts: schema prisma/schema.prisma, datasource DATABASE_URL (default file:./dev.db). Generated client in src/generated/prisma. Adapter chosen in src/server/db-adapter.ts: Turso libSQL if TURSO_DATABASE_URL else better-sqlite3.
- scripts/migrate-turso.mjs: applies prisma/migrations/*/migration.sql to Turso with an `_applied_migrations` table, one batch (transaction) per migration; skips if VERCEL_ENV is set and not production, or no URL. Naive `;` splitter (no triggers or semicolons inside literals).
- CI (.github/workflows): `check` (typecheck, lint, test, build, `npm audit --omit=dev --audit-level=high`, `npm audit signatures`) and `e2e` (playwright + poppler).
- Stray file in repo root: test-56395.db (leftover vitest DB; confirm it is gitignored).

## 2. Environment variables (names only)
| Name | Where read | Side | Req/Opt |
|---|---|---|---|
| DATABASE_URL | prisma.config.ts, db-adapter.ts, scripts/import-places.mjs, generated client | server | local (default file:./dev.db) |
| TURSO_DATABASE_URL / TURSO_AUTH_TOKEN | db-adapter.ts, migrate-turso.mjs, import-places.mjs | server/build | required when hosted |
| NEXTAUTH_SECRET | auth.ts:113, signup-guard.ts:14 | server | required in prod (signup falls back to a per-process random secret, signup-guard.ts:12) |
| NEXTAUTH_URL | read by next-auth internally (.env.example) | server | required off Vercel |
| NEXT_PUBLIC_MAPBOX_TOKEN | MapPanel.tsx:206, MapView.tsx:14, itinerary-download.ts:110 | CLIENT (inlined at build) | required for real map; must be pk.* |
| MAPBOX_TOKEN | external/mapbox.ts:30 | server | required for search/directions/geocode (logs and returns "temporarily unavailable" if missing) |
| NEXT_PUBLIC_MAP_FAKE | MapView.tsx:14, itinerary-download.ts:109 | CLIENT | optional (tests/offline preview) |
| EXTERNAL_APIS_FAKE (+VERCEL) | external/fake.ts:9 | server | optional; ignored when VERCEL is set (verified) |
| BLOB_READ_WRITE_TOKEN | photos.ts:18 | server | optional (Vercel Blob; else disk) |
| UPLOAD_DIR | photos.ts:22 | server | optional (default `uploads`) |
| FLICKR_API_KEY | external/flickr.ts:25 | server | optional |
| NPS_API_KEY | external/nps-alerts.ts:13 | server | optional |
| OVERPASS_URL | suggestions/overpass.ts:40, osm-hours.ts:42 | server | optional |
| CRON_SECRET | api/cron/photo-cleanup/route.ts:10 | server | required for cron to run |
| GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET | auth.ts:70,126 | server | optional (button hidden unless both) |
| SIGNUP_MIN_SECONDS | signup-guard.ts:17 | server | optional (default 3) |
| RATE_LIMIT_DISABLED | rate-limit.ts:65 | server | tests only; ignored in production (good) |
| TRUST_PROXY_HEADERS / TRUSTED_PROXY_DEPTH / VERCEL | rate-limit.ts:154-174 | server | optional off Vercel |
| NEXT_PUBLIC_SW | ServiceWorkerRegister.tsx:8 | CLIENT | optional (dev/e2e SW) |
| OPTIMIZE_MAX_CONCURRENT / OPTIMIZE_BUDGET_MS | optimize-slots.ts:16 (dynamic env[name]) | server | optional |
| SUGGESTION_SHARED_CACHE_DISABLED | suggestions/shared-cache.ts:13 | server | optional, NOT in .env.example |
| NODE_ENV | proxy.ts:57, db.ts, rate-limit.ts, cron route, SW register | both | built in |
| NEXT_DIST_DIR, E2E_PORT, E2E_PROD, CI, VERCEL_ENV, TZ (comment only) | config/scripts | build/test | optional |
| Bench-only (scripts/): LOCS_DIR, OP_DELAY, RESULT, STAGE, CASES, REPS, SIZES, SEED, CANDS, TIME, TIMED_CASES, MIX, ONLY, N, PLACES_DB | scripts/* | dev | n/a |

Client exposure: only NEXT_PUBLIC_MAPBOX_TOKEN, NEXT_PUBLIC_MAP_FAKE, NEXT_PUBLIC_SW. No server secret is referenced from a client module. The Mapbox pk token in the bundle is expected; its URL restrictions in the Mapbox dashboard cannot be verified from code.

## 3. Third-party services
| Service | Module | Timeout | Errors / cache |
|---|---|---|---|
| Mapbox Directions/Geocoding/Search Box/Matrix | src/server/external/mapbox.ts (token in query string); routes api/{geocode,geocode/retrieve,reverse-geocode,directions,locate,optimize} | 10 s (AbortSignal.timeout) | network error -> ExternalServiceError (user-safe message); JSON parse `.catch(null)`; TtlCache 10 min (directions 200, geocode/reverse/search/retrieve 300, matrix 100 entries); search falls back to geocode; directions route `Cache-Control: private, max-age=300`; limits `directions` 60/min, `optimize` 10/min |
| Mapbox GL (browser) | components/editor/MapPanel.tsx; itinerary-download.ts / static-map.ts (static images for PDF) | n/a | `map.on("error")` -> isMapFatalError -> banner; no WebGL -> FakeMapPanel |
| Overpass/OSM (suggestions, hikes, opening hours) | suggestions/overpass.ts (mirrors, AbortSignal.any + timeout, 429/timeout failover, one retry), hike/osm.ts (12 s query, maxsize cap, OverpassTooHeavyError), external/osm-hours.ts (5 s) | per module | failures degrade to null/empty; DB-shared cache (suggestions/shared-cache.ts); local places DB first (local-places.ts) |
| Open-Meteo forecast + archive (typical) | external/weather.ts, typical-weather.ts; api/weather(+batch) | 5 s forecast; typical has its own const | every failure -> `{available:false, reason}` with HTTP 200; memory cache 30 min, failure 1 min; browser Cache-Control 30 min / 1 day / 5 min / 1 min |
| NPS | hike/nps.ts, external/nps-alerts.ts (X-Api-Key header) | NPS_TIMEOUT_MS | `.catch(...)`; Optimize skips alerts without a key |
| Wikimedia Commons / Wikipedia | external/commons.ts, wikimedia.ts, wikipedia-notability.ts, place-photo.ts (provider chain, each `.catch(null)`) | 8 s photos, 5 s counts | host allow-list via allowedHttpsUrl (photo-http.ts); UA contains the deployment URL; place-photo limit 60/min |
| Flickr | external/flickr.ts | 5 s count, 8 s photos | app-wide budget 3000/h via shared limiter (fail-closed -> other source); no key -> skipped |
| Google sign-in | server/auth.ts (next-auth GoogleProvider) | next-auth | requires email_verified; refuses link-by-email if email already used (GoogleEmailInUse) |
| Turso | db-adapter.ts, shared-limit.ts, session-revocation.ts | libsql | single DB for app data, rate-limit counters, revocations, suggestion cache |
| Vercel Blob | photos.ts (private access, `photos/<uuid>.ext`) | SDK | served only via authed /api/uploads/[name] with ownership check, `private, no-cache` with an ETag from the photo name (access is checked on every request; a matching If-None-Match gets 304 without a Blob read or byte charge); failed deletions retried by cron |
| Fonts | next/font/google in layout.tsx | build time | self-hosted at build |

CSP connect-src allows only self + api.mapbox.com, events.mapbox.com, *.tiles.mapbox.com; img-src adds Wikimedia/Flickr hosts. All other third parties are called server-side only.

## 4. PWA
- Manifest: src/app/manifest.ts -> /manifest.webmanifest. name, short_name, start_url `/trips`, scope `/`, display standalone, bg #f4f3f0, theme #d9c7a3. Icons: public/icons/icon-192.png, icon-512.png, icon-maskable-512.png (purpose "maskable" as its own entry, correct). Missing: `id`, `lang`, `orientation`, screenshots, shortcuts; no apple-touch-icon / appleWebApp metadata and no `viewport`/`themeColor` export in src/app/layout.tsx (only app/favicon.ico).
- Service worker: public/sw.js (161 lines), registered by components/offline/ServiceWorkerRegister.tsx (prod, or dev with NEXT_PUBLIC_SW=1; scope "/"; errors swallowed). Served `no-cache, no-store, must-revalidate`. Cache `rtpp-offline-v3`.
  - Never touches `/api/*`, `/s/*`, non-GET, cross-origin.
  - Navigations: network; cached `/offline` only on network failure. No other HTML is cached.
  - `/_next/static/*`: cache-first (prod), ignoreSearch; `/icons/*` and `/offline`: network-first, cache fallback; `/fonts/*.ttf`: stale-while-revalidate with content-type validation. Max 200 static entries.
  - Update flow: install precaches `/offline` + its hashed assets then `skipWaiting()`; activate deletes older `rtpp-offline-*` caches and `clients.claim()`s; shell refreshed on activate and on the first successful navigation per SW lifetime. No in-app "update available" UI; a new worker takes over open tabs immediately.
  - Offline: only the static /offline page comes from the SW; trip data comes from per-device localStorage copies (lib/offline-store.ts: 20 trips, wiped on sign-out/user change, share token stripped). /trips and /trips/[id] are not served offline; launching the installed app offline at start_url `/trips` lands on /offline.
  - No `beforeinstallprompt` handling (browser default install UI only).

## 5. Auth, session, rate limiting, headers
- next-auth v4, JWT strategy (httpOnly encrypted cookie, default name/sameSite/secure; default 30-day maxAge not overridden), Credentials (bcryptjs) + optional Google. Handler src/app/api/auth/[...nextauth]/route.ts; pages signIn/error -> /login. Token carries `sv` (session version) and `sid` (revocable id), both checked against the DB on each session read (auth.ts:154-170); sign-out revokes sid.
- Login throttling: per-IP (route), per email+IP failure counter, per-email global ceiling 200/h (documented lockout trade-off), via the DB-backed shared limiter. Signup: signed timestamp token + honeypot + min seconds + per-IP/email limits.
- rate-limit.ts: in-memory per-instance buckets (not shared across serverless instances); auth-sensitive policies fail closed when the map is full and also use DB shared-limit. clientIp trusts x-vercel-forwarded-for / last XFF on Vercel, else only with TRUST_PROXY_HEADERS; IPv6 collapsed to /64.
- proxy.ts (Next 16 proxy): per-request CSP nonce (`'nonce-..' 'strict-dynamic'`; dev adds unsafe-eval; upgrade-insecure-requests only prod+https), 400 on bad percent-encoding, rate-limits /s/* (300/min/IP). Matcher excludes /api, _next/static, _next/image, icons, fonts, manifest, sw.js, favicon. The root layout reads `x-nonce`, so every page is dynamic.
- Static headers: X-Frame-Options DENY, nosniff, Referrer-Policy strict-origin-when-cross-origin, Permissions-Policy geolocation=(self) with camera/mic/payment/usb off, COOP same-origin, CORP same-origin, HSTS 1 year includeSubDomains (no preload). style-src has 'unsafe-inline' (documented: Mapbox/React).
- Cron: Bearer CRON_SECRET with timingSafeEqual, 404 otherwise.

## 6. Audit risks

Moved to the private notes on 2026-12-02 (`~/photo-app-notes/archive/QA_ARCHITECTURE-audit-risks.md`): the list names weaknesses that are not all fixed in the public code. This file is a snapshot of 2026-11-19; routes and counts may have changed since.
