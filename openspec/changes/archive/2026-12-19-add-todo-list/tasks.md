## 1. 用户批准后先做隔离探针

- [x] 1.1 确认用户已明确允许本 change 开工，记录仓库与未归档变化、Pi/Forge 版本和工具面基线；核对 `pi --help`、实际启动入口和沙箱路径，确认不会使用真实 `~/.pi`、现有会话、凭据或双安装源。
- [x] 1.2 按 design R1–R4 先读 Pi 1.10.0 示例（分支回放、`ui.custom`）、RPIV 2.11 的 `todo.ts`/reducer/envelope 与 2.16 的 replay、隔离测试和修复记录、capdiem 的串行与 UI 分流，再核对 OMP 有界预览、OpenCode 投影、Pi App/Paseo 消费规则。留痕逐项标明沿用的模式、舍弃的副作用、对应回归测试及固定版本，不把上游例子当实测。
- [x] 1.3 核对每个拟用源文件、测试或夹具的许可和上游链。默认独立编写并记录无复制；若改编 MIT 材料，验 `THIRD_PARTY_NOTICES`、完整许可、文件头、来源清单与包内随附；不复制 Paseo 代码或原始历史。来源不明、需新增依赖或无法满足分发要求即停。
- [x] 1.4 用临时 Pi 1.10.0 扩展与脚本 provider 探明主控 `session_start` 前后工具、命令归属和激活时点；交换同名扩展加载顺序，覆盖 reload、显式工具限制和禁用态，记录 `getAllTools/getCommands`、实际可调用者与冲突提示。不能安全注册则停下，不静默换名。
- [x] 1.5 用隔离宿主探明 `model-only` 与 `sequential` 共同生效：脚本 provider 可在顶层使用，另一个测试工具的 `ctx.tools` 不列出该工具、`ctx.executeTool` 无法调用它；比对顶层及嵌套事件、ID、快照和分支记录，无嵌套成功或第二套 custom 持久化。不能证明则停止。
- [x] 1.6 在同一模型轮安排两次串行调用、一次拒绝和取消，用脱敏事件序列对照 `execute`、`tool_execution_end`、`message_end`、`getBranch()`、`turn_end` 和实际 JSONL；核实后一次可见前一次、错误 `isError`、提交后刷新时点及恢复、切枝、压缩行为，不能证明时先修订方案。

- [x] 1.7 与 `add-agents-overview-frostpi` 同批时，先共同冻结原命令、工具、生命周期及未提交工作树，再并行开发独立模块；共享入口、README、`test/index.test.ts` 与 `surface.mjs` 由一人顺序合并。对 1.4 加测单独占工具、单独占命令、两者都占和来源未知；按来源核对 `get_commands` 的实际调用名（含 Pi 自动加的 `:1`/`:2` 后缀），不能只搜裸名或把宿主改名当成安全让位。证明冲突提示、原提供方仍可用、无 Forge 冒用或串读，不能安全做到则按 1.4 停止。

## 2. 三态、快照与兼容契约

