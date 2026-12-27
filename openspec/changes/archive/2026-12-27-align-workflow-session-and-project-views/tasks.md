## 1. 复现与基线

- [x] 1.1 确认文件身份与控制前置事实后，用 A/B 同名目标、空会话和多来源模板采集原版首屏、等待计数与解析次数，记录来源差异。
  - 前置核对 ledger.ts 的 goalFileId、版本摘要和 goal-dashboard.ts 的 goalViewStates。`VIEW_COUNT=10 node node_modules/vitest/vitest.mjs run test/workflow-session-views.test.ts --retry=0 --no-color` 原版 4/4 失败：统一入口 B 同名 Goal 和 C 空态均无行，确认停止仍 waiting=1，同版仅 Store 不见 External；10 文件含 2 模板，模拟模板列表，30 次文件解析、103ms、12 行。

## 2. 实现与针对性回归

- [x] 2.1 让五类按会话读取状态、按项目读取资料；验证 A 的 27/60 不进入 B 首页、控制、预算或 Widget，脱敏记录和仅文件资料可查。
  - 同名 A 挂载 27/60、B 独立 1/60，B 只含自己的轮次，空态无行；两者只在项目账本同现且无原会话标识与决定。测试 test/workflow-session-views.test.ts:29,88,105,134。
- [x] 2.2 拆分计划、执行、监督和真正的待办条件；对照草稿、暂停、耗尽、关闭待验、确认停止、待核实，核对列表、详情及组件。
  - test/workflow-session-views.test.ts:39,117：已确认停止 waiting=0；在途未核实为 1。草稿未授权、暂停、轮次耗尽、关闭待检查、失败及完成按列表、详情、Dashboard、Widget 对照。
- [x] 2.3 按内容与进度比较同版来源；验证外改、损坏、同名个人模板、仅账本与仅文件情况的详情、路径和缺项。
  - test/workflow-session-views.test.ts:45,88,134：同版 Store 与 External 分列、单改进度可见；仅文件 Goal、仅账本、双域同名 Twin、双域坏模板并存可读，详情有相对路径、未决及重绑项。
- [x] 2.4 复用每轮目录快照并支持筛选分段；用 500 份文件、100 份模板量取解析计数及响应，验证无逐模板全量重扫、末项焦点和返回。
  - `node node_modules/vitest/vitest.mjs run --retry=0 test/workflow-session-views.test.ts --no-color --reporter=verbose` 13/13；受信账本夹具 500 文件含 100 模板，500 次文件解码、2576ms、首帧 22 行。:167,183 模拟 TUI 末项、刷新插入保焦、窄屏返回及双端筛选分页。

### 二轮评审复测（补充 2.1–2.4）

- `node node_modules/vitest/vitest.mjs run --retry=0 test/workflow-session-views.test.ts -t 'D[1-6]' --no-color` 修前 13 例失败，修后 13 例通过，另 13 例不在筛选范围。六项均复现，以下行号对应该测试文件。
- D1 :200 缓存信任仍为真时，撤权后的迟到选择、定时刷新原各读取 3、5 次；修后均为 0，不发旧详情。D2 :215 实际从文件派生 Crew、Swarm、Dynamic 原均无行，修后各有一项待重绑，运行数 0，无派发控制。
- D3 :227 失败、seconds 预算耗尽、控制器失活原均算作运行，修后运行 0、等待 1；只读 progress，不调用 details，详情与 Widget 有诊断。
- D4 :245 Crew、Swarm 实际启动和 SQLite 预留后，正常镜像原误报差异；修后未决和验收进度均匹配，外改清空可识别。D5 :280 项目与个人模板缺程序、缺参数或摘要不符的 6 个合法 JSON 原均未报错，修后均不可用。
- D6 :292 16 项中选中 item-25，经操作菜单或项目页返回原跳回 item-10，修后均保焦。`node node_modules/vitest/vitest.mjs run --retry=0 test/workflow-session-views.test.ts -t 'decodes each' --reporter=verbose --no-color` 真实摘要夹具 500 文件含 100 模板，500 次解码、1726ms、首帧 22 行。
- 二轮 `npm run typecheck` 通过，Vitest 定向 16 文件 232/232，`node --test tests/project-workflow-files.test.mjs` 9/9，两驱动语法检查通过；不替代 3.1、3.2。

## 3. 真实链路与收尾

