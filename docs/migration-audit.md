# Pi Forge migration audit (2026-12-17)

Provenance and reuse audit for the local migration candidate. It records what was reused, adapted, or newly written. It is not acceptance evidence for real model quality, Paseo, or production install.

## Fixed sources and licensing

npm SHA-512 integrity and package metadata are in `source-inventory.json` (`packages`, `audit`). Original worktree hashes for the old OpenCode Forge and Computer Use trees are in `source-inventory.json` (`oldForge`, `oldComputerUse`); `src/forge/desktop/source.json` repeats Computer Use hashes beside the adapted code.

| Source | Version | License record | Use |
| --- | --- | --- | --- |
| `@groeponline/pi-agent-orchestrator` | 0.19.1 | MIT, LICENSE retained | Main extension base: 88 of 103 source files unchanged; 15 modified for Pi entry/persistence/isolation/tool ack/dashboard adaptations |
| `@earendil-works/pi-coding-agent` | 1.10.0 | MIT metadata; dependency, not vendored | Host API/SDK (`createAgentSession`, RPC, events, tools, UI); peer dependency |
| Old OpenCode Forge 0.37.1 worktree | local | MIT package metadata; file hashes recorded | Workflow file logic, crew gate, search engines, bounded check/process helpers |
| Old Computer Use 0.6.0 worktree | local | MIT metadata; file hashes recorded; independent copyright notice unverified, verify before external distribution | Desktop capture/MCP/driver/safety modules |
| `pi-dag-workflow` | 0.7.5 | MIT metadata; no LICENSE file verified in package | Reviewed only; no code copied |
| `pi-goal-x` | 0.36.4 | MIT, notice in THIRD_PARTY_NOTICES | Partial adaptation of dashboard formatting/box layout and two test cases |
| `pi-messenger` | 0.15.2 | MIT metadata; no complete LICENSE file in package/tag | Reviewed only; no code copied |
| `pi-subagents` | 0.90.0 | MIT metadata | Reviewed only; no code copied |

### Base source modifications

Unchanged base files match `orchestrator.sourceFiles` SHA-256 (88 files). Modified: `agent-manager.ts`, `agent-runner.ts`, `agent-types.ts`, `index.ts`, `notification-hub.ts`, `output-handler.ts`, `readonly-helpers.ts`, `schedule-store.ts`, `tools/agent.ts`, `tools/get-result.ts`, `ui/agent-dashboard.ts`, `ui/agent-detail.ts`, `ui/agent-file-helpers.ts`, `ui/agent-list-views.ts`, `ui/agent-wizards.ts`. Upstream-only release/CI tests stay under `tests/upstream-only/` with `REASONS.md`; they are indexed, not run as Forge acceptance.

## Old Forge source modules

Exact original SHA-256 below (also `source-inventory.json` -> `oldForge.src`). "Copied unchanged" means current file hash equals pre-migration hash; "adapted" means behavior retained with Pi host/approval/ledger seams changed.

