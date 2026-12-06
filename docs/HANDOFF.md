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

## Current work (2026-12-06)

**Now:** FINAL for the collaborative-trips batch is done. Next: only A111 (owner says "make it private"). Design: `docs/design/2026-12-06-collaborative-trips.md`. Owner decisions are in the "Just finished 2026-12-06" section below.

**Just finished:** see the 2026-12-06 section at the bottom (the earlier FINAL of 2026-12-04 pushed A113, A114, T22, F27 at `6b5434e`).

**Waiting on owner:** A111 go-ahead ("make it private").

**Owner follow-ups (not code):** download one real PDF to check the beige map (A109); confirm `CRON_SECRET` and `OWNER_USER_ID` are set in Vercel; GitHub "Keep my email addresses private"; check `docs/BACKLOG.md` items.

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


## Just finished 2026-12-06 (pushed as 4f13eed; Vercel, CI check/e2e/e2e-phone/CodeQL all success; live smoke passed)
Collaborative trips (A115, A116, A117), owner security alerts (A122), HIBP weak-password check (A121), security.txt (A119), CodeQL workflow, secret-rotation playbook (private), fix pass F28, T25 e2e spec fixed (3 pass on chromium). SEC done: 5 Opus area reviews (A-E), Semgrep (0 findings, a few rule timeouts), 15 attack passes (T23, local copy, 0 High/Medium), fuzz + who-can-see-what matrix tests (348), build-output scan (clean), scoped Opus re-review (0 High/Medium, 4 Low, 5 Info). Fixed after the re-review: per-account rate_limit_burst store (R1), remove-dialog text (R2), /invite landing page (R4 partly), callbackUrl non-ASCII (T23-1), tag characters in names (T23-2). The last three small edits got my own review only; FINAL's Opus check must cover them. Private findings and owner decisions: ~/photo-app-notes/findings/SEC/.
Legal pages were reviewed and updated for this batch; LEGAL_UPDATED still needs the push day (FINAL sets it and says "legal pages reviewed/updated").
Not fixed (recorded privately): B3, E8, D2 (Mapbox budget share, pre-existing), D4 (Flickr), R3, R4 (token stays in the login callbackUrl history entry), R5, R6-R9, T23-3/4.
After deploy: check Turso enforces foreign keys (PRAGMA foreign_keys; = 1).
FINAL review (Opus, 2026-12-06): one blocker (F2, editors saw photo controls that cannot work), fixed in F29 with F1 (sync banner after own saves), F3, F6 (privacy sentence), F9 (comment), F12 (QA_ARCHITECTURE routes). F4, F5, F7, F8, F10, F11 are in docs/BACKLOG.md. LEGAL_UPDATED set to December 6, 2026; legal pages reviewed/updated.

Owner follow-ups after this deploy: check `PRAGMA foreign_keys;` prints 1 on Turso; when making the repo private (A111) security.txt contact and CodeQL need changes (docs/BACKLOG.md F8); open owner decisions are in ~/photo-app-notes/findings/SEC/OWNER-DECISIONS.md.
