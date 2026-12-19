## Context

基线为 Pi 1.10.0 与当前工作树（包括 2026-12-19 归档的双向消息、角色配置两项），不是旧提交、发布包或预览 ZIP。`archive/2026-12-19-agents-overview-frostpi/overview-frostpi.{html,png}` 是用户认可的交互方向，不是实测截图；示意中的数字、配色、按钮宽度和排列不是产品常量。

`src/commands/agents.ts` 注册复数管理命令，给 `src/output-handler.ts` 的 `showAgentsMenu` 传入 manager、scheduler、活动、设置、消息和统计栏刷新回调。现状是一个扁平 `select("Agents", ...)`，打开即重载角色，按有无记录隐藏若干项，旧标签还把 queued 合入 running；普通项递归重开，dashboard 和 create 例外。工作流与 `/forge status` 在 `src/extension-main.ts` 另有接线，不在现有菜单依赖中。`src/commands/agent.ts` 是独立的单数发现、预览及派发入口。

## Goals / Non-Goals

- **目标**：统一首屏的内容与选中动作，而非像素或键位。把快照读取、纯文本投影、导航和现有叶子页面分开；让一次查看的成本有上限、每个返回点有唯一负责方。
- **非目标**：不移植仪表盘或角色编辑器到 Webview，不另做配置中心、常驻总览、RPC 私有协议或状态数据库。不调整工作流控制、消息授权、角色存储和模型能力规则，不扩展 `todo`，不引入依赖。生成蓝图等已有显式操作仍保留原语义，禁止总览自动触发；验证不接真实模型、不安装、不写真实 `~/.pi`。

## Decisions

### D1. 两端只交换同一份标准选择

