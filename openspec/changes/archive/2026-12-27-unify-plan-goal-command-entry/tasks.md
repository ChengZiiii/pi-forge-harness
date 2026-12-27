## 1. 复现与基线

- [x] 1.1 确认共享状态页后对照真实宿主注册、已有动作与别名、缺参和裸命令，保存兼容矩阵及原有规划确认行为。
  - `node node_modules/vitest/vitest.mjs run --retry=0 test/unify-plan-goal-entry.test.ts --no-color` 修前 3 通过、4 失败。真实 Pi SDK loadExtensionFromFactory 注册，隔离账本与模拟 UI；文件内 legacy 矩阵逐项验证 23/13 个旧动作，new 两次确认、一次问 ID、取消后 normal，裸命令均未打开共享页（两次入口仅分类调用 1 次），两者均无补全。未运行 Pi CLI。

## 2. 实现与针对性回归

- [x] 2.1 接通裸命令与分类，统一五行双语标签和引导；对照空态、有数据、返回及 /plan entry 和 /goal dashboard 旧输出。
  - `test/unify-plan-goal-entry.test.ts:44、71、112` 验证共享页两入口空态和写入后选项一致、返回释放、无 UI 指引及旧诊断；`test/agents-overview-menu.test.ts:239` 五行依次调用共享回调。
- [x] 2.2 实现精确旧动作优先、直接需求及 draft 消歧；用表驱动测试覆盖旧别名、/plan new、/goal new、多行、缺参和破损结构，核对调用次数。
  - 同文件 :12、44、61、84：旧动作及破损参数提交 0 次；两种 new 语义分离，draft 与多行原文逐次精确比对。
- [x] 2.3 接入按次起草并保留权限与模型选择；验证草稿无模式、批准、派工或续跑副作用，取消、切会话及禁用工具不影响下一条消息。
  - 同文件 :112、165：模拟轮次调用实际写工具、隔离账本各新增 1 对象，拒绝同名覆盖；normal、无授权、尝试 0、续跑 stop、可投递队列 0。Goal 总队列也展示被阻塞草稿（index.ts:300–324）。缺轮数写入失败；只读、禁用、取消、切会话未恢复工具或污染普通图文事件。
- [x] 2.4 参数补全与双语帮助对齐实际路由；确认选择和撤销只改输入，手输与补全提交的行为一致。
  - 同文件 :84：Pi CombinedAutocompleteProvider 实际替换前缀保留后文、第二行与原缓冲；丢弃修改及选择均 0 次提交，手输与候选提交正文相同。11/11 通过；终端按键另验。

## 3. 真实链路与收尾

