## 1. 基线与授权边界

- [x] 1.1 隔离探针追踪 TUI/RPC/Web 的主子审批源、工具资格、现有后台确认、旧全局文件和并发会话状态；输出按操作/宿主划分的归属矩阵。
  - 实测归属矩阵（2026-12-23，隔离 `PI_CODING_AGENT_DIR` + 真实 Pi 1.10.0 RPC）：Forge 自有/公开接口委托的工具审批走有效策略（主控 `tool_call` gate、Worker 按根主控身份、搜索外部读取 `searchPermission`）；后台 Bash / 普通后台 Agent 的非 YOLO 当次决定留在既有 `ctx.ui.confirm`；计划版本、Goal 启动/验收、角色/设置管理决定留在工作流可信 UI；Pi/Pi Web/SDK/MCP/第三方扩展内部 `ctx.ui.confirm` 无公开代答接口，归属各自宿主（Web 弹窗实测状态：未确定，见 3.2）。工具资格以 `toolProvenance` 精确路径为准，未知/冲突/MCP 在 readOnly 下 fail closed（test/permission-gate.test.ts:227-286）。旧全局 `permissionMode` 窄版不扩权（真实 RPC：`legacy-yolo` 仍弹 `Run build/test in background?`）。并发双项目双会话隔离见 3.1。
- [x] 1.2 锁定需要用户决定的计划版本、Goal 启动和验收场景，与已授权工具调用分开建回归。
  - 实测（YOLO 全局真实 Pi RPC）：`goal_write` 草稿 0 弹窗；`/goal approve` 弹 `Workflow goal approve: goal-test`，拒绝后 `proof.txt` 未创建且无工具执行；用户明确确认后 `write` + `goal_complete` 0 额外确认（共 2 次确认，仅两笔用户决定）。`/plan edit` → `/plan approve` → `/plan run` 在 YOLO 下仍弹 `Enter Plan Mode (edit)`、`Approve displayed version only`、`Exit Plan Mode`、`Execution mode for`、`Attach Goal supervision`、`Run approved workflow`；`plan_close` 无证据时返回 `frozen checks failed or missing evidence`，未代签计划/启动/验收。对应单测：test/permission-gate.test.ts:559、test/slash-agent.test.ts:543-850。

## 2. 策略与界面

- [x] 2.1 实现会话、可信项目、全局三层解析、来源展示、继承及原子保存；测试损坏、重启、切换项目、分叉、已开会话和旧窄版兼容。
  - 实现/回归更新（2026-12-23）：`currentTrust` 让持久化项目拒绝覆盖宿主缓存的 trust=true。全局默认变更使继承会话的 permission epoch 失效，项目变更只影响该项目继承会话，会话/项目显式覆盖保留；Worker 权限与实时设置按根主控 session/project/trust 解析，不按 Worker/worktree 身份。主控后台 Bash 在授权阶段及启动前重验 live trust、权限和 epoch；`/agent` 将选择绑定到 session/workspace/trust 与 role source/config digest，并在派发边界复核。定向回归 `npm test -- test/permission-gate.test.ts test/permission-mode.test.ts test/permission-policy.test.ts test/permission-settings.test.ts test/shell-worker-trust-order.test.ts`：103 passed、0 failed、exit 0；`node tests/offline/permission-settings-rpc.mjs`（针对本轮源码隔离编译产物）：四层切换全过、0 provider turns、0 network。真实双项目双会话三模式矩阵见 3.1。全仓 typecheck 仍有 W5 归属的 4 个错误，见 3.2。
- [x] 2.2 独立会话批准记忆与 Git 去重，绑定主体/目标/参数并在撤权、队列、迟到响应、Worker 换次时重验。
  - 单测 test/permission-policy.test.ts:68-318 覆盖主体/项目/尝试/会话/操作/查询/文件身份绑定、并发共享提示、迟到答复、撤权/换模式/记忆切换失效、Git 独立去重与 Worker 归属。真实 Pi RPC：标准模式记忆关/开各跑 `grep`+`find` 两次外部搜索，Git 元数据每文件仅确认 1 次（1 distinctGitFiles / 1 gitPrompt），被拒 `secret.txt` 读取字节数 0、RPC 记录无正文泄漏、extension_errors 0。
- [x] 2.3 接入文件、搜索、Shell、后台命令与派工、MCP 和扩展审批，核实 YOLO 无交互与有交互均零额外工具确认；非 YOLO 后台保持当次同意。
  - 主控与 Worker 已接入中央 `tool_call` gate（src/forge/permission-gate.ts:307）。真实 Pi RPC 同脚本五类调用（read / write / 前台 bash / `npm test` 后台 / grep）：当前全量 YOLO 0 确认且 5/5 成功；后台普通 Agent 派工 YOLO 0 确认，standard/readOnly 各弹 1 次 `Start this background Agent?`；非 YOLO 后台 Bash 弹 1 次 `Run build/test in background?`，拒绝即 `user rejected`。宿主/第三方内部 `ctx.ui.confirm`（Pi / Pi Web 客户端、SDK、MCP 服务器或其他扩展）无公开 API 可由 Forge 代答或抑制，仍归各自宿主所有。
