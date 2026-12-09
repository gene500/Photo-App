# Handoff and task board

The one file that tracks the work and lets another Claude session or machine pick it up. **Update the Task board the moment any status changes**, then trust it, `git status` and `git log` over memory. Elsewhere: `docs/BACKLOG.md` = owner follow-ups and known gaps; `docs/RELEASE-CHECKS.md` = SEC and FINAL steps; `docs/LOCAL-PLACES.md` = local map data; `docs/design/` = specs; `docs/archive/` = history (old board rows, dated work notes, plans, reports). Private notes (attack findings, queues, scripts) live only on the Pi in `~/photo-app-notes/` and are not in git.

## START HERE (a fresh Claude session reads this first; rewritten 2026-12-02)

**Goal:** Photo Op Planner, a road-trip photo planner (Next.js 16, Prisma/libsql, next-auth, Mapbox). Live at https://photo-app-pi2o.vercel.app (Vercel project `photo-app-pi2o` only; `photo-app` is an empty duplicate).

**State (verify with `git status` and `git log`; updated 2026-12-04 after the second FINAL):** repo `~/Photo-App`, branch `main`, remote `gene500/Photo-App` (still public). Everything is committed and pushed (`b2ef05f..6b5434e` plus this handoff commit). Vercel `photo-app-pi2o` deployed, CI `check` (local vitest 3809/3809), `e2e` and `e2e-phone` succeeded, live smoke test passed.

**Moving to another machine:** a normal clone has all the work. Only the private notes and Claude memory are not in git: run `~/photo-app-notes/make-transfer.sh` on the Pi and copy `~/photo-app-transfer/photo-app-transfer.tar.gz` privately (ignore its empty `work.patch`).

**Rules:** the global `~/.claude/CLAUDE.md` and `CLAUDE.md` apply; commit trailers come from the session, not from this file.

**Setup on a new machine:**
1. `git clone https://github.com/gene500/Photo-App.git && cd Photo-App && npm ci` (postinstall runs `prisma generate`). Node 25.x, `gh` logged in with access to the repo.
2. Copy `.env.example` to `.env` and `.env.local` and fill in values (it lists every variable). The Mapbox token is not in git; never print or commit it or any `TURSO_*` value.
3. `npx playwright install chromium` (chromium only; no Safari/WebKit locally).
4. Recreate the gitignored `.claude/` folder: `.claude/settings.local.json` allows `Bash(npm run *)`; optional security-review skills in `.claude/skills/` (`audit-context-building`, `codeql`, `differential-review`, `fp-check`, `frontend-design`, `sarif-parsing`, `semgrep`, `sharp-edges`, `supply-chain-risk-auditor`, `variant-analysis`; copy from the old machine, or skip); tdd-guard stays disabled (`.claude/tdd-guard/data/config.json` = `{"guardEnabled":false}`), but TDD is still required: every task brief asks for a failing test first and each reviewer checks the RED/GREEN evidence. `~/claude-config` is the private repo behind `~/.claude/CLAUDE.md`: `git -C ~/claude-config pull --ff-only`.
5. Plugins from `anthropic-plugin-directory`: `superpowers` (6.4.2), `playwright`, `frontend-design`. User settings (`~/.claude/settings.json`): `model: opusplan`; `permissions.defaultMode: auto`; `modelSettings` `autoCompactWindow: 200000` for `claude-opus-5-5` and `claude-sonnet-5-5`; theme dark; editor mode normal; `inputNeededNotifEnabled` and `agentPushNotifEnabled` true; status line runs `~/.claude/statusline.sh`. Built-in skills used: `security-review`, `code-review`, `simplify`.
6. Read `AGENTS.md`: Next.js 16 has breaking changes; read `node_modules/next/dist/docs/` before writing Next-specific code.