- [x] 3.1 真实 Pi TUI 测试五类首次进入、窄屏、补全及多行提交，标准 RPC 直输与无 UI 诊断；核查原三类面板和设置无回退、后续普通图文未被截获。
  - 2026-12-27 新 Goal 仪表板构建（dist commands.js SHA256 前缀 `585d76ece5edb4ba`）：`export PI_CMD="$(cygpath -w "$PWD/node_modules/.bin/pi.cmd")"; D=archive/2026-12-27-forge-review; node "$D/unify-plan-goal-command-entry/host-print.mjs"; node "$D/host-round10/check.mjs"` 均退出 0。前者本地 SDK CLI 19 项 print、14 项 RPC 通知（`host-round10/matrix.txt:1–87`）；后者 pi.cmd + SDK 1.10.0，19 空态、10 有数据，stdout 空，裸 Plan 精确指引，裸 Goal 空态或完整 96 项 dashboard 加精确指引（有数据 92472 字节），RPC 两面板各 96 行与两项导航、8 条通知匹配 print，JSON 仅 session，网络与模型均 0（`host-round10/current.txt:1–74`）。`node "$D/host-print-check/long.mjs"` 退出 1（`host-round10/long.txt:13–25`）因旧夹具只认指引；新探针保留旧证据并严格断言新增内容。仅计无 UI 与协议腿。
  - 2026-12-27 共享 dist 复测（取代下方旧 print 失败结论）：`export PI_CMD="$(cygpath -w "$PWD/node_modules/.bin/pi.cmd")"; D=archive/2026-12-27-forge-review; node "$D/unify-plan-goal-command-entry/host-print.mjs"; node "$D/host-print-check/long.mjs"` 各退出 0。`commands.js` / `entry-actions.js` SHA256 前缀 `7e3e7d552f99979c` / `630b8e746e73cc0d`。原驱动直接走本地 SDK CLI，19 项 print、14 项 RPC 通知通过（`host-print-check/matrix.txt:1–82`）。指定 pi.cmd 再测 19 空态 + 10 有数据会话命令，stdout 空，stderr 裸入口准确引导；96 项 Plan / Goal 逐项核对，列表分别 72770 / 92447 字节（trim 后），RPC 两裸入口各 96 对象 + 项目、关闭，8 条通知与 print 一致，Dynamic 无根返回 []，JSON 仅 session，网络及模型均 0，V8 确认 SDK 1.10.0（`host-print-check/full.txt:1–73`）。首次夹具未使用 runIdFor 导致读空，改为宿主同一标识并释放夹具控制后通过；本项仅覆盖无 UI 和协议对照，TUI 与图文按各自证据核验。
  - 2026-12-27 原仓库根 `pi-forge`，HEAD `68b8b05` 加工作区改动，`dist/index.js` SHA256 `f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d`，`dist/forge/workflows/commands.js` `93c1c46172ffe2318cf9ddd390152405ef6c64605490ce74b5d41678054d815f`。默认 Pi 1.12.0 不符合驱动版本门；`export PI_CMD="$(cygpath -w "$PWD/node_modules/.bin/pi.cmd")"` 固定 Pi/SDK 1.10.0。下方 TUI 六场景退出 0（真实 Pi 管道 TTY + xterm headless，非真实窗口或 PTY），中英文 80/48×24、五类空态、Esc/Tab 与多行原文、普通消息均通过。`archive/2026-12-27-forge-review/unify-plan-goal-command-entry/tui-entry-*.json` 已脱敏；`entry-rpc.mjs` 与 `--without-agent` 各脚本 8 次、写 2 草稿、确认 0、网络 0。
  - `D=archive/2026-12-27-forge-review/align-workflow-session-and-project-views; node "$D/host-boundaries.mjs" disabled; node "$D/host-boundaries.mjs" entry` 各退出 0：禁用双写工具未恢复，取消、已绑定 demo 提示退出，真实 Pi 两次 503 自动重试仍拒绝同名覆盖，独立图文含原 PNG，切会话后普通消息正常，三项工作流设置各切换再恢复。隔离脚本成功响应分别 1、6 次，外网 0。
  - 未通过：`node archive/2026-12-27-forge-review/unify-plan-goal-command-entry/host-print.mjs` 退出 1。真实 Pi --print 下 /plan、/goal、/plan entry、/plan list、/goal list、/goal dashboard 各退出 0 但 stdout/stderr 全空，模型与网络均 0。src/forge/workflows/entry-actions.ts:101、commands.ts:573–577 用 notify，而宿主 core/extensions/runner.js:137 无 UI 为 no-op。需用可见非交互输出且不污染 JSON/RPC，构建后复跑；3.2 统一构建和全量留集成者。
  - 联调返修：修复 print 下 notify 无输出。`node node_modules/typescript/bin/tsc --outDir <独立临时产物> --declaration false`，内存运行原 host-print.mjs（只改定位到本次临时编译入口及驱动依赖的路径），真实 Pi 1.10.0 六条命令均 status=0、ok=true、stderr 有诊断、stdout 空、network=model=0。产物已清理，未动共享 dist。三文件定向无重试 51/51，类型检查通过；待统一构建后原命令核对。
- [x] 3.2 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。
  - 联调 Goal：`node --test --test-concurrency=1 tests/goal-dashboard.test.mjs` 修前 3/4（裸命令仅指引），无 UI 时复用同会话 dashboard 并保留指引后 4/4，未改测试。`node node_modules/vitest/vitest.mjs run test/unify-plan-goal-entry.test.ts --retry=0 --no-color` 19/19；`node --test tests/*.test.mjs` 首次隔离 TEMP 在仓库内触发 trusted-resolve.ts:98、117 排除项目内假驱动（116/138），改用系统临时目录下独立空 TEMP 后 138/138，不改信任规则。`openspec validate unify-plan-goal-command-entry --strict` valid。证据 archive/2026-12-27-forge-review/integration-goal/。
  - `node node_modules/typescript/bin/tsc --noEmit` 退出 0；`node archive/2026-12-27-forge-review/unify-plan-goal-command-entry/host-print.mjs --source` 退出 0，Pi 1.10.0 加载 src/index.ts，裸 /goal 空态与指引同显，JSON/RPC 检查通过，network=0 model=0。未替代统一构建产物验收。

