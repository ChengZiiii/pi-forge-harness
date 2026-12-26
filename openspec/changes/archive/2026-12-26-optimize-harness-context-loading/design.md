## Context

- `package.json:14-16` 锁定 Pi 1.10.0。`src/extension-main.ts:123-140,1060-1063` 装配工作流、桌面、搜索与协作工具；`src/todo/host.ts:182` 单独注册待办。工作流命令与通用注册点见 `src/forge/workflows/commands.ts:371,499,630-702`。Plan 最终策略见 `src/forge/workflows/index.ts:266-269`、`src/forge/plan-policy.ts:70-99`；Worker 已有独立过滤 `src/agent-runner.ts:1126-1147`。
- 以下 Pi 路径相对 `node_modules/@earendil-works/pi-coding-agent/dist/`。`core/extensions/types.d.ts:410-421,534-544,1355-1374` 区分注册、激活、模型声明、间接调用。`core/agent-session.js:1213-1229,1494-1519` 表明 set 是整表替换，删掉恢复集成员可能丢待接入工具；分支未提过的默认扩展工具可被宿主重新激活。不能把空历史、注册成功或未激活当成许可。

## Goals / Non-Goals

**用户决定**：优先稳定前缀、支持组合搜索、斜杠直达、撤权优先、不劫持请求；不按任何运行信号自动换模型或供应商，也不借换角色升级。发现失败按既有规则返工或等待用户。角色只沿用用户预先配置。

**用户决定**：工具渐进披露默认关闭。默认收益来自稳定短说明、去重和按需阅读；开关只管 Forge 工作流声明，不改 Pi 搜索设置、Skill 或权限。不增分类模型、关键词路由、独立搜索协议、定时卸载或持久加载账本。

## Decisions

### 1. 先精简说明，再提供可选开关

- 复用 `src/settings.ts` 全局设置和 `/agents → 设置` 的 TUI/RPC 双语入口，建议 `forgeharness.json` 的 `progressiveToolDisclosure: boolean`，仅明确 `true` 开启，不从项目或旧字段推断。提示「实验性，仅 Forge 工作流；可能增加工具往返或影响缓存；新会话或重启恢复后生效」。区分保存值与当前生效状态，写入失败不报成功。切树、热重载不在同一会话临时切策略；恢复有疑义保留原面。
- 两态都不注册 `forge_prepare`。关闭时不改原声明，开启时只在自有工作流注册点应用原生元数据。业务提案 `prepare/decide` 与工具发现无关。

`src/forge/context-loading/` 维护显式有序清单，仅修饰自有定义，不按前缀认领。每组使用固定、互异的 namespace（如 `forge_plan`），名称与简短用途不含会话、时间或激活状态：

| 组 | 原名（组名加下划线与后缀） |
| --- | --- |
| plan | write、help、list、show、new、enter、edit、exit、approve、approve_run、run、pause、resume、stop、handoff、tick、close、reopen、discard |
| goal | write、approve、check、pause、resume、discard、complete、attach、detach |
| crew | begin、close |
| swarm | status、begin、close、update |

保留 `prepareGroups(ctx, groups, source)` 供命令及内部兼容查询：校验已知组并去重，返回 `{already, added, unavailable:[{group, reason}], changed}`，只读当前可见性，不把未发现当作审批拒绝，不补开或暴露无关目录。Dynamic 在自己的变更中扩展清单和稳定 namespace。

- 采用 pi-mcp-adapter #772、#869 的原生发现方向。Pi 1.10.0 `extensions/tool-search/tool.js:14-48` 接受 `{query, limit?}`，默认最多 8 项，从未激活候选按相关性匹配。模型可一次查询多个相关操作，按实际结果继续检索；不承诺精确整组、固定排序或一次命中。重复命中不重复声明，不能以重复查询必为空作为幂等判据。
- `/plan`、`/goal`、`/crew`、`/swarm` 直接按原业务路径处理一次，不要求模型搜索，不解释引用文本。保持 Plan 允许集、损坏模式帮助和合法退出；不因发现给任何工具加豁免。

### 2. 单一原生声明路径