| Old file | Original SHA-256 | Disposition | Current location |
| --- | --- | --- | --- |
| `config-rpc-host.ts` | `6c8d360691cad46f0739ebf62af1b84419bac2381272bd826dbe1dfed9b4a434` | not copied | `-` |
| `config-rpc-protocol.ts` | `fda162564b1b8ca5739365097de85bcd3bb8bdc1d1380e0d5f3e6d15c3f891e8` | not copied | `-` |
| `config-rpc-sync.ts` | `fdd1908cc2076128fa57d17928405249afa4c08c2bc5020ea96e46a4f2c618d6` | not copied | `-` |
| `crew-gate.ts` | `cb847bef58bcf17dc8b51119a12131b4c08f9ffd79dbe9637edccfea2d5ef8cc` | copied unchanged | `src/forge/workflows/crew-gate.ts` |
| `dispatch-depth.ts` | `97449487da1826481ccdd891653bf7ec323a95330626428666428cb4aec60b41` | not copied | `-` |
| `dispatch-prompt.ts` | `c8415e19a79ee636dc561ddc2d1b1bdfc2ffba436326493c7a91fae7e75c2641` | not copied | `-` |
| `dispatch-tiers.ts` | `7c4e8849cdaa5b6ff9ce25c12c23e6f991c32610cb72d2b9b794b7dcb2ded46e` | not copied | `-` |
| `family-sync.ts` | `e2aae1d198ff097f0df1af10a2967da2e07f89dde1c0e84d9b43e4af0719d954` | not copied | `-` |
| `file-identity.ts` | `0e08c8d39dc620d39cf0f2bd9f9d40aad40b044f8b2c57f5ea7c45a559e34f62` | not copied | `-` |
| `forge-config-edit.ts` | `9dfa2b2ef0fe5e11602ff5c371e8c097c6680dfce6bacb33ae2575453cc77a90` | not copied | `-` |
| `forge-config.ts` | `875e184b777ae3a204083c65db9f25b676823c63620aa78b0a63fa2444e9017b` | not copied | `-` |
| `goal-activity.ts` | `b3bb6bb594f3fb9b3f372af619a6e856569bc2575089d5b0a6fa77a214c259bc` | not copied | `-` |
| `goal-file.ts` | `6afff42171ce4b2c8736e611d9c37ff4ebde7d95f2df1352029cfb3d8b69d32b` | adapted | `src/forge/workflows/goal-file.ts` |
| `host-guard.ts` | `3e984829aa143884290d03ca0be2bc26fa50629bffa953ab7f5898bad3557e2a` | not copied | `-` |
| `jsonc-edit.ts` | `13ec0251f0858ddec42da9922d9ea93eca71e91aabaac1fc2f6d0af30cd10b43` | not copied | `-` |
| `model-catalog.ts` | `00b85bf22aa3e2f38e6dd82489f78758f3637297a6f8365dd7aba4064a693d56` | not copied | `-` |
| `models-dev.ts` | `9000e32815e89f29a42caf5c8d1db8faf0be9f12477c752f605ee4fbd2573532` | not copied | `-` |
| `native-child-gate.ts` | `53dcb7628c66bcd9be01784cddd5912a3ac202d1a16fc348ff37b1803262d54b` | not copied | `-` |
| `plan-file.ts` | `bf42abb8fd12da3440b5ff670a613e1636fcdd87c3c4397d33e9c3ee874b1c26` | copied unchanged | `src/forge/workflows/plan-file.ts` |
| `proc.ts` | `6c1f23071ab6ad3f578ef016612a3ee2dde59051a27ba9a8820be9d54de8e20a` | adapted | `src/forge/tools/proc.ts` |
| `roster-compile.ts` | `2f2977e611edcc540098fe5b836aae6d1f1c108ad0a15acf958fb5660e262549` | not copied | `-` |
| `run-check.ts` | `b3b938dfd1ca2e6296ec962af6adc35a50cf8457f8e6830d518a38219b245fbe` | adapted | `src/forge/tools/run-check.ts` |
| `search-authorized.ts` | `eac29fd84a8db34400529f12aa06d3b2bc5a889bdb49da826d65224fedf258fe` | adapted | `src/forge/tools/search-authorized.ts` |
| `search-core.ts` | `2e69f7f65e53afca701d1f12b4be3fbf70a8cd2f29b3b00b3c7330980b898d5d` | copied unchanged | `src/forge/tools/search-core.ts` |
| `search-engine.ts` | `0bcbea0d0d8a0a7b827471a13d415a8c5f71fc32e89438c4228e5d2efe057f7d` | copied unchanged | `src/forge/tools/search-engine.ts` |
| `search-js.ts` | `525a826a902a65b107322e68831a12c04073ece6f06f9a8804cfdc02bb8fedc0` | copied unchanged | `src/forge/tools/search-js.ts` |
| `search-pool.ts` | `df32e8ead59686d71a25794a2f35aa45018bf408502bd6930c27cee1c59a18d5` | copied unchanged | `src/forge/tools/search-pool.ts` |
| `search-rgstream.ts` | `37e57aef5b1ec4596c7ca64180c861dcd4b00c71b5131ed729722739aefa5508` | adapted | `src/forge/tools/search-rgstream.ts` |
| `search-worker.ts` | `61edc02858c14478a92c10259806126f1f6a02586565e0e55ef8af9381adbbc8` | adapted | `src/forge/tools/search-worker.ts` |
| `shell-select.ts` | `ac87e1504e95bbb4b5347e4d05ddc447eee2341d07c449ce0cc59bf14b02dd68` | copied unchanged | `src/forge/tools/shell-select.ts` |
| `stop-native.ts` | `a79db56e2edce3c9fd39748e10adfe79f999b0c7696d7606e2522fdeb181d8e8` | not copied | `-` |
| `stop-scope.ts` | `616932c4f5b766a90a64fd005f18f9ba738e82bb18a45387b1bf87a0d0d1e63d` | not copied | `-` |
| `swarm-ledger.ts` | `83776c28d12e89c29b31d319ed3c88adb0090900b0d50ee081fe35e0a67a4f21` | not copied | `-` |
| `swarm-native.ts` | `0292432848182f9ea4547987a4d24e911b91f2633ea1de82c2ba94f660619523` | not copied | `-` |
| `swarm-refill.ts` | `4dd47fc619f3e4353475f2b033565bade91102f4bd3e86abffdcd9c85660555b` | not copied | `-` |
| `swarm-scheduler.ts` | `1aaaab2f82262d078e372d09db5f1308dec68452fd7cb36685b87da8384e96e9` | adapted | `src/forge/workflows/swarm-scheduler.ts` |
| `tui/catalog.ts` | `ceda5631d00f95ba5f1afe006985f5a16f95b96011ced4bdbdab44133950fb62` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |
| `tui/contracts.ts` | `40e83f23dfc2faad40185cea47a696211647c4e6e35e65a747645379ae73025d` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |
| `tui/drafts.ts` | `0f339e8f3509664abece36b5405a99ec28f55a3d8d8015a45210c9f1cb8f08ed` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |
| `tui/entries.ts` | `a72563b637017aa053042919e5f796ec072acbd5b1b4f44b8441684c8a89ad6b` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |
| `tui/flow.ts` | `1b67222dd797f3c0a66ee9560e78a67ecd34415d94f33f471fc4913abc6af7ce` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |
| `tui/guard.ts` | `942c343d98e34997b824e10d2e92b0063f856bdeadcf553c0b8d303e3135fbd9` | not copied | `- (Pi-native /forge-pool UI: src/forge/pool/index.ts + validation.ts)` |