- [x] 2.1 建立独立状态转换与参数校验，单测六动作、同名不同 ID、默认值、改名、优先级、进行时描述、重新打开、移除和清空不回收编号、只读不改变状态、不可变旧快照。
- [x] 2.2 加拒绝用例：未知键或动作、非法 ID 与枚举、无内容更新、空白/控制字符、200/201 码点、100/101 项、编号溢出、已有进行中、取消；逐例断言不消耗 ID、无部分写入，且后续合法调用仍成功。
- [x] 2.3 完成 v1 `details` 编解码和分支选择，注入分支读取器，fixture 覆盖祖先、兄弟、空快照、错误、非 Forge 同名、重复 ID、错误 nextId、损坏 v1、未知新版本及分支不可读；断言恢复、诊断和禁写策略符合 delta。
- [x] 2.4 按 design D1 的外部字段写独立黑盒兼容 fixture（手写预期，不依赖本机 asar、网络或生产解码器），对照 Pi 实时事件和历史结果映射的 ID、顺序、三态、activeForm、额外优先级、单项查询仍有全表及空表。错误、running、仅 `todowrite`、仅 `phases`、字符串或缺必要字段不能误判为 RPIV 映射。
- [x] 2.5 增加单向 `tasks → todos` 投影和独立 Pi App、Percho 字段夹具，逐次核对六动作结果、内容回退、三态、顺序、优先级及清空；只给 `todos`、篡改投影、同名外来结果、末次失败及非法整表输入均不能接管恢复。验证 Paseo 仍首选 RPIV，不改真实 action。
- [x] 2.6 把 R1 的真实故障写成独立回归：数组中夹截断字符串、非法可选字段、外来 `rpiv-todo-state`、模型漏 action 或 update 漏字段、`isError` 与非空 `details.error`；断言坏快照整张跳过、不把请求状态画成成功、启动/增量/失败无可误采的数组，父子交错不清前台或抢走 widget，恢复不崩溃。
- [x] 2.7 深冻结规范快照，以相同参数重复、换序生成已有视图和仅测试用的新视图，断言值稳定、无共享可变引用、无会话读写。分别在不接入、接入、消费者拒收时跑创建→冲突→完成→分叉→清空再建→切枝恢复；逐步对比工具注册与参数、成败、任务顺序和状态、ID/`nextId`、回放结果、历史写入次数及已有输出。测试视图不进产品，不为它增加字段、文件或桥。

## 3. 主控接入与工作流隔离

- [x] 3.1 按探针结论接入唯一 `todo`（`exposure: "model-only"`、`executionMode: "sequential"`）和 `promptGuidelines`，验证六动作文本、完整成功快照、失败无成功快照；检查主开关、宿主过滤、同名冲突、只注册一次和无模型自唤醒。保留原工具和消息入口。
- [x] 3.2 接入串行执行、分支恢复和代次失效，注入运行时、模式、取消及 UI 端口；模拟同轮交错、会话 A→B、reload、fork、tree、压缩和 shutdown，断言旧回调不能回写或重绘新会话，无 sidecar、重复 custom 记录或每轮全历史扫描。
- [x] 3.3 验证正常模式有未批准草稿仍能记录，Plan Mode 和损坏模式拒绝工具（含查询），未就绪、过期、受限 Worker、reader 和宿主排除均不扩权；比较调用前后 `plan_tick`、批准摘要、Goal 进展/轮次、唤醒、Crew 波次和 Swarm 依赖证据，只有既有计量生效，正反向进度互不改写。

## 4. 终端呈现与用户说明

- [x] 4.1 实现独立 `pi-forge-todos` 常驻区，渲染测试覆盖空、混合、全完成、重开、清空、中文窄屏、隐藏余量与进度排序；与 `agents`、`agent-top` 同时更新，断言解绑只清自己的键。
- [x] 4.2 接入只读 `/todos`，验证可查全表和空表、长列表翻阅、Esc 退出且不发模型请求；注入无 UI、RPC 有 UI、print、widget 或列表抛错，确认无等待、无损坏协议输出，工具可用且快照不变。
- [x] 4.3 增加 RPC 的纯文本 widget，注入 FrostPi 风格的按键收删和 Pi GUI 风格的数组接收端；断言仅 RPC 有 UI 时发送 `pi-forge-todos`、`aboveEditor` 和无 ANSI 的 `string[]`，核对完成数/总数、最多三项、隐藏数、进行中标记及撤下传 `undefined`；无应答、忽略或抛错均不阻塞，不向 print/json 发送控件。
- [x] 4.4 更新 README 的多步示例、六动作、冲突处理、分支与清空语义、敏感信息提醒、工作流边界和同名风险。逐行核对 D1 矩阵：每项兼容承诺标明消费版本或提交、匹配条件、回退方法，关联独立固定输入与手写预期的正常、清空、拒收测试。未知客户端只承诺普通结果和宿主支持的通用 widget，不保证专属卡片，无需另装示例或 RPIV。

## 5. GATE、留证与停止条件

