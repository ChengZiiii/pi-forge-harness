## Context

2026-12-19 工作树：`feat/unify-forge-workflow-execution`，Pi 1.10.0，`pi-forge-harness` 0.2.1。`subagents.json` 是插件配置，不是 Pi 的 `settings.json`。`extension-main.ts` 启动时先按全局加载，绑定会话时按 `ctx.cwd` 和宿主信任重新加载。`/agents` 总览按基线只取本地只读摘要，不能靠重载设置更新文案。`desktop-use` 已规定 `computerUse` 是默认关闭的全局开关。

## Goals / Non-Goals

- 在全局/项目、TUI/RPC、编辑/确认/执行三个边界使用相同规则；用户可以核对“写了哪份配置”和“任务究竟用什么模型”。
- 不改宿主配置、项目授权、命令名与协议、角色文件格式、工作流语义或桌面授权；仅删除下述角色模板功能，不触碰 Pi 提示词模板、Skill、蓝图生成器或用户数据。不翻译用户和模型内容，不添加第三方 i18n 依赖。

## Decisions

### D1. 按作用域选择来源，迁移和保存分离

`src/settings.ts` 对 `join(getAgentDir(), "forgeharness.json")` 和 `join(ctx.cwd, ".pi", "forgeharness.json")` 分别决策；各自旧文件为同目录 `subagents.json`。不把合并后的运行时配置作为任一文件的原文。

| 当前作用域 | 加载 | 显式保存 |
| --- | --- | --- |
| 不可信、信任未知的项目 | 不访问新旧项目文件 | 不写、不改投全局；明确提示未持久化 |
| 规范文件存在 | 只取规范文件，不用旧值补缺 | 仅以规范文件为基底 |
| 仅全局旧文件 | 首次设置加载验证合法普通文件后按原字节发布新文件；失败且目标仍缺失时告警并只读旧值 | 从当前权威文件保留其余字段，只更新所选全局键 |
| 仅可信项目旧文件 | 读取时过滤，不自动复制 | 首次项目保存才生成过滤后的新文件 |
| 两者缺失 | 此作用域为空，不创建空文件 | 只创建本次编辑的目标 |
| 选中来源损坏或不可安全读取 | 告警，此作用域不贡献设置；不回退同域其它文件，不复制 | 拒绝覆盖或用新文件遮蔽坏旧文件，保留原字节；另一作用域独立 |

- 区分缺失、有效对象、损坏（非法 JSON、`null`、数组、标量）、读取失败。合法对象的单字段错误由 `sanitize` 忽略；旧文件符号链接不自动复制，可读且指向普通文件时只兼容读取；目录、设备等不得当普通文件读取。旧文件始终不写、不删、不改名。全局迁移只在设置加载阶段做，渲染、返回、取消总览不得触发文件写入。
- `saveSettings`、`saveGlobalSetting`、`saveAndEmitChanged` 共用安全 I/O：同目录唯一临时文件完整写入并关闭后发布，失败清理临时文件；已存在的有效规范文件用原子替换，首次发布用原子不覆盖操作（例如临时文件硬链接到目标后解除临时链接），不能用 `exists` 加可覆盖 `rename` 代替。目标竞争出现时迁移读赢家，保存拒绝旧基底或重读后重新合并；不支持安全发布则告警，不降级为截断写。绝不直接硬链接旧文件与新文件。这里保证单文件原子可见和首次创建不抢写，不承诺多进程事务。
- 可信项目加载和落盘前都去掉 `language`、`computerUse`、`debugCapturePaths.personal`，保留 `debugCapturePaths.project`。同域保留未编辑的文件专有字段（含 `subagentModel`、`dashboardKeybindings`、`footerStatus` 和兼容旧编排值），继续规范化弃用的会话限额别名。全局个人路径不因项目合并丢失。项目保存用会话目录及该目录当前信任，切换目录或失信后旧确认失效；不得以 `process.cwd()` 或默认全局代写。
- `ui/settings-menu.ts::notifyApplied` 目前未传 `ctx.cwd`，`saveAndEmitChanged` 从合并后的项目对象回写 `computerUse`。改为按本次编辑的稳定 id 分流，`language`、`computerUse` 各自单键全局保存，不触及项目文件；JOIN、顶部统计栏等项目操作不回写全局。`buildSettingsSnapshot` 可提供运行时有效值，但不能用整个快照决定要写哪些全局键。不把全局默认值或旧编排值复制成项目覆盖。保留原会话生效/持久化失败的区别，失败不能报已保存。
- `extension-main.ts` 的轮次差分基线现在来自全局首次加载，需在可信项目应用、切换会话或重载后同步为实际生效值，不把加载当编辑。一次接受的修改最多发一次 `subagents:settings_changed`，事件带有效值及 `persisted`，缺失 `defaultMaxTurns` 不作变化；明确 `0` 表示 unlimited。仅真实有效轮次变化发一次 `subagents:limit_change_notice`，不改变运行中任务预算。

