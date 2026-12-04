# Handoff and task board

The one file that tracks the work and lets another Claude session or machine pick it up. **Update the Task board the moment any status changes**, then trust it, `git status` and `git log` over memory. Elsewhere: `docs/BACKLOG.md` = owner follow-ups and known gaps; `docs/RELEASE-CHECKS.md` = SEC and FINAL steps; `docs/LOCAL-PLACES.md` = local map data; `docs/design/` = specs; `docs/archive/` = history (old board rows, dated work notes, plans, reports). Private notes (attack findings, queues, scripts) live only on the Pi in `~/photo-app-notes/` and are not in git.

## START HERE (a fresh Claude session reads this first; rewritten 2026-12-02)

**Goal:** Photo Op Planner, a road-trip photo planner (Next.js 16, Prisma/libsql, next-auth, Mapbox). Live at https://photo-app-pi2o.vercel.app (Vercel project `photo-app-pi2o` only; `photo-app` is an empty duplicate).

**State (verify with `git status` and `git log`; updated 2026-12-04):** repo `~/Photo-App` on the Pi, branch `main`, remote `gene500/Photo-App` (still public). HEAD and last pushed commit `8edda96`. **All work since is uncommitted** (see "Current work"); a plain clone does not have it. `attack.db` is a local test database to delete when the work ends.

**Moving to another machine:** on the Pi run `~/photo-app-notes/make-transfer.sh`; it writes `~/photo-app-transfer/photo-app-transfer.tar.gz` (work as a patch, private notes, Claude memory, RESUME.md; no `.env` files). Copy that file over privately and follow RESUME.md. Re-run it after any further change. Alternative once the owner approves: make the repo private and push the work to a `wip` branch (preview builds skip database migrations).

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

## Current work (2026-12-04)

**State:** everything since `8edda96` is uncommitted in the working tree (F22-E migration, A109, A110, F24). **T21 done** (reports in `~/photo-app-notes/findings/T21/`: analysis.md, browser.md): typecheck, lint, vitest 3663/3663, build passed; e2e 162 passed, 10 failed because the fake-map Move stops button sits where `mapClick` taps in phone-landscape (test-only; helper change trialled in a copy).

**In progress (F25):** two Sonnet agents in parallel: (1) limits: M1, M2, L1, L3, L4, L6, no browser; (2) map: e2e helper, B1 (marker drag released off the map, pre-existing), B2 (hover colours), B3 (buttons off screen on small sizes), one browser. (Both were cut off by the usage limit on 2026-12-04 and resumed after the reset.) **(1) is done:** shares openmeteo-user 4,000 and overpass-user 2,000 per day, plain limit messages (429), M1, M2, L1, L3, L4, L6 fixed; agent ran 2481 targeted tests, tsc and eslint clean; privacy/terms updated, LEGAL_UPDATED December 4, 2026 (legal check was not line by line: SEC/FINAL cover it). L2 and L7 not reproduced; L5, L8, L9 left (documented behaviour, owed live check, product choice). **Then:** main session re-runs all gates, SEC, FINAL (waits for "push").

**(2) is done too:** e2e helper and a smoke-test reload race, B1, B2, B3 fixed; its runs: phone-landscape, phone-small, phone 28/28 each, chromium map specs 43/43, 297 vitest. Small layout leftovers (Low, not fixed): 1024x768 large text Move stops touches the stop card by about 1 px; 568x320 large text with banner, hint and card runs below the screen; 320x568 xlarge (i) button partly under the sheet. **F25 completed:** gates on the combined tree pass (typecheck, lint, vitest 3697/3697 in 276 files, build, e2e 172 passed, 2 skipped; logs in `~/photo-app-notes/findings/F25/`). **Now:** SEC per RELEASE-CHECKS (notes in `~/photo-app-notes/findings/SEC-2026-12-04/`). Mechanical checks done: secrets scan clean (one README placeholder), no local files in status, no new NEXT_PUBLIC names or workflow changes, 29 routes; `npm audit` flagged dompurify 3.4.17 (high, via jsPDF, unused path, but CI would fail), updated lockfile only to 3.5.0 (released 2026-11-22), audit now 0, signatures pass, 39 PDF tests pass. **SEC completed:** three Opus reviewers, 0 High, 0 Medium (record: `findings/SEC-2026-12-04/record.md`; new Lows kept there until the owner decides on publishing). No code changed after the review. The dompurify update came after the last full gate run: FINAL repeats all gates. FINAL was waiting; then the owner asked for the small leftovers to be fixed (F26, two Sonnet agents: layout glitches with a browser; share-link map switch-off, monthly static-image caps, PDF fallback and share-link limit messages, hours/NPS limit notices, photo ceiling owner exemption). Then full gates, scoped SEC, FINAL waits for "push".

**Owner answers (2026-12-04):** keep `APP_PHOTO_LIMIT_GB` at 5; deploy the road-end reset without counting stops first (app is small); keep remaining-weakness notes private (moved to `~/photo-app-notes/findings/SEC-2026-12-04/residuals-private.md`). No open questions before "push".

**FINAL (2026-12-04):** gates pass (typecheck, lint, vitest 3724/3724 in 277 files, build, e2e 176 passed, 2 skipped; legal tests 14/14; prisma deploy on a fresh file and the Turso script twice, second run applied nothing); Opus whole-codebase check: 0 High, 0 Medium. Next: commit, push, Vercel, CI, live smoke test.

**Waiting on owner:** A111 go-ahead ("make it private").

**Owner follow-ups (not code):** GitHub "Keep my email addresses private"; `CRON_SECRET` set in Vercel; after deploy, one real PDF download and the items below.

**Owed after deploy:** one real PDF download (A109). Legal pages reviewed/updated, LEGAL_UPDATED December 4, 2026 (say so in the commit message).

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
| FINAL | Opus full check, push, Vercel, CI, smoke | active | 120 min | Heavy | Push approved in advance (2026-12-04) |