- [x] 5.1 记录实际执行的 `npm run typecheck`、`npm test`、`npm run build`、`openspec validate add-todo-list --strict` 和 `openspec validate --all` 结果，按场景关联测试名和失败重跑证据；全绿仅是进入实链验证的最低门槛。先构建再跑依赖 dist 的测试；`npm test` 自带重试，另按 `docs/forge-integration-design.md` §20 跑主、forge-tools、workflows 三套 Vitest `--retry=0` 和 `node --test tests/*.test.mjs`，记录通过/跳过数。同批共用最终构建和实测结果；`test/index.test.ts`、`test/print-mode.test.ts` 按实际注册阶段执行所有相关 handler，核对 start/turn_end/shutdown 次数、取消切换不拆会话、Goal 与消息只计一次，不靠删断言放行。
- [x] 5.2 进入验证阶段再按工作区沙箱规范，以 `tests/offline/surface.mjs`、`hardened-env.mjs`、`network-guard.cjs` 为参照新增并运行 `node tests/offline/todo-rpc.mjs` 和配套脚本 provider（执行细则见 5.7）。用临时 HOME、Pi agent/session 目录、项目及候选构建，禁真实模型和外联；持久会话不得沿用 `--no-session`。跑新建→两项→冲突→完成→重开→清空、100 项边界和失败，捕获事件与 JSONL 对照第 2.4 项，并断言真实模型请求 0、usage token 0、外联尝试 0。
- [x] 5.3 用同一隔离宿主真实退出再恢复、分叉、回切、压缩和新会话，逐次比对 `list`、快照、下一编号与相邻分支；另跑内存会话、关闭开关、过滤和规划限制。将 1.5 嵌套拒绝探针作用于实际候选包，验证拒绝后顶层操作和重启恢复不丢进度，不以 mock 替代。
- [x] 5.4 参照仓库离线 TUI 驱动新增并运行 `node tests/offline/tui-todos.mjs`，用真实 Pi + headless 屏幕逐步断言常驻进度、仪表盘共存、只读查看、窄屏、全完成撤下及切枝恢复，保存脱敏输出或截图并核对命令前后 provider 调用数不增加。另须通过 5.9 真实窗口；核心 Pi 链失败即返工。
- [x] 5.5 分开核验 Paseo：依 README 与仓库约定由用户自测，不接生产 daemon；主代理仅在另获明确授权的隔离环境用 Computer Use 协助。选 **Pi** provider，记录客户端、daemon 和 Pi 版本、扩展实际来源；创建两项→单项进行中→冲突拒绝→完成→清空，非空及清空后分别断线重载，核对实时与持久叶 timeline、GUI 顺序/三态及失败不改表、清空不复现；仅普通工具卡不能算待办实显。不能无污染运行或未获用户回执记 D6，保留用户补跑步骤和待回执状态，禁止把契约测试报作 GUI 通过。
- [x] 5.6 用第 5.2–5.3 项真实 Pi RPC 录制检查 `extension_ui_request` 的 setWidget 发出、切枝重建、最终撤下及客户端不回复时仍正常结束；同时用第 2.5 项夹具解析实时结果和 JSONL，记录 100 项最长多字节快照投影前后字节数和完整性。若截断或串分支即返工。FrostPi、Pi GUI、Pi App 如有获准隔离环境再分别核对实际显示，否则标明仅验协议及补跑路径，不以宿主录制代替 GUI 实测。
- [x] 5.7 用第 5.2–5.3、5.6 的 RPC 驱动，按下表 B1–B4 中适用的工具和分支动作分独立夹具复验。用 Pi 1.10.0 `--mode rpc` 显式加载候选 `dist/index.js`，按 toolCallId 对齐事件和 JSONL 祖先链，等本轮 settled/提交可见，逐步验 `isError`、完整双投影、`nextId`、清除帧省略 `widgetLines` 而非 `[]`，单步超时或协议异常即失败。另测同轮两次 create（1、2）、第 101 项拒绝、清空后改旧 ID 失败和重启；`fork`/`switch_session` 跨文件与同文件切枝分开，后者用隔离测试扩展调用 `ctx.navigateTree`，核 `session_tree` 和 `get_entries` 的 leaf/parentId，`get_tree` 只读不算切枝。压缩须实见 `session_compact` 和保留祖先，不能以空操作代替。
- [x] 5.8 用真实候选复跑 1.7、3.3 与 4.2：同名/受限单列，正常场景不沿用 `surface.mjs` 的工具白名单；核主控只增 `todo`、Worker/reader 无此工具，Plan Mode 拒 `get/list` 但 `/todos` 不切模式，工作流同名项双向独立。分别跑 print、json 的脚本 `list` 和 `/todos` 及 RPC `/todos`，核工具文本/事件、无等待、无多余 stdout 或模型调用。联合跑 `node tests/offline/surface.mjs` 及总览 5.2、5.4–5.7 的共享回归；正常来源命令为原 12 减 `forge-pool` 加 `todos`，逐名恰一次；有待办时开关 `/agents` 不误清进度，切枝刷新不抢菜单。
- [x] 5.9 **必过：主代理用 Computer Use 实操真实 Windows Terminal + Pi 1.10.0 全屏 TUI**，逐行跑 B1–B4；脚本只做隔离启动、按输入供数及采证，不代替实际按键和读屏。不可用则阻塞，失败返工并重验，不以 headless、RPC、历史截图或 D6 代替。
  实测 2026-12-19：Windows Terminal（pid 22916，window 3020998，CUFIX-A2）+ Pi 1.10.0 全屏 TUI，隔离 HOME/会话/数据目录，offline-script provider 供数（游标逐腿核对，零真实请求）。B1+B2：`evidence/B1-B2-todo-core.json` PASS；B3：`evidence/B3-narrow-chinese.json` PASS（窄宽用字号缩放近似 60×24，A1 已含真 60×24 腿）；B4：`evidence/B4-branch-restore.json` PASS（/tree 不总结导航、旁枝/原枝编号隔离、/fork 空表、/resume、/reload、真实退出重启无重复、/new 从 1 起）。截图 `todo/screenshots/`（B3-*/B4-* 系列）。