### D2. 渲染时本地化，动作不依赖翻译

`src/i18n.ts` 集中 `en`/`zh` 状态、双语文案和变量插值；接入 `SubagentsSettings`、校验、`SettingsAppliers`、`SettingsGetters`/`SettingsSetters`、`commands/agents.ts` 与设置页。每次完整加载按全局有效值重设，缺失或非法默认 `en`。`Language (current: English)` / `语言（当前：中文）` 的两个自称选项始终是 `English`、`中文`。取消、无效/过期应答或重选当前语言不写、不发变化事件。实际切换即时更新，保存失败按现有 session-only 语义使用新语言告警，不谎报持久化。

- `agents-overview.ts`、`output-handler.ts` 每轮重建标题、选项、操作指引和诊断说明，包括从设置返回仍在循环中的上级菜单。`ui/settings-*`、`schedule-menu`、`role-*`、`agent-wizards`、`agent-list-views`、详情/操作、仪表盘/树/对话、`host-capability`、`health-view` / `health-report.ts`、顶部统计栏和 Workers 等均覆盖可达人类可读文案（含空态、失败、通知、确认、限制与回执）。保留命令、配置键、模型/提供商、角色名、技能、路径、协议枚举、快捷键、产品名、原始 JSON/Markdown/diff、用户输入、模型输出和外部错误原文，周边说明本地化。不改模型提示、机器字段、事件名或独立命令的协议。
- 不能只做字符串替换：`role-config-ui.ts`、`agent-wizards.ts`、`settings-menu.ts` 等已有 `startsWith`、`split`、英文比较。改为当次请求唯一原值到稳定动作/作用域/模型引用的映射；不同语言的旧值、伪造前缀、歧义、取消不触发错误动作或默认写入。校验摘要、角色 digest 不含本地化标签。总览仍三行内、六项、每行可见宽度不超过 60 列。
- `ui/agent-top-widget.ts` 的快照缓存须感知语言，`ui/workers-widget.ts` 在下个允许刷新点按新语言投影；即使只有排队项且任务未变也更新，保留 1000 ms 限频、去重、会话撤下及隐私边界。不通过切换开关、派发、重绑会话或创建另一计时器强刷。

### D3. 模型目录与思考能力只有一个依据

`ui/role-config-ui.ts::editModelField` 当前合并 `getAvailable()` 与 `getAll()`，并把旧提供商塞回普通列表；`forge/pool/model-capability.ts::safeAvailable` 在缺方法时还会回退 `getAll()`。Pi 1.10.0 的 `getAvailable()` 是宿主当前快照，不代表网络连通性。仅以它确定普通候选，按精确 `provider/id` 去重并分组；`getAll()` 至多辅助缺失项诊断，缺失/抛错不影响成功的可用查询，不能充当可用证明。保留继承、精确手输和不在集合中的当前引用独立修复项（同提供商另有可用模型也如此）；不能以当前项绕过校验。