| 依据 | 输入和呈现 | 设计结果 |
| --- | --- | --- |
| Pi 1.10.0 `dist/core/extensions/types.d.ts`、`dist/modes/interactive/{interactive-mode,components/extension-selector}.js` | `ctx.mode` 区分 `tui/rpc/json/print`，交互选择用键盘上下、Enter、Esc；宿主自己加焦点样式。 | 只提交纯文本；不禁用宿主自身高亮，也不在标签里编码颜色或键位。 |
| 同版 `dist/modes/rpc/rpc-mode.js` 的 `createExtensionUIContext` | `select` 等待按 id 回复；`custom()` 是存在但直接返回 `undefined` 的桩；`setWidget` 只转发 `string[]` 或清除用的 `undefined`，忽略组件工厂。 | 不能用 `typeof custom` 或 `hasUI` 猜支持，也不靠 RPC 线上没有 custom 帧证明没调用；用假 UI 另行断言。 |
| [FrostPi · PiRpcConnection.ts:110](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/packages/pi-rpc/src/PiRpcConnection.ts#L110) 和 [ExtensionUiCoordinator.ts:42–75](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src/core/extension-ui/ExtensionUiCoordinator.ts#L42-L75) | `frostime/pi-vscode-ui` 固定提交 `21f8fb1d53912c54818c66a0311b0e3d5066831a` 用 `--mode rpc`，接收 select/confirm/input/editor、通知及按 key 收删的文本 widget，清理标题文本，options 透传。 | 不要求 GUI 支持 custom，不向客户端发送自定义对象、HTML、Markdown 布局或 ANSI。 |
| 同提交 [ExtensionUiRequestCard.svelte:18–60](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src/ui/features/extension-ui/ExtensionUiRequestCard.svelte#L18-L60)、[ExtensionUiPrompt.svelte](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src/ui/features/extension-ui/ExtensionUiPrompt.svelte) | 以选项原字符串为 Svelte key 和按钮文本，点击返回 `value: option`；关闭发 `cancelled: true`。select 没有 TUI 式上下/Enter 导航（输入框另有 Enter）；标题 pre-wrap，默认约 3.5 个视觉行，溢出可展开。 | 选项必须唯一。按鼠标点选设计，不能要求垂直等宽按钮或强制特定键位。三行限制是含标题的逻辑行数，窄卡片仍可能折行。以上是源码核对，不是 GUI 运行证据。 |

调用契约为 `ctx.ui.select(title, options)` 两个参数。每次进入或返回首屏仅发一次；RPC JSON 除 Pi 信封 `type: extension_ui_request`、`id`、`method: select` 外，业务字段恰为 `title: string` 和 `options: string[]`。由 Pi 处理同 id 的 `extension_ui_response`，逐字取 `value` 或处理 `cancelled: true`。不额外发欢迎通知、说明弹窗、widget 或后台刷新请求；已存在的无关状态流分开记录。拒绝双宿主两套菜单和 `custom` 试开后回退：前者易分叉，后者在 RPC 可能无声结束。

示意（数据仅为夹具；实际按 D2 计算）：

```text
Pi Forge · pi-forge
子代理 运行2 排队1 | 工作流 执行1 待审1
定时任务 启用2 | 健康检查 注意1
```

保持相同的紧凑模板与六个短标签，不把演示图长说明塞回按钮。可选项目名只取已知 cwd 的 basename，去除换行、控制符和方向干扰字符，不传完整路径；过长先按显示宽度缩短或省略项目名，再缩短连接词。默认以 60 列减宿主边距留量，超大数可显示明确下限如 `999+`，不得截断成另一精确数字。未知直接用「未知/不可用」。比 60 列更窄允许宿主自然折行，保留四项与唯一标签，不查询 GUI 窗宽或靠补空格对齐。仅总览受三行限制，不裁切原角色预览或工作流详情。

### D2. 在现有依赖上增加只读快照，不运行检查

`extension-main.ts` 通过 `registerAgentsCommand` → `AgentsMenuDeps` 注入小型读取接口和显式详情回调，不把整个运行时、可写 ledger 或命令解析器交给菜单。进入总览时核对 `ctx.sessionManager.getSessionId()` 与 `runtime.status()` 的 session、epoch、ready 及适用的 run/控制代次；只读匹配的当前对象，分项容错。切换会话、重载或等待期间失效则舍弃旧结果和选择，不把旧数据用到新会话。未就绪不妨碍显示菜单，叶子操作仍受原权限保护。每次重显更新一次，无轮询、跨会话缓存或持久化。

| 摘要 | 现状与选定口径 | 不能据此推断的情况 |
| --- | --- | --- |
| 子代理 | `src/agent-manager.ts` 的 `listAgents()` 返回内存记录副本数组。每次取一次，按 `status === running`、`queued` 分列，同一份记录供健康计算与 workflow 关联。 | 不把 completed、steered、stopped 等当运行；等待容量或仍标 queued 的启动准备不冒充运行。manager 不可读不是空数组。 |
| 工作流 | `src/forge/workflows/index.ts` 的 `snapshot(sid)` 来源为 `src/forge/ledger.ts` 的 `workflowSnapshot(runId,generation,sid)`。按当前 `(session, object)` 去重；以 `plan-file.ts` 的 `parsePlan` 判别未停止且仍为 `draft` 的待审计划（是待审批草稿数，不是正在弹出的审批框数）。执行数按有实际运行任务的对象计，不按席位、授权或 Goal 数计，详见下文。 | 不把 `approved`、`executionAuthorization`、`goal.activeSince`、`swarm.state=active`、仅排队或预留单独当作正在执行。没有可核实运行信号时不猜；异常不可读不得被 `snapshot` 的错会话空数组掩盖。 |
| 定时任务 | `settingsGetters.isSchedulingEnabled()` 明确关闭时显示关闭；启用后核对 `src/schedule.ts` 的 `scheduler.isActive()`、当前绑定和内存 `list()`，只数 `enabled === true` 的作业，不用总数。 | 未激活时 `list()` 也会返回 `[]`。`src/schedule-store.ts` 的 `load()` 捕获损坏或读取失败后清空 jobs；不能仅据空缓存显示 0。沿既有加载过程保留只读的加载结果并经 scheduler 暴露；成功载入的空集合才可报 0。未建立来源、加载失败、非法 enabled 或启动未完成显示未知，不重新开文件、创建 store 或启动计时器。 |
| 健康检查 | `src/health-report.ts` 没有现成告警总数。明确采用三个可复核的**类别**，每类至多 1 项：本会话存在 `status === error` 的代理；配置启用调度但 scheduler 未激活；`src/agent-runner.ts` 的 `globalCircuitBreaker.getState().state` 为 `open/half-open`（进程共享信号）。在诊断子页解释类别和作用域，完整报告仍由 `showHealth` 展示。 | 不数 recentErrors 截断条数，不把“注意 0”称为系统全部健康；缺任一必要判据显示未知，不触发 breaker 尝试、桌面检查、swarm 指标采集、完整健康报告或 Forge 状态采集。 |

**工作流读取边界。** 已有 `snapshot` 会整批取 state 再解析，`buildForgeStatus` 还读 attempts、receipts、wakes、desktop 并吞掉部分错误。二者都不能直接用作无界首屏读取。沿现有 ledger 的 `controller` 围栏与 run/session 查询增加只读限量路径（不改表、不另开库）：建议最多 64 个对象、合计 256 KiB 原始状态，先限行取长度或等价有界查询，超预算即未知，不在 JS 全量解析后再截断；同一读取快照核实范围与大小，损坏、忙、代次不符不重试、不返回部分计数。具体上限在探针后记录并覆盖临界值。详情只在选择后复用现有读取与渲染，不引入另一套工作流存储。

`src/forge/reconcile.ts` 在 `manager.spawn` 返回后就可能写 `task.state` 和最新 attempt 的 `status` 为 `running`，而代理仍在等容量。用 `state.swarm.tasks` 的当前 attempt `callId` 关联当前 manager 中同 id 的实际 `running` 记录；一对象多任务只计一次，暂停派发但仍有可证实的在途任务仍计，已结束、仅审批、独立监督或已报告不计。当前执行证据冲突、归属或停工不明、记录缺失时受影响计数标未知，不能凭未发现断言已停。工作流子页注明执行数统计在途任务对象、待审数统计草稿；独立 Goal、Solo 计划等仍在对应状态页显示。拒绝用全局 ledger 数量、文件扫描、`goalDecision`、调度 tick、聊天历史或授权摘要推算运行。

### D3. 稳定路由和子页边界

沿用 `AgentsMenuEntry` 的 id/回调思想，将原十个叶子分组。首屏固定下列顺序与标签；说明和开关状态放子页。每次构造本次显示的 `label → actionId → handler` 映射；渲染前校验非空、唯一，动态对象行用稳定目标键绑定并加可见区分符，不能靠 `includes`、截断前缀、数组旧下标或解析描述选对象。只消费当前未结束请求一次；未知值或碰撞不执行并安全退出该层。执行目标操作前重验身份、状态和权限。模板和原有角色选择继续用各自目标解析，不改底层协议。

| id / 标签 | 复用路径与 TUI 行为 | RPC 边界 |
| --- | --- | --- |
| `runs` 运行管理 | `running` → `showRunningAgents`，`dashboard` → `launchAgentDashboard`/`showAgentDashboard`，`tree` → 现有文本、Mermaid、JSON 选择与 editor。保留对话/进度、权限、蜂群、`messaging.legacySteer` 回执和 `manager.abort`。 | `agent-list-views.ts` 已用 select，保留列表和树。`agent-viewer.ts`、`agent-detail.ts` 的权限页与 `agent-dashboard.ts` 用 custom；在调用前提示完整对话/仪表盘及相应控制需原生 TUI，返回列表或运行管理。保留列表上的进度和状态；空会话明确无记录。不要让点选对话变成无提示的列表重开，不做第二套干预或终止逻辑。 |
| `roles` 角色与模板 | `types` → `showAllAgentsList` → `runRolePool`；`create` → `showCreateWizard`，手动走 `runNewRoleFlow`、显式生成走原蓝图；`templates` → `showTemplatesMenu`。把 `showAgentsMenu` 顶部无条件 `reloadRoleRegistry` 移出总览，只在进入需刷新角色的路径按原信任环境处理，保留失败提示。空池仍可进。 | `role-pool.ts` 的 `showRolePoolComponent` 已在 custom 返回 undefined 后提供标准 select；RPC 直接走该分支。`role-config-ui.ts` 的选择、输入、editor 和模板继续可用。多选与预览按下述限制处理。 |
| `workflows` 工作流 | 分列 Plan、Crew、Goal、Swarm，选择当前对象或看空态与原命令用法；复用 `workflows.snapshot/getState`、`commands.ts` 的 `renderWorkflowPanel` 与 `goal-dashboard.ts` 的 `renderGoalDashboard`，按计划存在、mode、goal 归类，可在多个视图查看同一对象。 | 标准 select + notify/editor 展示与 `/plan show <object>`、`/crew show <object>`、`/goal dashboard`、`/swarm show <object>` 同源的实际状态；给出可直接使用的原命令入口和参数说明，空态仍有入口。复用只读分支，不把斜杠字符串注入 prompt；变更仍交原命令，保留全部子命令、工具、确认与控制。 |
| `settings` 设置与定时任务 | `settings` → `showSettings`、`settings-schema.ts` 的协作、并发、轮次、界面、调度等；`schedules` → `showSchedulesMenu`。 | 标准 select/input/editor/confirm；调度关闭或尚未激活时指向设置并说明生效条件，不自动开启或取消作业。 |
| `diagnostics` 健康检查与诊断 | `health` → `health-view.ts` 的 `showHealth`；增加显式 Forge 状态，复用 `extension-main.ts` 的 `buildForgeStatus` 只读分支。 | 标准 editor/notify；只读，不触发 `/forge recovery`。详情错误可见并可返回，不把失败转换为空结果。 |
| `top-widget` 顶部统计栏 | 显示实际开关状态，明确选择切换后复用 `isShowAgentTopWidget`、`setShowAgentTopWidget`、`onAgentTopWidgetToggle` 和 `notifyApplied` 的保存反馈。 | `agent-top-widget.ts` 用工厂注册 `agent-top`，Pi RPC 不转发工厂。明确说明开关作用于原生 TUI，用户仍可切换设置，不称 GUI 已呈现；取消不写，无新 widget。 |

**角色兼容只改呈现边界。** `role-multiselect.ts`、`role-preview.ts` 的既有最简回退仅在 custom 不存在时触发；`role-config-ui.ts` 的 `showTextPreview` 也可能无声返回。RPC 不能靠抹掉全局 `custom` 激活简化版保存按钮：长标题可能折叠，且不能丢失预览内容、差异、二次确认和绑定校验。保留既有标准表单、角色选择和 TUI 全量组件；RPC 在仅能依赖自定义多选、完整预览、冲突差异或相关提交的步骤之前明确提示需原生 TUI（包含 `/agents` 路径），返回原编辑层并保留草稿，无提交、删除、重置或替代确认；不承诺草稿跨宿主迁移。进入受限编辑时预告限制，避免填写到最后才发现。若标准方法缺失或抛错，不以成功或确认处理。

**导航所有权。** 总览选择分类，分类取消/返回 → 刷新总览，总览取消 → 结束；普通叶子取消 → 所属分类，角色池内部和脏草稿继续走原返回规则。一个导航循环串行 await 普通叶子，禁止每层递归重开总览。TUI dashboard 的回调会先关闭组件再重开，`agent-dashboard.ts` 有异步回调不被外层 await；保留其接管模式，进入后外层不抢开 select，最终退出可回命令行再用 `/agents`。create 保留原向导接管、取消和退出语义；RPC 提示未接管时必须回到可选菜单。无 UI、print/json 或缺 select 则不进入等待，有反馈通道再说明。不能依靠自定义组件探测或假设客户端不回复标准请求也可自动继续。

### D4. 删除一个注册点，不删角色池

去除 `src/forge/pool/index.ts` 的 `registerPool` 与 `src/extension-main.ts` 的 import/调用；若入口文件不再有用途，删除该薄包装，保留 `src/forge/pool/` 的所有实际逻辑和 `src/ui/role-config-ui.ts` 的 `runRolePool`。不保留 alias、隐藏 handler 或未知命令拦截器。归档后的 `pi-execution` 仅「Worker Pool 与执行边界」正文与两个场景有双入口表述，delta 整块替换，保留 OpenSpec 严格校验所需的原场景名「两入口操作相同角色」，这里的两入口改指 TUI 与 RPC 两个宿主使用同一个 `/agents`，另用「唯一角色池管理命令」明确旧命令不可用。其他角色、消息和 `/agent` 需求不变。`forge-workflows` 无行为修改。

本基线启用 Forge 时，按候选扩展来源计算 `get_commands`，删前 12，删后恰为 `agent`、`agents`、`agents templates`、`hooks`、`forge`、`forge-desktop`、`swarm-accept`、`plan`、`crew`、`goal`、`swarm` 11 条，各一次；带空格的注册名算一条，内置、Skill、模板及其他插件不计。`forge-desktop` 是 `registerCommand.call`，不能靠简单源码匹配计数。以注册表、RPC 及 TUI 补全缺席证明旧命令不可达；Pi 对未注册斜杠文本可能按普通 prompt 处理，不发送这个负例给真实模型、不宣称宿主一定报 unknown command。

### D5. 与待办 change 独立

已核对 `add-todo-list` 的 proposal、design、tasks 及 `specs/todo-list/spec.md`：计划新增 `todo` 工具、`/todos` 和 `pi-forge-todos` 控件，不改 `/agents`，没有运行时依赖或 delta 覆盖。本 change 不等它实施，不注册这些名称、不读取待办、不清除其他 widget。可能同时触及 `src/extension-main.ts` 的命令接线/会话上下文、README、`test/index.test.ts` 等入口测试和 `tests/offline/` 的 RPC/命令清单（待办以 `surface.mjs` 为参考）。合并时逐项保留独立改动；若届时 `/todos` 已落地，另证完整集合相对该基线仅少 `forge-pool`，待办增量单列，不为凑 11 删除其他命令。本次四件套不更改待办目录。

### D6. 验证证据与缺口

1. 先在隔离环境记录当前 Pi 版本、原命令清单、RPC custom 桩和 TUI 返回路径。单测用同一状态喂 TUI/RPC 假 UI，记录参数、响应分发、快照调用上限与禁止调用；覆盖 custom 存在但返回空、缺失、抛错、永不完成的哨兵，证明未进入不支持路径。源码和单测不能代替宿主执行。
2. 用候选构建、隔离 HOME/agent/session/项目/Forge 数据目录、脚本 provider 和网络守卫，运行真实 Pi 1.10.0 `--mode rpc`。录制按 id 配对的原始选择与取消、叶子回退和命令结束，核对每次首屏只一个 select、纯文本及选项原值；另跑真实 Pi 离线 TUI 键盘驱动、原工作流与消息回归。按阶段区分总览 0 provider 调用与离线夹具自身的脚本流量，真实推理、真实 token、外联尝试均为 0。
3. **实机必过**：主代理用 Computer Use 在真实 Windows Terminal + Pi 1.10.0 全屏 TUI 按 tasks A1–A5 验收最终候选。离线键盘驱动使用模拟终端，不能证明窗口焦点、实际折行与输入恢复；实机缺失或失败阻塞交接。
4. **D6 条件项：FrostPi 真实 GUI**。目前未确认本机有可用、已授权的隔离 GUI，本阶段不安装；仅有固定提交源码和示意图，实施后可补上 Pi RPC 协议录制、假客户端往返与原生 TUI 证据。这些不能证明实际按钮布局、鼠标事件、标题折行、返回焦点和取消可用。取得用户授权的独立 FrostPi 环境后，记录客户端版本、Pi 版本和候选构建，在空/有数据会话及宽/窄面板打开 `/agents`，逐个点击六项，走角色池、树、工作流、设置、诊断、统计栏限制和 custom 提示，返回、Cancel、重开；对照请求 id/值、无误写与零推理，留脱敏截图及日志。未实测只报协议通过、GUI 未验；交接注明负责人和补跑条件，查前一闭环，禁止连续两次挂同一笔账。协议、原生 TUI 或标准路径失败必须返工，不能转记 GUI D6。

## Risks / Trade-offs

- 客户端升级或窄卡片导致换行 → 固定源码版本与短标签，合同约束载荷，不承诺像素；实际显示由 D6 回补。
- 旧菜单测试依赖索引、英文标题或无条件回复 `Back` → 按当次标题与选项识别步骤、为每次响应设置超时；未识别步骤立即失败，保留叶子原断言。
- 存储吞错、错会话或大对象使统计失真 → 显式可读性、有界查询、按项未知；不得在首屏补做完整诊断。健康类别是摘要口径，不是已有全局结论。
- 注册表变化影响用户习惯 → 在现行文档给出迁移路径，保留历史包实测数字、迁移哈希、旧 archive 原文，不把旧包描述改成候选行为。

## Migration Plan

仅改候选扩展导航、只读接线、文档与验证资产，无数据迁移。先探针并固定回归，再改入口、验证清单和跨宿主路径。若候选不通过，撤回本次菜单及注册接线和对应夹具即可，不回滚用户角色、会话、账本、其他 change 或既有未提交工作。不执行发布、安装、提交、推送或 OpenSpec 归档。
