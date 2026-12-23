# Legacy Forge entry mapping (2026-12-17)

All 19 old entry names from the migration design are accounted for. Tool names are registered in `src/forge/workflows/commands.ts`; commands are `/plan`, `/goal`, `/crew`, `/swarm` (acceptance uses `/crew accept <object> <task>` or `/swarm accept <object> <task>` in the matching mode) plus `/agents` (six-item overview: `Runs`, `Roles`, `Workflows`, `Settings & schedules`, `Health & diagnostics`, `Top widget`; English default with a global English/中文 switch in Settings), `/hooks`, `/forge`, `/agent`, and `/todos` — nine extension commands total. The Role Pool lives under `/agents` → `Roles` → `Role Pool (view, edit, create)`; the standalone `/forge-pool`, `/agents templates`, and legacy `/swarm-accept` / `/forge-desktop` entries were removed. `Roles` keeps the separate `Generate agent system…` entry, while manual role creation is Role Pool → New role.

| # | Old entry | Pi Forge replacement | Behavior / regression evidence |
| --- | --- | --- | --- |
| 1 | `plan_write` | `plan_write` tool; `/plan` | Creates draft plan; drafts authorize nothing. `tests/workflows/plan-file.test.mjs`, `integration.test.ts`, `workflow-commands.test.mjs`, `tests/offline/plan-rpc.mjs` |
| 2 | `plan_tick` | `plan_tick` tool; `/plan tick` | Marks approved task complete with generation/task checks; integration tests and `six-task-rpc.mjs` |
| 3 | `plan_approve` | `plan_approve` tool; `/plan approve` | Trusted `ctx.ui.confirm`, digest/generation recheck before frozen approval; `workflow-commands.test.mjs`, `plan-rpc.mjs`, `matrix-isolation.mjs` (forged approval rejected) |
| 4 | `plan_close` | `plan_close` tool; `/plan close` | Runs frozen bounded checks and validates acceptance evidence; `integration.test.ts`, `goal-rpc.mjs`, `six-task-rpc.mjs` |
| 5 | `plan_reopen` | `plan_reopen` tool; `/plan reopen` | Trusted reopen, clears completion evidence; `workflow-commands.test.mjs` |
| 6 | `plan_discard` | `plan_discard` tool; `/plan discard` | Trusted discard/abandon with stop fencing; `workflow-commands.test.mjs` |
| 7 | `goal_write` | `goal_write` tool; `/goal` | Creates unauthorized goal draft with finite budget/checks; `tests/workflows/goal-file.test.mjs`, `workflow-commands.test.mjs`, `goal-rpc.mjs` |
| 8 | `goal_check` | `goal_check` tool; `/goal check`/`show` | Pure-read budget and supervision status; integration tests, `goal-rpc.mjs` |
| 9 | `goal_complete` | `goal_complete` tool | Requests completion; host reconciles frozen checks before settlement; `goal-rpc.mjs`, `completion-matrix.mjs` |
| 10 | `goal_pause` | `goal_pause` tool; `/goal pause` | Trusted pause; preserves progress; workflow/command tests, supervision tests |
| 11 | `goal_resume` | `goal_resume` tool; `/goal resume` | Trusted resume/clear stopped; workflow/command tests, `wake-race.mjs` explicit input resume |
| 12 | `goal_discard` | `goal_discard` tool; `/goal discard` | Trusted goal removal without resetting execution; `workflow-commands.test.mjs`, supervision preservation tests |
| 13 | `crew_begin` | `crew_begin` tool; `/crew begin` | Trusted crew plan validation, wave/dependency checks; `tests/workflows/crew-gate.test.mjs`, `swarm-rpc.mjs --crew` |
| 14 | `crew_close` | `crew_close` tool; `/crew close` | Only after all tasks accepted and child stop confirmed; `swarm-rpc.mjs --crew`, `six-task-rpc.mjs` |
| 15 | `swarm_begin` | `swarm_begin` tool; `/swarm begin` | Trusted swarm plan/claim/seat validation; `tests/workflows/swarm-scheduler.test.mjs`, `swarm-rpc.mjs` |
| 16 | `swarm_update` | `swarm_update` tool; `/swarm update` | Read-only projection; task transitions require authoritative manager receipts; `swarm-rpc.mjs`, `integration.test.ts` |
| 17 | `swarm_status` | `swarm_status` tool; `/swarm status` | Shows state and admissible ready tasks; `swarm-rpc.mjs`, `swarm-card`/dashboard tests |
| 18 | `swarm_close` | `swarm_close` tool; `/swarm close` | Only after accepted tasks and confirmed stops; `swarm-rpc.mjs`, `six-task-rpc.mjs` |
| 19 | `forge_sync` | Not registered; replaced by role reload from the `/agents` Role Pool (formerly `/forge-pool`, removed 2026-12-19), `/hooks`, and Pi settings reload/effective feedback; role templates and `/agents templates` were removed | No old config RPC or second config file is activated. `test/forge-pool.test.ts`, `tests/offline/pool-worker.mjs`, `surface.mjs`, `tui-agents.mjs` |

## Additional Forge entries