**Commands:**
- `npm run typecheck && npm run lint`; `npx vitest run` (run the full suite alone; it flakes under load, re-run alone before calling a failure real).
- `npm run dev` (app); e2e: `npm run e2e` (port 3100, fresh `e2e.db`, fake externals `EXTERNAL_APIS_FAKE=1`, `NEXT_PUBLIC_MAP_FAKE=1`; it does not set `CI=1` or `E2E_PROD=1`; `E2E_PROD=1` runs the production build and is for `e2e/csp.spec.ts` only). On the Pi run e2e with `CI=1`.
- Agents that run e2e or browsers work in their own copy of the repo (`cp -cR` on macOS or `cp -R` on Linux for `node_modules`, never a symlink), own port, at most 2 at once (1 with a browser on the Pi), and stop servers by PID and delete their copy when done.
- Pi: `~/photo-app-notes/mem-guard.sh 900` in the background and a health monitor while agents work (global rules 32-34); `~/photo-app-notes/run-capped.sh <cmd>` for test scripts.
- Tools: Node v25.9, `gh` 2.100, Playwright (chromium), Mapbox GL, Vitest.

## Current work (2026-12-08)

**Now:** FINAL of 2026-12-08 (SEC2 fixes F30-F36 plus T35/T36 test passes and the F37 fix round, SEC3 clean, F37V browser re-check) is committed and pushed to `main` (see `git log`). Gates on the final tree: typecheck 0, lint 0, whole vitest 324 files / 4678 tests passed, production build 0, migrations twice (second run a no-op), `CI=1` e2e 179 passed / 2 skipped. Opus whole-codebase check: no High, one Medium (public list of weaknesses in this file, removed), Lows fixed or noted in the private notes (`findings/FINAL/opus.md`). Legal pages reviewed/updated, dated December 8, 2026.

**FINAL:** done (see Archive). Check Vercel `photo-app-pi2o`, CI and the live smoke result in the latest log line below.

**Waiting on owner:** A111 go-ahead ("make it private"); SEC2/SEC3/FINAL open decisions (private notes).

**Owner decisions still open:** the list is kept in the private notes (`~/photo-app-notes/findings/SEC2/` and `findings/SEC3/`, `findings/FINAL/`), not in this public repo. Settled this round: activity list keeps up to 110 rows per trip (50 ordinary, 30 stop_deleted, 30 member).

**Owner follow-ups (not code):** set `OWNER_USER_ID` in Vercel Production (three reviewers flagged it; the owner role from `OWNER_EMAIL` now needs a Google-verified account); confirm `CRON_SECRET`; Vercel "expose system environment variables"; GitHub "Keep my email addresses private"; restrict the Mapbox token; spending limits on Vercel, Mapbox and Turso; two-factor on GitHub, Vercel and Turso; block force-push on `main`; Google redirect list; Vercel deployment protection for previews; a Turso point-in-time restore test; check `PRAGMA foreign_keys;` prints 1 on Turso; download one real PDF (A109). When the repo goes private: security.txt contact and CodeQL need changes.

## Task board

ID prefixes (owner, 2026-10-26): A = alpha (owner work items), T = testing passes by agents (bug hunts), F = fix passes, H = older bug sweeps (history), then SEC, then FINAL.

Statuses: pending, active, waiting, paused, blocked, completed, removed. Exactly one item is active at a time; `waiting` is only for FINAL before the owner's "push".
Visibility rule (owner, 2026-10-16): the task chart is shown in the terminal at the end of every reply, always.
Ordering rule (owner, 2026-10-16): anything added goes toward the end of the list, in the order asked; the list order is: owner work items, then the bug sweeps (H rows), then the final row; the absolute final row of every list is always one combined row: a full codebase check (Opus), then merge, push, and confirmation that Vercel and CI succeeded; nothing goes after it.
Last updated 2026-12-02 (FINAL completed and archived; SEC, GATE, A105, A108 and F23 archived). Older notes: 2026-11-25 (Pi setup; A93 removed by the owner; F3 and F4 are pushed, see git; A7 API budgets completed and archived; F1-F3 added; native apps: A1-A3, A5 and the removed iPhone row archived in `docs/archive/HANDOFF-ARCHIVE.md`)

### Open tasks

