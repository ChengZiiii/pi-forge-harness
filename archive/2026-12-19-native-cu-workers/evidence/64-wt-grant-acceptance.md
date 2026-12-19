# 5.5 行 3 真实 Windows Terminal 实机验收（2026-12-19）

- 候选：当前工作树 `dist/index.js`（与 `62-build.txt` 同一候选），隔离环境内真实 Pi 1.10.0 交互式 TUI，
  Windows Terminal 1.25.3131.0，窗口截图 1115×628；自有 `ForgeDesktopSmoke` WinForms 测试窗（PID 93664）。
- 隔离：`tests/offline/hardened-env.mjs` 的 `createIsolatedEnv`；隔离目录复制真实 cua-driver 0.28.2 并校验
  `mcp_invocation` 指向副本；脚本模型为 127.0.0.1 回环 HTTP（端口 65149 / 重启后 61388），真实模型调用与
  外联均为 0（`64-wt-network.jsonl`、`64-wt-restart-network.jsonl` 只有 `allowed-loopback` 记录）。
- 执行者说明：用户 2026-12-19 在对话中明确指示主代理直接推进实机验收（“给我直接推进……不会实机验收吗”），
  本表由主代理在隔离 Windows Terminal 中注入按键并确认弹窗执行；未改动真实用户配置、真实项目或凭据。
  行 2（用户亲手拒绝）与行 6（`/crew accept`、`/swarm accept` 实机验收）仍按用户先前明示“这次不用做”留待以后。
- 宿主脚本：`archive/2026-12-19-native-cu-workers/probes/wt-grant-accept-host.mjs`（`--smoke` 自检 `SMOKE_OK`）。

## 步骤与结果

1. 隔离终端打开后显示 v1.10.0、`[Skills] computer-use`、`[Extensions] dist`，无旧命令。
2. 输入 `/forge computer-use allow` 回车，出现紫色确认框 `Confirm desktop session authorization?`：
   Session `wt-grant-accept`、Current scope `none`、New scope `all`、Change `allow read, background input, and foreground
   (0 action dialogs for the seven-action sequence)`、Applies to main session and eligible Workers (live lookup, never copied)、
   Duration in memory until revoke/session stop/switch/new/restart/trust loss，以及 Still enforced 列表；选择 `Yes` 回车后
   输出 `confirmedByUserDialog: true`、scope `all`、audit `session-authorization` `allowed`。确认框样式见
   `64-wt-24-allow-again-confirm.png`（第二次 allow 的同一对话框）。
3. 输入 `RUN`，脚本模型依次请求与证据 59 相同的七个动作（list_windows、capture ax、capture vision、zoom、
   前台 type、前台 key、capture ax）。全授权下 **0 次动作弹窗**，结果出现
   `Desktop authorization: session grant (all) waived computer:foreground, computer without dialogs` 与
   `waived computer:read without dialogs`；测试窗文本保存为 `forge desktop smoke`；provider 8 turns。
   截图 `64-wt-03-all-run.png`，provider `64-wt-provider.jsonl` turn 1–8。
4. 输入 `/forge computer-use limit`，确认框显示 Current scope `all` → New scope `read`，并明确
   `read actions skip dialogs; input and foreground still ask: 4 dialogs for the seven-action sequence`
   （`64-wt-04-limit-confirm.png`）。确认后 `RUN`：读屏动作免问（带 `session grant (read) waived computer:read without dialogs`），
   依次出现 4 次动作弹窗：`computer:foreground`（type）→ `computer`（type）→ `computer:foreground`（key）→
   `computer`（key）；截图 `64-wt-05` 至 `64-wt-08`，完成后 `64-wt-09-limit-run-complete.png`；保存文本追加为两遍；
   provider turn 9–16。
5. 输入 `/forge computer-use limit background`，确认框 Current scope `read` → New scope `background-input`，
   提示 `read and foreground still ask: 7 dialogs for the seven-action sequence`（`64-wt-10-limit-background-confirm.png`）。
   确认后 `RUN` 共出现 **7 次动作弹窗**：读屏 5 次（代表 `64-wt-11` 第 1 次 read、`64-wt-14` 第 7 次 read），
   `computer:foreground` type 与 key 各 1 次（`64-wt-12`、`64-wt-13`），后台输入权限 `computer` 被免问并带
   `session grant (background-input) waived computer without dialogs`；完成截图 `64-wt-15-limit-background-run-complete.png`；
   保存文本三遍；provider turn 17–24。
6. 输入 `/forge computer-use revoke`，确认框 Current scope `background-input` → New scope `none`，明确
   `revoke this session's desktop authorization and restore per-action confirmations`（`64-wt-16-revoke-confirm.png`）。
   确认后 `RUN` 立即恢复每动作确认，共 **9 次动作弹窗**：read 5 次（`64-wt-17` 第 1 次、`64-wt-22` 第 9 次）、
   type 的 foreground + computer（`64-wt-18`、`64-wt-19`）、key 的 foreground + computer（`64-wt-20`、`64-wt-21`）；
   完成截图 `64-wt-23-revoked-run-complete.png`；保存文本四遍；provider turn 25–32。
7. 再次 `/forge computer-use allow` 并确认（`64-wt-24-allow-again-confirm.png`），随后输入 `/new` 出现
   `✓ New session started`（`64-wt-25-new-session.png`）。新会话中输入 `RUN`，首个 `computer/list_windows` 立即弹出
   `Desktop permission: computer:read` 单动作确认框（`64-wt-26-new-session-permission-required.png`），说明旧许可不跨会话生效；
   取消全部 7 个动作弹窗后回到提示符（provider turn 33–40，全部返回 denied）。
8. 在提示符再次执行 `/forge computer-use allow` 并确认后输入 `/quit`，终端窗口关闭；重新启动同一隔离宿主得到新进程
   与新临时根（端口 61388），新终端输入 `RUN` 后首个 `list_windows` 同样弹出 `Desktop permission: computer:read`
   （`64-wt-27-restart-permission-required.png`），说明停止并从磁盘重启后无旧许可；取消其余弹窗并 `/quit` 退出，
   重启 provider `64-wt-restart-provider.jsonl` 8 turns、网络只有回环 61388。

## 收尾

- 测试窗与终端窗口、验收宿主进程均已关闭，两个临时隔离根目录已清理；`wt-grant-accept-state.json` 已移除。
- 本证据补足 5.5 行 3 的真实 Windows Terminal 确认腿；行 1/4/5 仍由 `58/52/53/54/59/60/61/62` 覆盖，
  行 2/6 按用户明示本次不做并记入 D6。