- [x] 2.4 同步双语菜单、README、旧测试与后台注释，列明不可由 Forge 接管的来源，不改 Pi Web。
  - 双语菜单经真实 RPC 与 test/permission-settings.test.ts:267-650 核对（英文/中文标题、生效模式与来源、三层值、记忆状态、`scopeHint`）；本变更 5 个测试文件与后台注释无旧“一律询问”断言；README.md:13,19 已列明作用域及宿主/第三方确认归属限制。未改 Pi Web。

## 3. 验收

- [x] 3.1 隔离 Pi 双项目双会话及 Worker 跑三模式与记忆矩阵；未授权草稿、仅批准、手动启动 Goal 后连续工作、暂停、撤权与验收全链验证。
  - 真实 Pi RPC 矩阵已固化在 `tests/offline/permission-settings-rpc.mjs --acceptance`（共享用户全局 `forgeharness.json`、两项目 `projA`/`projB`、每项目 `new_session` 双会话、后台 Agent Worker）：项目 YOLO 仅影响本项目两会话且 0 确认；A1 会话 readOnly 覆盖仅影响 A1（2 次后台当次确认、写/前台 bash 被拒）；全局 YOLO 只影响继承的 B，不覆盖 A1/A2 显式值；B1 会话 standard 覆盖与记忆 on/off 切换不串到 B2。结果：`matrix` 四格断言全过，extension_errors 0。Goal/计划/验收不可代签见 1.2；撤权与换模式失效由 2.2 单测及真实矩阵覆盖。
- [x] 3.2 真实 Pi Web 逐项核对弹窗归属和次数并对照 TUI/RPC；记录证据及独立客户端限制，执行类型检查、构建、回归及规范校验。
  - 已执行（TUI/RPC 侧弹窗归属与次数核对通过）：真实 Pi 1.10.0 TUI（xterm headless + `tui-pipe.cjs` + 隔离 HOME/agent/session，隔离编译产物）菜单头 `Permission mode · effective: YOLO (from global default) · session: inherit · project: inherit · global: YOLO · memory: off` 与 RPC 完全一致；同脚本 5 轮（write / 前台 bash / `npm test` 后台 / 普通后台 Agent / 结束）TUI 确认弹窗 0 次、providerTurns 5、network 0。RPC 侧 YOLO 0 确认、standard/readOnly 后台 Bash 与后台 Agent 各 1 次当次确认、Goal/计划/验收仅用户决定弹窗（见 1.2、2.3）。`openspec validate --all` → 9 passed, 0 failed；定向回归 103 passed / 0 failed；`node tests/offline/permission-settings-rpc.mjs` 与 `--acceptance` 全过。
  - D6/边界（2026-12-23）：真实 Pi Web 弹窗归属与次数已由候选 714b5142 标准/YOLO 浏览器实测覆盖（见下）；新 TUI 运行 `w5-714b5142-tools-perm` 尚未实跑，不猜结果，既有 TUI 证据来自前轮。第三方/宿主内部 confirm 仍归 Pi Web/SDK 各自宿主。
  - W5 收尾复核（候选 714b5142 tgz SHA256 `714b5142…`；typecheck/build 外层通过，串行全量 Vitest 197/197 文件 3273 通过/8 跳过，strict 9/9）：真实浏览器 Pi Web 标准模式拒绝路径 1 次 confirm 后 `user rejected`；批准路径 1 次 confirm、回执 `bg-offline-tool-3-6912ad22`、菜单 running（1/3 slots）、停止后两段通知（含 `finished(stopped by user, 0:00/600s, exit 1)`）；YOLO 主控后台 `bg-offline-tool-1-991468fd`、主控超时转后台 `bg-offline-tool-3-0782190b`（0:01/1s）、Worker 超时转后台 `bg-offline-tool-6-71d45d3c` 均 confirm 0、停止各两段通知且耗时正常（旧 `29966359:05 / 1s` 消失）。真实 Pi RPC `bounded-shell-bg-runs.mjs` 当前文案返回 `DRIVER_OK`（confirm 1、菜单 traversed、root exit observed、通知 2、extensionErrors 0、loopback 1/outbound 0）。证据 `P\runs\w5-714b5142-standard\harness\w6-standard-evidence.json`、`P\runs\w5-714b5142-yolo\harness\w6-yolo-evidence.json`、`B\round-714b5142\real-pi-bg-runs.log`（B=`w5-verify-20261223`，P=`pi-web-agegr-0.23.0-forge-goal.try1`）。3.2 勾选，W1 8/8。