- [x] 5.10 按 5.6 对具备授权隔离 profile、脚本 provider 与同一候选的客户端由主代理用 Computer Use 实操：B1→B2→重连→清空，分别对照 FrostPi 输入框旁、Pi GUI 展开 Dock 的进度/撤下和 Pi App 清单的标题、顺序、三态、优先级。记录版本、来源、实时与历史、隐藏/拒收时的普通 `list` 回退及截图；不要求纯历史回放 widget。未具备按客户端分别记 D6，不能用一端证明另一端。
  **D6（2026-12-19，整批记账，非连续闭环重复）**：本机无 FrostPi（frostime/pi-vscode-ui）与 Pi GUI/App 客户端安装——已查 `$APPDATA`/`$LOCALAPPDATA`/`C:\Program Files`/`(x86)` 均无 frost 相关条目；design.md D6 早已认定"未确认本机有可用、已授权的隔离 GUI，本阶段不安装"。原因：客户端未安装且未获用户授权安装。影响：三端实显（FrostPi 输入框旁 widget、Pi GUI Dock、Pi App 清单）未实测。已有覆盖：RPC 协议腿全绿（todo-rpc.mjs 5.2/5.6/5.7，`pi-forge-todos` setWidget/clear/撤下帧、按键收删与数组接收端注入测试）+ 原生 TUI B1–B4 全矩阵 PASS（evidence/*.json）。责任人：用户。补跑条件：用户授权安装/提供 FrostPi 或 Pi GUI 隔离 profile 后，按 5.6 录制驱动 + Computer Use 跑 B1→B2→重连→清空对照。时点：下一闭环或用户 GUI 环境就绪时。上一闭环核查：pi-forge 0.1.1 闭环无 GUI 缺口挂账（首次 GUI D6），不构成连续挂同账。
- [x] 5.11 按上述任务逐项勾选并附实测事实，核对 21 个 delta 场景有证据、故障与外部显示缺口已分开交代，检查变更范围并按总纲收纳一次性探针。D6 在本文件逐项记缺口、原因、影响、已有覆盖、责任人、补跑条件/步骤/时点和上一闭环核查；同一笔不可连挂，重复则停下协调。交付用户复核，真实安装、发布、归档及推送各等明确授权；不得以本地通过声称用户侧已闭环。
  实测 2026-12-19（GATE 终验，与 add-agents-overview-frostpi 同批同一构建 dist SHA-256 f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d）：`npm run typecheck` EXIT 0；`npm test` 2222 passed / 6 skipped / 0 failed；`node --test tests/*.test.mjs` 106 passed / 0 failed；`node tests/offline/todo-rpc.mjs` EXIT 0（print/json 双模式，providerTurns=2/模式，零真实请求）；`node tests/offline/tui-todos.mjs` EXIT 0（readOnlyChecks 空/全表/取消保 widget 全 true，真实 Pi 重启与切枝恢复）；`node tests/offline/surface.mjs` EXIT 0（命令=12：原 12 减 forge-pool 加 todos，逐名恰一次，blockedOutbound 0，tokens 0）；`openspec validate add-todo-list --strict` valid；`openspec validate --all` 7 passed / 0 failed。备注：裸 `--retry=0` 复跑 spawn-latency-bench 一项磁盘基准瞬时超阈（11.04ms vs 10ms），单独复跑 25/25 通过，判负载抖动非回归。实机矩阵见 5.9（B1–B4 全 PASS）；GUI 缺口见 5.10 D6。一次性探针收纳于 `archive/2026-12-19-agents-todo-1/shared/probes/`（含 provider-script-a2.json.bak-* 备份）；未安装、未发布、未 commit/push、未归档，待用户复核授权。

## 6. 第 5 节执行矩阵与留证

按 `hardened-env.mjs` 白名单为各场景隔离 HOME/USERPROFILE、APPDATA/LOCALAPPDATA、TEMP/TMP、四个 XDG、Pi agent/session、Forge 数据与项目；网络守卫只放行指定夹具 loopback，不带真实凭据、配置或历史。核实窗口、CLI、候选唯一来源及终端行列；仅输入测试标记，由本地 provider 返回约定的顶层 `todo` 调用，不把六动作当斜杠命令，不预写成功结果。分记脚本请求与零真实请求、零 usage token、零外联尝试；`/todos` 每次前后调用数和快照不变。

| 编号 | Computer Use 操作 | 必须观测 |
|---|---|---|
| B1 | 空表 `/todos` → 同名 create 两项 → update #1 为 high、进行中并设 activeForm → get #2、list → 尝试让 #2 同时进行 | ID 1/2、默认值、完整顺序及 0/2，冲突指出 #1，无假成功或面板变化；下一合法操作可用 |
| B2 | 完成 #1，再启动并完成 #2；查 `/todos`，重开 #1，delete #2、clear 两次、改旧 ID，再 create | 全完成撤下但全表可看；重开恢复，删除只影响目标，清空和失败均无残影，新 ID 3 |
| B3 | 另建长中文多页列表，进行中置于后部；常规→60×24→恢复，翻 `/todos` 至末页、Esc；有活动代理时交替看 `/agents` 仪表盘、切顶部统计栏、清待办 | 进度、进行中优先、最多三项与隐藏数正确，全文 ID/标题/状态/优先级可查；无溢出，输入和仪表盘仍更新，清除仅 `pi-forge-todos`，不误清 `agents`/`agent-top` |
| B4 | 新持久会话分两轮建 A、B，`/tree` 选 A 后的助手节点（不总结）→ clear → 建 C → 回原叶；另用 `/fork` 从 B 请求前分叉，`/resume` 回原会话，`/reload`、真实退出重启恢复，再 `/new` | A 点仅 #1、下一号 2，旁枝 C 为 #2；原枝 A+B、下一号 3，分叉不串表，重载/重启无重复，新会话空且从 1 起。各步先看常驻区与 `/todos` 再用脚本 list 核实，分清文件和叶节点 |

同批留 `archive/<日期>-agents-todo-<批次>/todo/{screenshots,evidence}/`，共用 `shared/` 构建与回归记录。逐行关联场景、HEAD/工作树、Pi/SDK 与 dist 哈希清单、操作/命令、预期/实测、退出码、前后截图、匿名会话/叶/调用标识、事件和 JSONL 摘要、计数及失败复验。仅存脱敏片段，不归档原始会话、私有路径或凭据；复核本批进程/端口、临时目录及凭据残留为零。