Remaining old Forge modules (`config-rpc-*`, `forge-config*`, `jsonc-edit`, `family-sync`, `roster-compile`, `host-guard`, `stop-*`, `swarm-ledger/native/refill`, `native-child-gate`, `file-identity`, `model-catalog`, `models-dev`, `dispatch-depth/prompt/tiers`, `goal-activity`, `tui/*`) are not copied wholesale. Their OpenCode RPC/config or in-memory executor seams were replaced by Pi-native pieces: `src/forge/pool/*`, `src/forge/ledger.ts`, `src/forge/scoped-files.ts`, `src/forge/workflows/*`, and base settings/agent registry. Only needed rules (for example swarm scheduling or role validation) were adapted and covered by workflow/pool tests.

## Old Computer Use source modules

| Old file | Original SHA-256 | Disposition | Current location |
| --- | --- | --- | --- |
| `capture.ts` | `ac07ee84bd05b8265cab8c627c9b8d43045bd431aa3c49e7e89278bac86364b2` | adapted | `src/forge/desktop/capture.ts` |
| `contract.ts` | `10cddad3af9d52f50f433e0d5fa53b9f95437e5253a1782c2d51b8007d414845` | adapted | `src/forge/desktop/contract.ts` |
| `driver-resolve.ts` | `03f25a191f030cf93f3d549ca4c447ab42324de0720e3e274053095f0ff4518f` | copied unchanged | `src/forge/desktop/driver-resolve.ts` |
| `event-correlator.ts` | `83ab35c48d2f62551b74f25a04156882878edb47e99bb9fa5a1b05beee8ede5a` | copied unchanged | `src/forge/desktop/event-correlator.ts` |
| `lifecycle.ts` | `141ecf99d5a07ec58a0fabc67c226c3a258c55bcfb382c76448ec5839b8a5f05` | adapted | `src/forge/desktop/lifecycle.ts` |
| `mcp-client.ts` | `f5a259d985a246e51697dfbcf9a4086d03994b69f1b703fd616ae77c774cb2df` | copied unchanged | `src/forge/desktop/mcp-client.ts` |
| `safety.ts` | `393864ff2a423343119f48ccc093048eb860fa91070f55fd413291ddbebb0cbc` | copied unchanged | `src/forge/desktop/safety.ts` |
| `session.ts` | `6d74e9a056ade6a404a3819c402e71394fe57781565faccb15ac81f34f406a65` | adapted | `src/forge/desktop/session.ts` |
| `shared-driver.ts` | `d9d36eb00e02e203e81458afa1c2d9bc54c77323ab82265f28271688e9b71b23` | adapted | `src/forge/desktop/shared-driver.ts` |
| `tool.ts` | `8f19004326678113cc38ed73f006482f17c1d9973217fec7f30b371c5d795ef3` | adapted | `src/forge/desktop/tool.ts` |

New desktop integration files: `src/forge/desktop/index.ts` (Pi tools/commands/17 actions), `lock.ts` (cross-process SQLite DesktopLock), `shared-driver-port.ts` (per-session port), `tool-shim.ts` (Pi tool adapter). The old OpenCode hooks and in-process session registry cannot serialize across Pi processes or provide required lease/epoch semantics.

## Modules newly written for Pi Forge, and why