- 模型摘要、`editThinkingField`、手输、高级 Markdown、预览/保存及最终派发共用 `@earendil-works/pi-ai` 的 `getSupportedThinkingLevels`。可用固定模型只列 `inherit` 及宿主返回的等级，`off` 是关闭而非继承，不强插宿主明确排除的档。非推理模型由宿主返回 `off`；`thinkingLevelMap` 的 `null` 与缺省含义不同，不自行推算 `xhigh` 和 `max`。
- 继承未绑定、固定不可用、目录/能力不可核实须分开说明；思考编辑保留 `inherit` 和全部合法等级供修复，标记未核实原因。成功查询为空或查无精确引用是明确不可用；缺方法/异常是未验证。已知不可用、语法无效或明确不支持阻止保存；只有未验证而无硬冲突时沿用显式二次确认，不宣称可派发。换模型保留旧等级及其余草稿，提示修正，不自动清空、降档或修改原文件。
- `default-agents.ts` 去掉 Explore 的 `anthropic/claude-haiku-4-5`、Analysis 的 `anthropic/claude-sonnet-4-5-20250901`，与 Plan 一样不写 `model`。说明继承会先应用有效 `subagentModel`，不是永远用父模型。Eject 不物化当前宿主值，已有覆盖和 Eject 文件不迁移；不按厂商名屏蔽用户真正可用的模型。

### D4. 预览、入队、出队与实际子会话使用同一解析规则

现状：`commands/agent.ts`、`tools/agent.ts` 先填 `ctx.model` / `piCtx.model`，后者还可能忽略角色解析错误；`agent-runner.ts` 的 `options.model` 优先于 `resolveConfiguredModel`。`model-resolver.ts` 按 registry 身份缓存且限定引用可落入模糊匹配。`agent-manager.ts::roleSnapshotFor` 只处理字符串，实际 `SpawnOptions.model` 为模型对象，也未传入父模型/推理与设置覆盖。`/agent` 的 `role-targets.ts` 预览只接收父模型。仅删预填不能解决确认过期、快照失真或旧对象绕过检查。

1. 把来源与有效值分开。沿用 `forge/role-resolution.ts`：角色固定 `pinned` 不可被冲突参数改写；无固定时依次为显式调用 `task`、可信合并设置 `subagentModel` 固定值 `host`、父会话 `inherit`。设置缺省或 `"inherit"` 跳过 `host`。相同角色与参数不算冲突。推理为角色固定 > 无冲突的显式参数 > 父会话 `pi.getThinkingLevel()`，`off` 不丢弃。角色固定推理冲突也拒绝。保留 free-only、角色权限、身份和计划模式限制。
2. 不把父模型或设置物化成调用方的 `options.model`。从同一会话目录、信任和当前配置解析；固定 `provider/modelId` 按第一个 `/` 切分、区分大小写、保留其余斜杠，直接用最新 `getAvailable()` 的精确项，不用旧对象、全目录或模糊替代。仅既有允许的非限定显式搜索（如 Agent 的 `haiku`）保留搜索语义；命中后绑定完整引用，后续只精确复核。审查 `cross-extension-rpc.ts`、`schedule.ts` 等共用路径，防止已指定的限定引用先被模糊解析或丢为 `undefined`；不重做调度器或工作流。
3. `/agent` 确认前展示实际 `provider/id` 及推理，确认后和 `preStartCheck` 重算比较，不只比角色文件 digest。Agent 调用展示不得误标为父模型；同 id 不同提供商不能混用。manager 将实际 `parent.model/reasoning`、`host.modelOverride`、`task.model/reasoning` 及当前可用性传入统一解析，保留原父权限等限制。快照含 `modelMode`、完整 `model`、`provider`、`modelId`、有效 `reasoning` 和对应 digest，记录与持久化摘要保持一致，不保存模型对象、凭据或仅显示名。
4. 每次新派发重算；已确认或排队的任务锁定原值及来源，不因设置变化改投。出队、预留及 runner 启动前重新核实，含已传模型对象和同一个 registry 撤销/能力变化。固定模型不能核实、模型缺失、等级不支持或快照实质变化时给出原因并阻塞，排队失败按现有拒绝路径释放，不挂队、不重派。创建子会话后、首个 prompt 前核对实际模型与推理，宿主静默换模或降档则释放会话、零请求；不将未知等级伪记为 `off`。不改变不涉及模型的预算、结算和授权语义。

