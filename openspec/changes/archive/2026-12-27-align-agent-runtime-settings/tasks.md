## 1. 复现与基线

- [x] 1.1 记录唯一短名和完整名从工具到启动的参数、角色界面来源、实际轮次及宿主先压缩的事件顺序；对未复现路径保留反例。
  - 改前 `node node_modules/vitest/vitest.mjs run test/align-agent-runtime-settings.test.ts --no-color --retry=0`：12 个反例测试失败。真实工具→管理器→runner、替身 Pi 会话：前后台 fixture/unique-v1 均启动，unique 在管理器报 invalid task model，未二次启动。项目设置指向 fixture/unique-v1 时面板仍显示 inherit (parent)。无覆盖第 30 轮 steer、第 35 轮 abort；角色 3 + 2 在 3/5，角色 0 在 36 轮内均无动作（未复现预算本身偏差）。按本地 Pi agent-session.js:2699,2789,761 公开事件模拟 threshold → session_compact_failed → agent_settled 后逻辑请求 2 而非 1；真实 Pi 时序留 3.1。

## 2. 实现与针对性回归

- [x] 2.1 保持已解析模型身份直到派遣复核；覆盖前后台、固定模型冲突、不可用和排队撤销，断言不擅换模型。
  - `node node_modules/vitest/vitest.mjs run test/align-agent-runtime-settings.test.ts --no-color --retry=0 -t 'dispatches|compares|revoked'` 4 通过：前后台短名与完整名均到 fixture/unique-v1；同一固定模型可用，冲突及缺失不启动；排队撤销后即使另一提供方有同 ID 也不启动。
- [x] 2.2 对齐角色配置器有效来源与轮数说明；覆盖无文件、缺键、显式默认、覆盖清除重载、配置零值和切项目，核对 Worker 实际模型、预算与宽限。
  - `test/align-agent-runtime-settings.test.ts:102–182` 通过：无文件/缺键/显式默认均为 30 + 5；角色 3 + 2；角色及默认 0 均未提前停止。清除固定模型后面板、后台确认与 Worker 会话创建均指向全局默认。项目→全局→清空分别启动 unique-v1、other、parent，轮数 2 + 1 → 30 + 5，读取不回写。
- [x] 2.3 按可观察的自动尝试去重；对照宿主先发、Forge 先发、失败、显式重试、新叶节点和另一会话，统计逻辑请求并核对原历史保留。
  - `test/align-agent-runtime-settings.test.ts:183–238` 通过：模拟原生阈值失败、手动重试、新叶 Forge 先发、另一会话、切回原会话，累计 1/2/3/4/4。增强摘要注入 registry 失败，自动一次、显式一次，结算未补发，警告与原分支不变。

复审补测：修复前 `node node_modules/vitest/vitest.mjs run --retry=0 test/align-agent-runtime-settings.test.ts --no-color` 14 通过、4 失败：保存回执错误断言父模型；确认期间更改/清除项目默认后实际创建 other/parent；Pi 内存会话追加回执后补发 1 次。修复后：

- 2.1 `test/align-agent-runtime-settings.test.ts:240–251` 两种确认期间漂移均明确报 model changed，零 Worker 创建。
- 2.2 `test/align-agent-runtime-settings.test.ts:68–92,115–128` 配置器选择继承→预览→保存→重载成功，回执、重新打开、后台确认及 Worker 创建均为全局 fixture/other。
- 2.3 `test/align-agent-runtime-settings.test.ts:252–276` 用 Pi SDK SessionManager.inMemory 追加多条 subagents:record，叶 ID 改变但不补发；新消息、custom_message 各独立触发一次。
- `node node_modules/vitest/vitest.mjs run --retry=0 test/align-agent-runtime-settings.test.ts test/role-receipt.test.ts test/role-config-ui.test.ts test/role-config-flows.test.ts test/role-operations.test.ts test/compaction-summary.test.ts test/compaction-settings.test.ts test/orchestration-dispatch-integration.test.ts test/model-resolver.test.ts test/agent-manager.test.ts test/agent-runner.test.ts --no-color` 11 文件 285 通过、1 跳过；`npm run typecheck` 通过。

2.2 全量反馈复核：`node node_modules/vitest/vitest.mjs run --retry=0 test/agent-wizards.test.ts --no-color` 修前 18 通过、2 失败（:252、:302），规范模型与可用性恢复在标题首行，来源单列，原断言不改；修后 20/20。另运行 align-agent-runtime-settings、role-config-ui、role-config-flows、role-receipt 四文件 53/53，`npm run typecheck` 通过。