- Workflow handoff: `plan_handoff` tool and `/plan handoff <object> <targetSession>` (trusted confirm, generation+digest CAS, atomic ledger transfer). Evidence: `tests/ledger.test.mjs`, `tests/workflows/integration.test.ts`, `tests/workflow-commands.test.mjs`, `tests/offline/matrix-isolation.mjs` (A hands to B; A fenced; B adopts).
- Goal attach/detach/approve: `goal_attach`, `goal_detach`, `goal_approve`; `matrix-rpc.mjs` 12 combinations, supervision preservation tests.
- Search overrides: same-name `grep` and `find` tools registered on Pi; dual engine, hidden, external approval, dedupe, selected root, invalid pattern, cancel, timeout. `tests/forge-tools-search.test.ts`, `tests/offline/search-matrix.mjs`, `surface.mjs`.
- Bounded check: `src/forge/tools/run-check.ts`; timeout/cancel/nonzero/missing interpreter/escape rejection in `tests/forge-tools-check.test.ts`.
- Desktop: native `computer_status` and `computer` tools (17 actions) registered by default with no enable command; first qualified request prepares the driver on demand, status is inert, and failures are not auto-retried. `PI_FORGE_DESKTOP_ENABLED=0` hides `computer`. The global `/agents -> Settings` **Computer use** switch (default disabled, global settings file only) enables desktop actions in every session with no per-session grant or per-action approval dialogs; when disabled, actions are refused before probing or locking. Roles use `computer_use: false` (default true when the global switch is enabled, subject to read-only/scope/denial limits); Workers relay non-standard-path confirmations to the owning main UI. Skill `skills/computer-use/SKILL.md`; `tests/desktop*.test.mjs`, `tests/offline/desktop-real.mjs`.
- Agent pool/TUI: `Agent`, `get_subagent_result`, `steer_subagent`, `/agents` six-item overview, Role Pool manual New role and model/thinking configuration, separate generated-agent-system entry, `/hooks`, `/crew accept`, `/swarm accept`, and the `pi-forge-workers` rpc-only workers widget; Pi TUI and worker tests. `/forge-pool` standalone entry, `/agents templates`, and the role-template subsystem were removed; settings use `forgeharness.json` (global plus trusted-project scopes with legacy `subagents.json` migration/fallback), and `/agents` defaults to English with a global English/中文 switch. `/swarm-accept` and `/forge-desktop` were removed by the native-computer-use / rpc-workers-widget changes.

## Search old-fixture mapping (task 3.3)

| Old fixture (hash in `source-inventory.json`) | Current coverage |
| --- | --- |
| `search-core.test.mjs`, `search-js.test.mjs`, `search-behavior.test.mjs` | `tests/forge-tools-search.test.ts` both `auto`/ripgrep and `builtin-js` engines; selected root, hidden toggle, dedupe, invalid regex, external approval/denial, no-UI fail-closed, cancel/timeout |
| `search-authorized.test.mjs` | `tests/forge-tools-search.test.ts` external link assertions, approval prompts/denial; `tests/offline/search-matrix.mjs` true Pi RPC approve/deny across both engines |
| `search-async.test.mjs`, `search-wiring.test.mjs` | `tests/offline/search-matrix.mjs` + `surface.mjs` (real Pi grep/find override, hidden result, invalid regex error, external target prompt) |
| `run-check`/`proc`/`shell-select` old checks | `tests/forge-tools-check.test.ts` escape rejection, timeout, nonzero, missing interpreter, cancellation pre/post spawn |
| `search-worker.ts` worker limits | `src/forge/tools/search-worker.ts` and engine timeout/cancel tests; no real model calls |

Old materials stay inert: `tests/offline/matrix-isolation.mjs` seeds old `.opencode/forge.json`/`state.json` before running and asserts content and directory entries are unchanged while Forge state lives in its ledger.

## Requirement task notes

- **3.1 Worker Pool**: `test/forge-pool.test.ts` (validation/atomic edit/reload), `tests/offline/pool-worker.mjs` (inherit, pinned, reject override with zero child dispatch, `--thinking` child request has `reasoning_effort:"high"`, child tools restricted to `read`, no recursive Agent/get_subagent_result), `tui-agents.mjs` (edit/reload).
- **3.2 Plan lifecycle**: `plan-rpc.mjs` (Bash write rejected in draft, one trusted approval, tick/check), `matrix-isolation.mjs` (A/B/C sessions, forged approval rejected, cross-session mutation denied, explicit handoff), `workflow-commands.test.mjs`.
- **3.5 Crew/Swarm**: `tests/offline/six-task-rpc.mjs` both modes (6 tasks, 7 read attempts, failed check returns for one bounded rework, old failure evidence retained, stop confirmation before release), `swarm-rpc.mjs` with `--crew` and swarm mode (seats, claims, wave/dependency unlock, check-before-next), `tests/workflows/*`.
- **3.6 12 combinations/external Skill/no CLI**: `tests/offline/completion-matrix.mjs` 12/12 final states, frozen checks, zero-confirmation normal completion; `matrix-isolation.mjs` external Skill coexistence and old-material inertness; supervision preservation tests; `completion-matrix.mjs` records ordinary completion confirmation counts.
