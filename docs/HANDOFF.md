# Handoff and task board

The one file that tracks the work and lets another Claude session or machine pick it up. **Update the Task board the moment any status changes**, then trust it, `git status` and `git log` over memory. Elsewhere: `docs/BACKLOG.md` = owner follow-ups and known gaps; `docs/RELEASE-CHECKS.md` = SEC and FINAL steps; `docs/LOCAL-PLACES.md` = local map data; `docs/design/` = specs; `docs/archive/` = history (old board rows, dated work notes, plans, reports). Private notes (attack findings, queues, scripts) live only on the Pi in `~/photo-app-notes/` and are not in git.

## START HERE (a fresh Claude session reads this first; rewritten 2026-12-02)

**Goal:** Photo Op Planner, a road-trip photo planner (Next.js 16, Prisma/libsql, next-auth, Mapbox). Live at https://photo-app-pi2o.vercel.app (Vercel project `photo-app-pi2o` only; `photo-app` is an empty duplicate).

**State (verify with `git status` and `git log`; updated 2026-12-04, second FINAL):** repo `~/Photo-App`, branch `main`, remote `gene500/Photo-App` (still public). Batch A113, A114, T22, F27 and its SEC fixes passed all local gates; see "Current work" for the push and live confirmation.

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

## Current work (2026-12-04)

**Now:** FINAL for the batch the owner asked for on 2026-12-04 (code audit for unoptimized code, then 20 attack and behavior passes): A113, A114, T22, F27 and SEC done; gates passed (typecheck, lint, vitest 3809, build, migrations twice, e2e 176 passed 2 skipped); Opus whole-codebase check found no High or Medium (Lows in `docs/BACKLOG.md`). Committing and pushing.

**Just finished:** SEC and the FINAL checks for this batch; legal pages reviewed/updated (LEGAL_UPDATED December 4, 2026; sign-out record now 31 days, suggestion cache wording). Owner note: the build id in `/sw.js?build=` needs Vercel "expose system environment variables".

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
| FINAL | Opus full check, push, Vercel, CI, smoke | active | 90 min | Heavy | Owner said "push" 2026-12-04 |
