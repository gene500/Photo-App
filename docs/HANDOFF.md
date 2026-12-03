# Handoff and task board

The one file that tracks the work and lets another Claude session or machine pick it up. **Update the Task board the moment any status changes**, then trust it, `git status` and `git log` over memory. Elsewhere: `docs/BACKLOG.md` = owner follow-ups and known gaps; `docs/RELEASE-CHECKS.md` = SEC and FINAL steps; `docs/LOCAL-PLACES.md` = local map data; `docs/design/` = specs; `docs/archive/` = history (old board rows, dated work notes, plans, reports). Private notes (attack findings, queues, scripts) live only on the Pi in `~/photo-app-notes/` and are not in git.

## START HERE (a fresh Claude session reads this first; rewritten 2026-12-02)

**Goal:** Photo Op Planner, a road-trip photo planner (Next.js 16, Prisma/libsql, next-auth, Mapbox). Live at https://photo-app-pi2o.vercel.app (Vercel project `photo-app-pi2o` only; `photo-app` is an empty duplicate).

**State (verify with `git status` and `git log`):** repo `~/Photo-App`, branch `main`, remote `gene500/Photo-App` (public). HEAD and last pushed commit `a6874e0` (2026-11-23) until FINAL pushes. About 280 changed or new files are uncommitted (count with `git status`): F20-F22, A95-A108, SEC fixes. FINAL (2026-12-02) gates: typecheck, lint, vitest 3605/3605, build and migrations pass; e2e 169 passed, 2 skipped, 1 flaky (`phone-landscape` smoke), and the shot-list phone failure was the dev badge covering Save (fixed for the test server only, `E2E_NO_DEV_INDICATORS`). `attack.db` is a local test database to delete when the work ends.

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

## Current work: FINAL running (owner said "push" 2026-12-02)

**FINAL is BLOCKED at the push step (2026-12-02): GitHub rejected the push because the `gh` token on the Pi lacks the `workflow` scope (the commits change `.github/workflows/*`). Owner: run `gh auth refresh -h github.com -s workflow` (browser login), then say "push" again; the four commits are local on `main` (nothing else is left to do before the push: gates, Opus check, fixes, housekeeping, legal review and commits are done). Author identity used for the commits: "Gene S." with the GitHub no-reply address (the Pi has no git identity configured).** Earlier: **FINAL was active** (owner: "do everything and push"). Done: F22 (F22.5, F22-D), A95, A102-A105, A108, F23, GATE, SEC (0 High, 0 Medium after three re-review rounds of SEC-B-01). FINAL: gates passed, one Opus whole-codebase check found 0 High, 4 Medium, 2 Low (README usage-ping and visited-disc text, this file, screenshot masks, a comment); all Medium fixed in the working tree, then the post-fix gate, housekeeping, legal review, commits, push, Vercel and CI check and live smoke test follow. Reports: `~/photo-app-notes/findings/FINAL/`. Stop `mem-guard` and any Pi health monitor when the work ends.

**State:** see START HERE. Nothing from this work is committed or pushed until FINAL's commit step.

**Last checks (2026-12-02, FINAL gates):** see START HERE; logs in `~/photo-app-notes/findings/FINAL/`.

**Next:** FINAL step by step per `docs/RELEASE-CHECKS.md`: post-fix gate (typecheck, lint, vitest, build, related e2e), housekeeping (delete `attack.db`, `e2e.db`, `test-*.db`, `.test-uploads`; secrets rescan; legal review, `LEGAL_UPDATED` is already December 2, 2026), logical commits, push to `main`, Vercel (`photo-app-pi2o`) and CI (`check`, `e2e`), live smoke test.

**Waiting on the owner:** F22-E (re-check saved wrong road ends: A recommended / B), F22-G (durable drive-time reuse: A / B / leave), F2 questions, early push of the sign-in fix, and whether findings notes may be published in the public repo before a push. More owner items: `docs/BACKLOG.md` and the private notes `~/photo-app-notes/handoff-private-2026-12-02.md`.

**Restart helpers before agents run:** `~/photo-app-notes/mem-guard.sh 900` in the background and a health monitor (global rule 34).

## Task board

ID prefixes (owner, 2026-10-26): A = alpha (owner work items), T = testing passes by agents (bug hunts), F = fix passes, H = older bug sweeps (history), then SEC, then FINAL.

Statuses: pending, active, waiting, paused, blocked, completed, removed. Exactly one item is active at a time; `waiting` is only for FINAL before the owner's "push".
Visibility rule (owner, 2026-10-16): the task chart is shown in the terminal at the end of every reply, always.
Ordering rule (owner, 2026-10-16): anything added goes toward the end of the list, in the order asked; the list order is: owner work items, then the bug sweeps (H rows), then the final row; the absolute final row of every list is always one combined row: a full codebase check (Opus), then merge, push, and confirmation that Vercel and CI succeeded; nothing goes after it.
Last updated 2026-12-02 (FINAL active; SEC, GATE, A105, A108 and F23 archived). Older notes: 2026-11-25 (Pi setup; A93 removed by the owner; F3 and F4 are pushed, see git; A7 API budgets completed and archived; F1-F3 added; native apps: A1-A3, A5 and the removed iPhone row archived in `docs/archive/HANDOFF-ARCHIVE.md`)

### Open tasks

| ID | Task | Status | Est | Use | Notes |
|---|---|---|---|---|---|
| F2 | Opus-review leftovers (owner-only questions) | blocked | 5 min | Light | Needs the owner: PDF map colour (green vs beige), whether Mac downloads work (owner's PDF source), stop-marker dragging. Nothing for Claude to do; does not block T18 |
| F22 | Fix everything the Opus passes found | blocked | 20 min | Medium | F22.5 (legal pages, README) and F22-D builds are done in code and re-verified 2026-12-02 (tsc, eslint, 124 focused tests; not browser-checked). Left: the owner questions F22-E and F22-G, then SEC and FINAL |
| F22-E | Choice: re-check saved road ends | blocked | 15 min | Light | Owner question from F22.2: stops saved before the fix keep wrong answers (tunnel, motorway or gated road ends, straight-line walks) until moved. A data migration would reset them for a fresh lookup, which may make new paid calls |
| F22-G | Choice: make drive-time reuse durable | blocked | 30 min | Medium | Owner question: reuse is per server instance so re-optimize can still pay on Vercel. A: client keeps and returns drive times; B: database table (migration + privacy update); C: leave |
| FINAL | Opus full check, push, CI, live smoke | blocked | 2 h | Heavy | Redefined 2026-12-02, steps in `docs/RELEASE-CHECKS.md`. Status `waiting` until the owner says "push" (owner 2026-12-02), then `active` until completed; it runs straight through: gates, Opus whole-codebase check, fixes, housekeeping, commits, push to `main`, Vercel and CI, live smoke test, stopping only on a hard failure |
