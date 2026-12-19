# D6 accounting — native-computer-use + rpc-workers-widget (2026-12-19)

Candidate: current worktree build (`npm run build`, `dist/index.js`); build used by evidence 51–63 and 44,
including the post-D3 command-authorization rebuild (`62-build.txt`).
Traffic: all scripted/offline runs used loopback providers only; `blockedOutboundAttempts=0`; real model calls = 0;
real cua-driver actions were limited to owned `ForgeDesktopSmoke` / `ForgeDesktopWorkerSmoke` fixture windows.
No production Paseo daemon was connected. No npm install/publish/commit/push/archive was performed.

## 1. D3 preauthorization source contract — RESOLVED 2026-12-19 by user decision + command implementation

- **Original blocker**: Pi 1.10.0 could not distinguish direct user typing from startup args/RPC/queued/rewritten
  text (`source` always `interactive`/`rpc`; no direct-input marker), so the original source contract could not be
  implemented without a forbidden keyword allowlist.
- **User decision (2026-12-19)**: revise D3 to an explicit user-typed command under the existing `/forge` command:
  `/forge computer-use allow` (all), `/forge computer-use limit` / `limit read` (read-only),
  `/forge computer-use limit background` (background input only, added to cover the 7-dialog row),
  `/forge computer-use revoke`; each requires a `ctx.ui.confirm` dialog and takes effect only after confirmation.
- **Implemented & verified**: `openspec/changes/native-computer-use/design.md` D3, `specs/desktop-use/spec.md`
  requirement/scenarios and `tasks.md` 3.1/3.3 matrix updated; controller grant store (in-memory per main session +
  normalized trusted root + generation, revision invalidation, live Worker lookup, bounded audit ring, status view,
  tool-result waiver suffix), `/forge computer-use` handler with post-confirm trust/session/mode rechecks, and docs/Skill
  updated. 59: main real Pi 1.10.0 RPC + real cua-driver matrix = 9/4/7/0/9 dialogs across none/read/background/all/
  revoked, command confirmation dialogs, denied confirmation, invalid usage, chat text no grant, plan-mode refusal,
  untrusted-project refusal, status scope, saved text, 41 provider turns, realInference 0, network [], lockRows 0.
  60: default Worker same matrix = 4/7/0/9 with relays to owning main session and waiver receipts; role-off no tools.
  62: `tests/desktop-grant.test.mjs` 5 tests cover revision invalidation before confirmation and before dispatch,
  Worker live lookup/role disable/revoke, full-grant dangerous input/trust/session boundaries, scope/root/closed/disabled
  validation.
- **Impact**: 3.1/3.3/3.4/5.4 now ticked with real evidence; 2.3/2.7 full-preauth branches implemented and verified;
  5.1/5.2/5.7 final verification rerun recorded in `62-*`/`63-*`.
- **Owner**: closed (user decided; implementation verified).
- **Evidence**: `59-desktop-grant-matrix.txt`, `60-desktop-worker-grant.txt`, `62-node-test.txt`,
  `04-source-contract-conflict.md` (historical conflict record).

## 2. native-computer-use 5.5 real Computer Use matrix — ROW 3 EXECUTED; ROWS 2/6 USER-DEFERRED

- **Status**: row 3 executed 2026-12-19 in an isolated real Windows Terminal running Pi 1.10.0 TUI with the candidate
  dist, real isolated cua-driver 0.28.2 and an owned fixture window. The main agent drove the terminal and confirmed
  dialogs under the user's explicit direction in this session ("给我直接推进……不会实机验收吗"); rows 2 (user-hand
  deny) and 6 (`/crew accept`, `/swarm accept` real-UI acceptance) remain deferred per the user's earlier explicit
  answer "这次不用做" and are not claimed as executed.
- **Proven range**: rows 1/4/5 as mapped in `58-matrix-no-decision-rows.md` (`52`/`53`/`54`/`59`/`60`/`61`/`62`);
  row 3 additionally proven end-to-end in the real TUI by `64-wt-grant-acceptance.md`: `/forge computer-use allow`
  → RUN seven actions with 0 action dialogs; `limit` (read) → 4 dialogs; `limit background` → 7 dialogs; `revoke` →
  9 dialogs; `/new` and process restart both restore single-action permission dialogs; all confirmation dialogs shown
  and answered in the UI, screenshots `64-wt-03`…`64-wt-27`, provider/network logs show loopback only and 0 real tokens.
- **Impact**: 5.5 is satisfied for this round's scope; rows 2/6 are explicitly deferred by user choice and tracked here
  for later user acceptance.
- **Owner**: user (later perform deferred rows 2/6).
- **Rerun conditions/steps for rows 2/6**: user operates the isolated Windows Terminal session with the candidate build
  and makes the deny/accept decisions in the UI while the main agent dispatches and records.
