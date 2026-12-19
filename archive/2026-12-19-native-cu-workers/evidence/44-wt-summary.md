# rpc-workers-widget 4.4 — real Windows Terminal TUI acceptance notes

Date: 2026-12-19. Candidate: `dist/index.js` built from the current worktree (same build as 51–54).
Host: Pi 1.10.0 in an isolated HOME/APPDATA/LOCALAPPDATA/XDG/PI_CODING_AGENT_DIR/session/Forge data root and test project.
Provider: loopback scripted OpenAI-compatible server only; network guard enabled; zero real model tokens or outbound attempts.
Driver: ZCode Computer Use bound to the isolated Windows Terminal app by pid; probe host `probes/wt-tui-host.mjs`.
Screenshots: `evidence/44-wt-*.png`. Scripted-provider event log for the main matrix session: `44-wt-events.json`
(second session, used only for the dashboard `y` probe, was stopped and its temp root removed; it wrote no additional evidence).

## Observed matrix

| Item | Action | Observed result | Evidence |
| --- | --- | --- | --- |
| Idle | Open isolated Pi 1.10.0 in real Windows Terminal | Clean prompt with model `script`; no worker widget, no extra Forge text panel, no todo/tree/top debris | `44-wt-idle.png` |
| Running and queued | Send `RUN` (four background fixture workers, streams held) | Existing agent tree shows active workers; AGENT TOP shows 3 active / 1 queued and 4 rows; no extra `Forge 子代理` panel appears in TUI | `44-wt-running-queued.png`, `44-wt-events.json` |
| Todo coexistence | Send `TODO` | Todo panel shows `Todos: 0/1 completed` and `#1 [pending] WT 待办与子代理共存`; worker tree and AGENT TOP unchanged | `44-wt-todo-coexist.png` |
| Existing AGENT TOP switch | `/agents` → 顶部统计栏 → 关闭; then `/agents` → 顶部统计栏 → 开启 | Off: message "Agent top widget disabled", AGENT TOP removed while tree and Todo remain; on: message "Agent top widget enabled…" and AGENT TOP restored | `44-wt-top-toggle-menu.png`, `44-wt-top-off-menu.png`, `44-wt-top-off.png`, `44-wt-top-on-again.png` |
| Dashboard | `/agents` → 运行管理 → 仪表盘 | Dashboard opens and lists the 3 running / 1 queued workers | `44-wt-dashboard.png` |
| Tree overlay switch (`y` in dashboard) | First attempt with active Windows IME produced composition artifacts and did not toggle; **rerun after switching IME to English mode succeeded**: dispatched `RUN` (4 workers), opened `/agents` → 运行管理 → 仪表盘, pressed `y` → Execution Tree overlay appeared (4 agents with id/[status], export footer), pressed `y` again → back to the normal dashboard cards | `44-wt-y-rerun-idle.png`, `44-wt-y-rerun-running.png`, `44-wt-y-rerun-menu.png`, `44-wt-y-rerun-runs-menu.png`, `44-wt-y-rerun-dashboard.png`, `44-wt-y-rerun-tree.png`, `44-wt-y-rerun-back.png` |
| Workers end | Send `RELEASE` twice (releases three running, then queued worker) | All four workers complete; Todo remains; AGENT TOP ends at 0 active rows | `44-wt-workers-ended.png`, `44-wt-workers-all-done.png` |
| Session switch + continued input | `/new`, then `HELLO` | "New session started"; tree, AGENT TOP and Todo clear; `HELLO` receives `hello-after-switch` and prompt continues accepting input | `44-wt-session-switch.png`, `44-wt-session-continue-input.png` |
| Narrow window | `super+Left` twice; window raster ~960×1208 (~100 columns); `RUN` + `TODO` | Tree, AGENT TOP (columns truncated to width), Todo panel and text wrap remain readable, no garbled/overflow output | `44-wt-narrow.png`, `44-wt-narrow-running-todo.png` |
| Clean exit | `/quit` | Pi exits and the isolated Windows Terminal window closes; no probe processes remain | probe cleanup |

## Residual

None. The earlier `y` tree-overlay residual was closed by the English-IME rerun (see matrix above); the initial
`44-wt-dashboard-y-attempt.png` is retained only as the failed-IME record. The full 4.4 matrix now passes in real
Windows Terminal. No temp probe roots or WT windows remain.