| ID | Task | Status | Est | Use | Notes |
|---|---|---|---|---|---|
| A111 | Make the GitHub repo private | waiting | 5 min | Light | Owner chose private (2026-12-04); thorough history and GitHub scan found no secrets (private notes findings/A111); flip needs "make it private" |
| F37 | Fix round for T35/T36 findings (B, A1, A2 done; whole-suite gates running) | active | 60 min | Medium | |
| SEC3 | Final security check of everything uncommitted (owner permission to run SEC then FINAL, 2026-12-08) | completed | 40 min | Heavy | |
| FINAL | Legal review, e2e, migration rehearsal, Opus check, push, Vercel and CI, smoke test | active | 60 min | Heavy | Owner on 2026-12-08: "run sec then run final you have my permission to do all"; no second wait |


## Just finished 2026-12-06 (pushed as 4f13eed; Vercel, CI check/e2e/e2e-phone/CodeQL all success; live smoke passed)
Collaborative trips (A115, A116, A117), owner security alerts (A122), HIBP weak-password check (A121), security.txt (A119), CodeQL workflow, secret-rotation playbook (private), fix pass F28, T25 e2e spec fixed (3 pass on chromium). SEC done: 5 Opus area reviews (A-E), Semgrep (0 findings, a few rule timeouts), 15 attack passes (T23, local copy, 0 High/Medium), fuzz + who-can-see-what matrix tests (348), build-output scan (clean), scoped Opus re-review (0 High/Medium, 4 Low, 5 Info). Fixed after the re-review: per-account rate_limit_burst store (R1), remove-dialog text (R2), /invite landing page (R4 partly), callbackUrl non-ASCII (T23-1), tag characters in names (T23-2). The last three small edits got my own review only; FINAL's Opus check must cover them. Private findings and owner decisions: ~/photo-app-notes/findings/SEC/.
Legal pages were reviewed and updated for this batch; LEGAL_UPDATED still needs the push day (FINAL sets it and says "legal pages reviewed/updated").
Not fixed (recorded privately): B3, E8, D2 (Mapbox budget share, pre-existing), D4 (Flickr), R3, R4 (token stays in the login callbackUrl history entry), R5, R6-R9, T23-3/4.
After deploy: check Turso enforces foreign keys (PRAGMA foreign_keys; = 1).
FINAL review (Opus, 2026-12-06): one blocker (F2, editors saw photo controls that cannot work), fixed in F29 with F1 (sync banner after own saves), F3, F6 (privacy sentence), F9 (comment), F12 (QA_ARCHITECTURE routes). F4, F5, F7, F8, F10, F11 are in docs/BACKLOG.md. LEGAL_UPDATED set to December 6, 2026; legal pages reviewed/updated.

Owner follow-ups after this deploy: check `PRAGMA foreign_keys;` prints 1 on Turso; when making the repo private (A111) security.txt contact and CodeQL need changes (docs/BACKLOG.md F8); open owner decisions are in ~/photo-app-notes/findings/SEC/OWNER-DECISIONS.md.

## Just finished 2026-12-08: SEC2 security rounds (uncommitted, in the working tree)
Nine rounds, each followed by a fix pass: R1 static (5 Opus reviewers, 0 High) then F30; R2 live black-box plus fuzz/race/mutation (0 High/Medium) then F31; R3 attacker-goal chains (G data theft, H takeover and persistence, I cost and lockout, J abuse as designed and client state, K attack the fixes; one High: photos had no shared limit or cache, R3-I1) then F32; R4 tool scans (no secrets in tree or 535 commits of history, 0 npm audit prod issues, all 37 routes require sign-in plus limit or are public on purpose) ; R5 to R8 attacked each fix pass (F33 to F36); R9 found nothing at Low or above. Main changes: shared per-account photo read limits and a daily byte budget reserved before the read (refunded on missing or failed reads), photos `no-cache` with an ETag and 304 after the ownership check; own `password-proof` limiter; sign-out-everywhere and password change delete the account's invites; member joined/left/removed activity rows with a three-class trim; shared stop-move limit; Mapbox cached answers refused like fresh ones once a share is spent; field-level `base` conflict check on stop saves with Keep mine / Use theirs in the drawer; text cleaning limits (variation selectors, joiners, tag characters); offline copies expire on every read and wipe when signed out; new index on `RateLimitCounter.resetAt`. Reports are in the private notes `findings/SEC2/r1..r9`.