- **Evidence**: `64-wt-grant-acceptance.md`, `64-wt-*.png`, `64-wt-provider.jsonl`, `64-wt-restart-provider.jsonl`,
  `64-wt-network.jsonl`, `64-wt-restart-network.jsonl`, `64-wt-smoke.txt`, `58-matrix-no-decision-rows.md`,
  `59-desktop-grant-matrix.txt`, `60-desktop-worker-grant.txt`, `61-native-desktop-rpc.txt`,
  `53-desktop-real.json.txt`, `54-worker.txt`.
- **D6 discipline note**: rows 2/6 deferral is the user's explicit choice; the user-directed row 3 leg is now closed
  with real-terminal evidence.

## 3. rpc-workers-widget 4.5 FrostPi real GUI — WAIVED 2026-12-19 by user ("经你同意豁免")

- **Missing**: FrostPi real GUI display of `pi-forge-workers` text widget (and Pi GUI/Paseo GUI display).
- **Reason**: FrostPi is not installed on this machine; user did not authorize installing it. The change design says
  do not install; RPC protocol evidence cannot substitute for GUI.
- **User decision (2026-12-19)**: asked in plain language whether to keep waiting for FrostPi or waive this round;
  user selected "这次不看了" — waive this round and record "经你同意豁免". Therefore 4.5 is closed by explicit
  user waiver, not claimed as GUI-tested.
- **Proven range (for the record)**: real Pi 1.10.0 RPC setWidget frames, ordering/truncation/privacy, dedicated
  widget key `pi-forge-workers`, zero extra protocol output, session switch/clear behavior (`52-workers-rpc.txt`,
  `52-todo-rpc.txt`, `52-tui-todos.txt`, 51 unit tests); TUI uses existing agent tree/AGENT TOP/Todo, no new
  `Forge 子代理` widget.
- **Previous closure check**: prior closure (2026-12-19 add-agents-overview-frostpi / add-todo-list) also carried
  FrostPi GUI unverified. That repeated debt is now closed by explicit user waiver for this round, not by repeating
  the gap as open debt.
- **Rerun conditions/steps (if user later wants)**: provide/authorize an isolated FrostPi profile with scripted
  provider and candidate extension; launch RPC through FrostPi, drive agents running/queued/clear, verify widget
  text placement/privacy and session isolation with Computer Use screenshots; do not connect production Paseo daemon
  and do not install without user authorization.
- **Evidence**: `52-workers-rpc.txt`, `56-d6-accounting.md` (this section), prior archived D6 text in
  `openspec/changes/archive/2026-12-19-add-agents-overview-frostpi/tasks.md:44` and
  `openspec/changes/archive/2026-12-19-add-todo-list/tasks.md:48`.
- **Status**: waived by user 2026-12-19; no longer open debt.

## 4. rpc-workers-widget 4.4 real Windows Terminal — RESOLVED 2026-12-19

- Original residual: dashboard `y` tree-overlay toggle was not observed via Computer Use because the active Windows IME
  composed raw letter key injection into artifacts. All other 4.4 items passed.
- **Resolution (same day, same candidate build)**: rerun with IME switched to English mode before injection.
  Sequence: isolated WT probe host restarted → `RUN` dispatched 4 workers (3 running / 1 queued in AGENT TOP) →
  `/agents` → 运行管理 → 仪表盘 → `y` toggled the Execution Tree overlay (4 agents with id/[queued|running],
  "y toggle tree view" footer) → `y` again restored the normal dashboard cards → dashboard closed, `/quit` exited,
  WT window closed, probe host stopped, temp root `.wt44-fP5kXE` and `wt44-state.json` removed.
- Evidence: `44-wt-y-rerun-idle.png`, `44-wt-y-rerun-running.png`, `44-wt-y-rerun-menu.png`,
  `44-wt-y-rerun-runs-menu.png`, `44-wt-y-rerun-dashboard.png`, `44-wt-y-rerun-tree.png`, `44-wt-y-rerun-back.png`;
  failed-IME first attempt retained as `44-wt-dashboard-y-attempt.png`. Summary: `44-wt-summary.md`.
- 4.4 no longer carries a gap.

## 5. Unverified environment legs already known

- Driver/desktop: local cua-driver 0.28.2 present at standard isolated location; real actions executed against owned
  fixture forms; no missing driver leg for this candidate.
- Interactive desktop: real Windows Terminal and fixture WinForms windows available; all interactive runs used isolated
  env; user's real config/credentials never touched. Real-terminal row 3 acceptance completed by the main agent under
  the user's explicit direction (`64-wt-grant-acceptance.md`); rows 2/6 remain user-deferred (§2).
- Real GUI clients: FrostPi/Pi GUI/Paseo not installed/verified — waived by user for this round (§3); Paseo production
  daemon untouched.
- No platform gaps requiring skip; no unrun 5.1/5.2/5.3 fixtures.
- Known non-change flake: `test/schedule-e2e.test.ts` (pre-existing real-timer test, untouched by this change) hit a
  timing failure under default Vitest concurrency in the final run; passes standalone (6/6) and full suite with
  `--maxWorkers=4` (155 files, 2265 passed / 6 skipped / 0 failed); recorded in `62-vitest-main-default-workers-flake.txt`
  and `62-schedule-e2e-standalone.txt`.