1. 在声明边界按当前会话有效设置和公开可用的宿主能力选择原声明或 `exposure: "deferred"` + `namespace`。搜索被禁用或不支持时保留原许可面并说明原因。保留显式白名单、禁用、角色与主开关，不把非活跃等同于用户禁用，也不要求证明每次撤权的来源。
2. `core/extensions/types.d.ts:411-421,1372` 表明 deferred 可间接调用。仅转换原本允许该调用方式的定义；`model-only`、其他受限工具和核心通信保留原语义。发现不替代执行时权限检查。
3. 原生搜索由 Pi 管理激活与记录；Forge 不用 `setActiveTools` 删除再补开、不投影 `hiddenDeclarations`、不接管搜索结果或第三方工具。同一会话不按轮卸载，不为追求缓存覆盖用户或宿主的变更。
4. **仅会话追加。** 开启时核对 Pi 内建 `builtin:tool-search`、有效 `getSettings().defaultTools`、Pi `parseArgs` 解析的 CLI 最终选择及注册表。显式排除、缺少搜索的白名单及负选择优先；支持有序 +/- 覆盖。默认未激活且未禁用时仅会话追加 `tool_search` 并核对，已激活不写；不注册替代品，不改配置或第三方暴露类型。SDK 未公开的选择不假称可判别。只用 Pi 原生 Skill 发现和读取；不截断或重排宿主目录，不另建索引或注入器。项目目录仅显式打开后分页读取。

5. 正常模式目标为 37 项（含 Dynamic 三项）。Plan、损坏、只读模式不为搜索增设放行；进出及恢复保留原本可直调的操作，包括损坏模式的 `plan_help`，不逐轮卸载。隔离 Pi 使用 `--no-extensions -e builtin:tool-search` 或正常内建扩展，检查默认、显式正负选择、排除和白名单。

### 3. 稳定性、生命周期与体积

- 保持工具注册和静态说明顺序，禁止按时间、用量、最近任务或加载集重写系统提示。`src/tools/agent.ts:545-562` 与 `src/tools/agent-catalog.ts` 保留有效角色发现和参数提示，删重复教程，不拆掉两处目录刷新契约；`src/tools/todo.ts:7-53` 保留动作、状态和限制；`src/forge/desktop/index.ts:584-598,651-664` 主子共用短安全提示，详细操作由 `skills/computer-use/SKILL.md` 承载。不更改 Computer 开关、禁用环境变量、首次任务加载或 Worker 白名单。
- 新建、重启恢复、重载、切树和压缩均遵守 Pi 当前授权与会话语义，不维护跨分支激活账本，不按旧记录补开。模型调用与间接调用均不得绕过现有就绪、规划、作用域与授权围栏。
- 让 Pi 生成原生 `toolsAdded/toolsRemoved` 和最终完整工具视图。只在测试脚本模型侧记录请求：固定相同版本、目录、配置、会话初始条件和输入，比较改前与改后，分列系统正文、工具名/说明/参数及合计的 UTF-8 字节（已含于系统消息的声明不重复算），记录声明顺序、原始序列最长公共字节前缀、首次差异位置及原因、每次搜索额外往返。分别检查增量历史与按原序完整投影，不把模拟投影标为供应商实测；离线前缀不证明供应商缓存命中；仅有可信计量才另报 Token 或缓存读数。

- 两种模式均保留用途、关键参数、权限、失败语义及简短入口，去掉重复示例。Plan/Crew/Swarm/Goal 长说明复用已有帮助或文档，不增加每次必读步骤。Dynamic 专项 Skill 由对应变更提供。失败时只按事件送脱敏摘要与引用，不改稳定前缀，本项不负责唤醒。

## Risks / Trade-offs

- 原生加载与模型实际发包不等价 → 对照有效集合和真实脚本接收内容，完整回退允许整表发送，禁止伪造缓存收益。
- 原生发现可能引起完整声明重排或历史请求投影变化 → 记录首差与影响，不改写历史，不要求缓存永不失效。
- 搜索增加往返 → 支持组合查询、斜杠不加模型轮；本次只用离线脚本模型，不推断真实模型选择质量。

## Migration Plan

旧设置缺键即关闭，无迁移、无自动写入。新会话关闭后回到宿主原许可面，继续使用短说明。卸载不改变 Pi 设置，不清洗旧历史。