## 3. 真实链路与收尾

- [x] 3.1 真实 Pi 隔离宿主使用本地可计数响应，检查角色面板、实际 Worker 调用、有限预算停止及摘要失败后结算；验证原用户设置不变并排除网络重试干扰。
  - 2026-12-27，唯一 `pi-forge/` 仓库根，`docs/reconcile-historical-design` @ 68b8b05 含工作区改动，0.9.1，dist/tools/agent.js、dist/forge/compaction-controller.js、dist/ui/role-config-ui.js SHA256 前 16 位依次 b9876e6d0c3e2e88、2433aab214f59a8e、dfef68cc529e294b。默认 Pi 1.12.0 版本检查拒绝，驱动明确选用仓库 node_modules/.bin/pi.cmd 与 SDK 1.10.0，不改全局设置。
  - `node archive/2026-12-27-forge-review/align-agent-runtime-settings/runtime-rpc.mjs` 退出 0，11 组，get_commands 核实加载 dist/index.js。/agents → Roles → Role Pool 核对有效来源；前后台 unique 与完整名都实际发给 unique-v1，后台显式 get_subagent_result 收到预算停止，固定冲突及不存在各 0 次 Worker。省略模型按全局/项目/父会话生效；无文件、缺键、显式默认均第 31 次请求见宽限、35 轮 aborted；角色 3+2、项目 2+1、全局 1+1 分别停止于 5/3/2，零值 36 轮无宽限正常完成。
  - 摘要桩禁重试：两条普通消息共 3 次调用，threshold start → end (aborted, willRetry=false) → settled，告警历史未改，手动重试累计 4，分支仍有原消息且无 compaction；新输入前后各一次宿主阈值，累计 7，另一会话累计 10（5 普通 + 5 摘要）。隔离设置逐字节未变、无文件未补写，摘要无网络，Worker 仅独立回环端口；临时目录由 finally 清理。
  - `node archive/2026-12-27-forge-review/align-agent-runtime-settings/runtime-tui.mjs` 两次退出 0。真实 Pi TUI，132×42 xterm 管道模拟终端，非真实窗口或 PTY；键盘进入角色详情并滚动，见 `subagent default (global): offline-script/script` 与 `30 + 5 grace (default)`，退出后设置不变、模型和网络事件 0。
- [x] 3.2 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。

- 本轮 `npm run typecheck`、`OPENSPEC_TELEMETRY=0 openspec validate align-agent-runtime-settings --strict` 通过；`node node_modules/vitest/vitest.mjs run --retry=0 test/align-agent-runtime-settings.test.ts test/agent-wizards.test.ts test/role-config-ui.test.ts test/role-config-flows.test.ts test/role-receipt.test.ts test/compaction-summary.test.ts test/compaction-settings.test.ts test/model-resolver.test.ts --no-color` 8 文件 127/127。按分工只读现有 dist，3.2 待集成者补统一构建记录。排队撤销、同宿主切换项目与清除重载依靠定向回归，不冒充宿主覆盖。探索时后台等待第二次 settled 超时，未证明主动唤醒；本轮核实的是实际模型调用及显式取回。一次 absent 退出 1、一次 pinned 启动超时，分组复跑与最后整轮均未再现。
- 已执行 `npm run typecheck`、`openspec validate align-agent-runtime-settings --strict` 均通过。`node node_modules/vitest/vitest.mjs run --retry=0 test/align-agent-runtime-settings.test.ts test/role-config-ui.test.ts test/role-config-flows.test.ts test/model-resolver.test.ts test/compaction-settings.test.ts test/compaction-summary.test.ts test/agent-runner.test.ts test/orchestration-dispatch-integration.test.ts test/agent-manager.test.ts --no-color` 9 文件 255 通过，1 条 POSIX 限定测试在 Windows 跳过。未运行构建或全量测试。

## 收尾核查（2026-12-27）

运行时来源链见 `src/forge/pool/role-model-default.ts:6–12`；`README.md:25` 的跟随父模型说法与 :86 的项目/全局默认优先说明矛盾，尚未修订。交接中后台第二次 settled 未获证实，不影响已记录的显式结果查询；重跑 `node archive/2026-12-27-forge-review/align-agent-runtime-settings/runtime-rpc.mjs`。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- 3.1 的 RPC、TUI 见本文件第 27–30 行。README.md:25、86 现均为优先子代理默认、未设或 inherit 才随父会话；不据显式查询推断后台第二次 settled。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