| Module | Why old code was not reused directly | Evidence/tests |
| --- | --- | --- |
| `src/forge/ledger.ts` | No reviewed package provides one transaction atomically reserving run/attempt/claim, fencing control generation, separating reported/consumed/accepted/stopped, persisting receipts/wakes, and explicit durable handoff. pi-subagents completion-replay is file archive plus validation, not atomic SQLite receipt/attempt identity. | `tests/ledger.test.mjs`, `tests/offline/restart.mjs`, `wake-batches.mjs`, `wake-ledger.mjs` |
| `src/forge/reconcile.ts`, `reconcile-wake.ts` | Pi event lifecycle (`agent_before_settle`, `agent_settled`, `session_compact`, `session_compact_failed`, queued input, abort) differs from OpenCode hooks; needs one wake claim/batch and host-driven reconciliation. | `test/reconcile-wake.test.ts`, `tests/offline/wake.mjs`, `wake-race.mjs`, `compact-wake.mjs`, `retry-wake.mjs` |
| `src/forge/scoped-files.ts` | Old file identity helpers do not reserve write scopes across processes or enforce Pi read/write/edit overrides and unknown-tool observation. | `test/scoped-files.test.ts`, `tests/offline/scoped-rpc.mjs`, `write-dispatch.mjs`, `tests/ledger.test.mjs` path/alias/worktree cases |
| `src/forge/workflows/index.ts`, `commands.ts` | Needed one Pi workflow state/authorization/consumption layer over reused plan/goal/crew/swarm files, with trusted `ctx.ui.confirm` decisions and explicit handoff; old host glue was incompatible. | `tests/workflows/integration.test.ts`, `tests/workflow-commands.test.mjs`, `tests/offline/plan-rpc.mjs`, `goal-rpc.mjs`, `matrix-isolation.mjs` |
| `src/forge/workflows/goal-dashboard.ts` | Partial adaptation of pi-goal-x `percentageOf`, `fit`, `Box` header/line/footer and two tests; upstream full dashboard depends on its own GoalRecord/scheduler/i18n/controls and would misrepresent Forge state. | `tests/goal-dashboard.test.mjs` |
| `src/forge/pool/*` | Replaces OpenCode config RPC/config editing with Pi agent registry reload, validation, atomic edit, and `/forge-pool` TUI. | `test/forge-pool.test.ts`, `tests/offline/pool-worker.mjs`, `surface.mjs`, `tui-agents.mjs` |
| `src/forge/tools/index.ts` | Pi tool registration/adapter over reused search modules; OpenCode plugin wiring is incompatible. | `tests/forge-tools-search.test.ts`, `tests/offline/search-matrix.mjs`, `surface.mjs` |
| `src/forge/desktop/{index,lock,shared-driver-port,tool-shim}.ts` | Pi extension events/tools, cross-process lock, approval/lease split are new seams; action and safety modules were reused. | `tests/desktop.test.mjs`, `tests/desktop-unit.test.mjs`, `tests/offline/desktop-real.mjs` |

## Four other packages: merge decision summary (task 3.8)

- **pi-dag-workflow 0.7.5**: not copied. `pendingWake` is coupled to its goal/plan/budget state and host IO; its agent owner holds in-memory generation and cannot replace cross-process SQLite control. Upstream tests indexed by blob/hash only.
- **pi-goal-x 0.36.4**: partially adapted (formatting/box helpers and two upstream test cases) into read-only `/goal dashboard`; full dashboard/goal executor not ported to avoid a second executor and state mismatch.
- **pi-messenger 0.15.2**: not copied. Wave/lifecycle code reviewed as comparison only; package/tag lack a complete LICENSE file, so no code was copied. Upstream tests indexed only.
- **pi-subagents 0.90.0**: not copied. Completion replay is versioned file storage and its watcher/child-session couple to its own runtime; Forge uses `ForgeLedger` + single executor + `WakeCoordinator`. Upstream tests indexed only.

Receipt replay and single-executor evidence: `tests/ledger.test.mjs` (duplicate/stale receipts, atomic handoff, control fencing, late writer), `test/reconcile-wake.test.ts` (one claim/submit per wake, retry preserves claim, pause isolation), `tests/offline/wake-batches.mjs` (two batches, out-of-order, six consumed receipts, two wakes), `wake-race.mjs` (queued input/abort), `restart.mjs` (crash restart, no duplicate dispatch/replay), `compact-wake.mjs` and `retry-wake.mjs` (single wake across compaction/retry). Supervision state preservation across attach/pause/detach is covered by workflow supervision tests; Goal dashboard layout tests pass (`tests/goal-dashboard.test.mjs`).