### D5. 只清理有证据的入口

- `agent-templates.ts::installTemplate` 读取包根 `.agents/templates/<name>.md`，缺失即返回 `Template file for ... is missing.`；仓库无此目录，`package.json.files` 仅含 `dist/`、`skills/`、README、LICENSE、THIRD_PARTY_NOTICES。`extension-main.ts` 注册的 `agents templates` 与 `output-handler.ts` 菜单都到 `commands/templates.ts::showTemplatesMenu`，重扫不是下载。删除两个模板模块、注册、导入、菜单、专属测试和现行使用说明；既有 `.pi/agent-templates.json` 与 `.pi/agents/*.md` 原样保留，后者仍按普通角色管理。`tsc` 不清旧产物，当前 `dist/` 有两模块的 JS/声明，必须在干净构建输出和打包清单中复核，不仅检查源码。
- `showCreateWizard` 的手动分支与 `role-config-ui.ts` 的 `new` 都调用 `runNewRoleFlow`。但 `role-pool.ts` 的 RPC fallback **仅在空列表时提供 New role**，非空时只有角色行。因此先保证空/非空 RPC 列表都可经标准选择新建，保留搜索、切源、刷新、返回及精确角色选择；原生 TUI 继续 `n`。再把角色分类固定为 `Role Pool (view, edit, create)` / `角色池（查看、编辑、新建）`、`Generate agent system…` / `生成代理系统（AI）`、`Back` / `返回`。生成仅选择可信可用位置后直达 `showGenerateWizard` 的描述编辑，不再选 Creation method，不暗示必须使用 Claude。取消描述以前不调模型、不写文件；保留后续蓝图校验、覆盖确认、回滚和执行/定时选择。`showManualWizard` 不是第二个菜单入口，不误删共享手动流程及其测试。
- `ui/settings-menu.ts` 提供 `ORCH: single/auto/swarm/crew` 并实际调用 setter；`settings-schema.ts` 标签包含 `orch`，`settings-snapshot.ts` 还会把 `orchestrationMode` 写回。三处一起移除可编辑性；保留 `JOIN: smart/async/group/swarm`（此处 `swarm` 是汇合，不是旧扇出）、运行管理的蜂群操作与独立 `/swarm`。不新增、不覆盖、不删除同域已有旧值，保留兼容读取及健康报告的配置值与实际 `single` 区分。
- 保留运行/排队、仪表盘、树、权限、干预、停止、工作流只读状态和命令指引、设置/定时、健康/Forge 状态、顶部统计栏。只移除角色模板注册，不把 `/agents` 对普通参数的既有处理改成另一个模板别名。扩展命令断言限于 Forge 正常启用且独立加载的来源，不排除宿主或其它扩展命令。

## Risks / Trade-offs

- 两份配置在升级后可能不同 → 文档说明新文件优先，不反向同步；迁移失败保留旧值并提示。无效值与损坏文件、全局失败与项目失败分开验证。
- 翻译造成导航误选、展示超宽或缓存不刷新 → 双语逐项交互、窄屏、同会话双向切换、无效响应与静态排队组件用例；不靠禁用校验或宽松匹配通过测试。
- 仅 UI 测试证明不了派发 → 除单测外用真实离线 Pi RPC，在隔离环境分别记录菜单阶段零请求与脚本 provider 派发阶段的实际模型、等级、快照对账；真实模型和外联均为零。具体验收及证据在 tasks 第 5 节。

## Migration Plan

先验证现有夹具与 Pi 契约，再按 tasks 实施、干净构建、沙箱验证。升级不要求手改旧文件。回退旧版前备份两份文件，旧版只读旧名；如要保留升级后的修改，由用户核对并按作用域迁回兼容字段，不自动覆盖备份。损坏时先人工修复或备份移走损坏文件，再重试。此 change 不执行用户环境迁移、发布或归档。