- 2026-12-27 并行阶段：`npm run typecheck` 通过；`node node_modules/vitest/vitest.mjs run --retry=0 --maxWorkers=2 test/unify-plan-goal-entry.test.ts test/workflow-{entry-actions,entry-syntax,entry-turn,status,session-views}.test.ts test/agents-overview{,-menu}.test.ts test/{context-loading,permission-gate,role-config-ui,role-config-flows,dynamic-draft-feedback,dynamic-launch}.test.ts --no-color` 14 文件 216/216；`node --test tests/workflow-commands.test.mjs` 32/32；`openspec validate unify-plan-goal-command-entry --strict` valid。
- 未构建、未跑全量或 Pi CLI，等待统一构建。以下驱动仅 `node --check` 通过：`node archive/2026-12-27-forge-review/unify-plan-goal-command-entry/entry-rpc.mjs`；`PI_FORGE_PLAN_GOAL_ENTRY=1 node tests/offline/tui-workflow-entry.mjs --scenario=zh-wide --scenario=zh-narrow --scenario=en-wide --scenario=en-narrow --scenario=plan-draft --scenario=goal-draft`。联调另补真实无 UI、图文、禁用工具、会话切换和设置；脚本不能证明模型自主选择。

### 二轮复核（保留首轮记录）

- `node node_modules/vitest/vitest.mjs run --retry=0 test/unify-plan-goal-entry.test.ts -t 'D[1-4]' --no-color`：修前 7 失败，修后 7 通过，另 11 跳过。四项均复现，无误报。SDK 注册、模拟事件及隔离账本，不等同 CLI 验收。
- 2.3 D1（测试 :202）：两个连续 error → agent_start 更换 signal 后仍拒绝派工，Plan 同名写入由实际覆盖变为拒绝；随后独立用户消息不继承限制。D2（:236）：移除 Agent 后两类均从 0 次提交变为 1 次，替换写工具来源仍拒绝。D3（:250）：确认 edit demo 后起草从 1 次提交变为 0，提示 /plan exit，模式和账本不变。
- 2.2 D4（:265）：直接与 draft 正文的首行缩进、换行、CRLF、末尾空格一致，带空白旧动作和破损结构仍不提交。
- 复跑首轮同命令：14 文件 223/223，旧命令 32/32，类型检查通过。3.1、3.2 保持未勾；统一构建后除原驱动外加跑 `node archive/2026-12-27-forge-review/unify-plan-goal-command-entry/entry-rpc.mjs --without-agent`（新增参数和前导空白，目前仅语法检查）。真实 Pi 自动重试、绑定已有计划冲突仍需集成者验证。

## 收尾核查（2026-12-27）

`node archive/2026-12-27-forge-review/unify-plan-goal-command-entry/host-print.mjs` 在共享 dist 上退出 1，六项 status=0 但 stdout/stderr 均空，network=model=0；旧 dist 不含 `src/forge/workflows/entry-actions.ts:15–18` 的修复。内存扩展同驱动查 /crew help、/swarm help、/dynamic、/dynamic help、/dynamic list，均空；其中帮助与 Dynamic 列表在源码 `commands.ts:558–569,1133–1139,1185` 仍走空 notify。不能用隔离编译通过替代共享产物复验。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- 3.1 汇总本文件第 20–23 行的分阶段 TUI、RPC、独立图文和设置证据。旧 long.mjs 只认指引，退出 1；host-round10/check.mjs 复核 96 项面板和指引，current.txt:74 网络及模型均 0，matrix.txt:1–87 补齐 print 与 RPC。未单验 /dynamic status 的 print 输出，也未把早期 TUI 算作新构建重跑。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