- [x] 3.1 在真实 Pi TUI 中英文常规与窄屏、标准 RPC 验证空态、同名会话、目录切换、权限失效和迟到刷新；核查浏览零模型请求、零写入、无跨会话操作。
  - 2026-12-27 联调：原仓库根 `pi-forge`，HEAD `68b8b05` 加工作区改动，`dist/index.js` SHA256 `f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d`，`dist/ui/workflow-status.js` `03e2a2a155b6ce922d8dcc97156beebfc9526d89b6db6986466168ae63915bdc`。默认宿主 1.12.0 被版本门拒绝，改用 `export PI_CMD="$(cygpath -w "$PWD/node_modules/.bin/pi.cmd")"` 固定 Pi/SDK 1.10.0。下方原两命令均退出 0；真实 Pi TUI 管道 TTY + xterm headless（非真实窗口或 PTY），中英文 80×24、48×24 五类空态，浏览 0 请求，仅退出后普通消息各 1 次。`archive/2026-12-27-forge-review/align-workflow-session-and-project-views/tui-entry-*.json` 已脱敏；RPC 五类空态、文件模板详情 4 帧，内容与 mtime 不变，模型和网络均 0。
  - `D=archive/2026-12-27-forge-review/align-workflow-session-and-project-views; node "$D/host-boundaries.mjs" views; node "$D/host-boundaries.mjs" derive` 各退出 0。RPC A 隔离账本预置挂载 27/60，B 实际起草同名独立 Goal，状态与常驻组件不混入 A，项目详情只读；new_session 空态后持久撤权，定时清屏、迟到选择无旧内容；同数据新宿主切子目录未读上级。三类文件派生均运行 0、等待 1、仅资料与返回。浏览前后项目文件内容、mtime、workflow 状态和版本一致；模型仅起草 2 次，外部网络 0。边界场景用 RPC，未做桌面窗口或 GUI。
  - 额外长列表 `PI_FORGE_SESSION_VIEWS=1 node tests/offline/tui-workflow-entry.mjs --scenario=en-long-list` 退出 1：48×24 末项 12 经刷新、预览、Esc 后仍为 `> Long List Record 12 · long-list-12 · pending`，驱动 :287–289 却等待首项 01，超时。需集成者按保焦规范校正驱动再验剩余返回链；真实 Dynamic 阻塞与镜像进度对照本轮未另验。3.2 构建与全量交集成者。
  - 联调返修：`PI_FORGE_SESSION_VIEWS=1 node tests/offline/tui-workflow-entry.mjs --scenario=en-long-list` 退出 0，48×24 先见首项，预览返回仍聚焦末项 12，完整返回链通过，种子请求 1、网络 0。新增证据同名目录 tui-entry-en-long-list.json。
- [x] 3.2 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。

- 3.1/3.2 尚未通过：并行阶段不写 dist、不跑全量、真实宿主由统一构建后执行。`npm run typecheck` 和 `openspec validate align-workflow-session-and-project-views --strict` 已通过；前置控制与文件身份等 10 文件 158 例定向通过。目录、会话与信任失效的迟到选择已在模拟宿主覆盖，真实 Pi 仍需补测同名、切换与撤权。
- 统一构建后：`node archive/2026-12-27-forge-review/align-workflow-session-and-project-views/session-rpc.mjs`；`PI_FORGE_SESSION_VIEWS=1 node tests/offline/tui-workflow-entry.mjs --scenario=zh-wide --scenario=zh-narrow --scenario=en-wide --scenario=en-narrow`。两驱动本轮只做 node --check，未冒充真实结果。

## 收尾核查（2026-12-27）

已核对 `archive/2026-12-27-forge-review/align-workflow-session-and-project-views/tui-entry-en-long-list.json:2802–3224`，末项 12 保焦且返回编辑器，早期要求首项可见的失败不代表当前产品故障。未另证同进程换 cwd、真实 Dynamic 阻塞与镜像进度组合；重跑 `node archive/2026-12-27-forge-review/align-workflow-session-and-project-views/host-boundaries.mjs views` 仅覆盖既有边界。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- 3.1 的会话与项目边界证据见本文件第 29–32 行。长列表保焦见同名证据目录 tui-entry-en-long-list.json:2802–3224；未单独验证同进程换 cwd、真实 Dynamic 阻塞与镜像进度组合。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
