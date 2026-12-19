## Context

2026-12-19，`feat/unify-forge-workflow-execution`，Pi 1.10.0，`pi-forge-harness` 0.1.1。以下是源码对照，不是本次实机验证结果。

- `src/extension-main.ts` 调用 `registerDesktop(pi)`，将 `desktop.status()` 放入 `/forge status`；扩展和 `src/forge/desktop/index.ts` 均在 `session_shutdown` 调用关闭。桌面模块另在 `session_before_switch` 通知旧会话删除。现状是 `disabled → enabling → ready / failed`，最终 `closed`。注册时已有 `computer_status` 和 `resources_discover`，没有 `computer`；首次 `enable()` 成功后才注册 `defaultActive:false` 的工具并尝试 `setActiveTools`。`disable()` 关闭资源，不等于移除已注册工具。标准安装位置没有通用启用确认框。
- 范本 `../opencode-computer-use/plugin.ts` 的 `server` 与 `setup` 都在启动时调用进程缓存的 `probeOnce()`。`src/driver-resolve.ts` 依次处理明确覆盖、PATH 和惯用安装目录，覆盖失效不回退；`src/contract.ts` 本地运行 manifest。合格才提供两工具，否则仅给状态和用户安装指引。V1 在 config 中追加 Skill 路径、为未配置的两个输入权限设 ask；V2 经 `skill.transform` 发布手册，借 `permission.hook` 和 `permission.assert` 处理权限。插件本身没有启用命令，也没有把读取 Skill 当成解锁事件。`src/tool.ts` 先硬阻断再审批，V2 读取走 `computer`，不是 Pi 的 `computer:read`。
- 范本 `src/shared-driver.ts` 首次需要通信才启动 MCP、校验工具表，按宿主会话分配独立目标；V1 处理删除和卸载，V2 订阅执行事件、结束时清理，订阅不可用时降低自动清理能力。Pi 使用 `useLegacyEvents()` 与自身会话事件，不照搬 OpenCode 事件或启动探测。
- 两份 `skills/computer-use/SKILL.md` 当前内容一致，都要求首次调用前加载，**没有**“先执行 `/forge-desktop enable`”。旧指引实际在 Pi `index.ts` 的状态原因、补救、工具描述、身份失效提示和命令帮助中。手册问题是沿用了 OpenCode 名称、V1/V2 会话说明和“缺驱动只注册状态”的说法。`tool.ts`、`driver-resolve.ts` 也有旧宿主诊断用语。

## Goals / Non-Goals

**目标**：用户提出具体任务即可按 Skill 的操作纪律使用桌面；不用桌面时不查找、不启动驱动。移除两个多余的命令注册，保留能达到原业务目的的路径和逐动作授权。

**不做**：不把 Skill 当权限系统，不引入第二个插件、执行器或后台常驻探测，不改驱动协议、动作集合、锁表、工作流验收规则或历史数据。角色只增加桌面工具开关及其生效校验，不引入项目或全局预授权。不授权自动安装、真实推理或接管真实业务窗口。

## Decisions

### D1. 工具直接可见，操作才准备驱动

按用户决定，默认注册并激活 `computer` 与 `computer_status`，不保留 `/forge-desktop`、别名或隐藏处理器。只读 `/computer status` 会重复既有 `computer_status` 和 `/forge status`，不新增。也不照搬范本的启动探测，避免无桌面任务时执行二进制；无驱动时仍可启动，首次合法请求才检查驱动。

沿用 `resources_discover`。工具声明与运行时会话解耦，注册时只需静态描述和参数，不为得到 schema 构造假驱动、临时锁或假会话。遵守 Pi 显式工具过滤，不用 `setActiveTools` 把被排除的工具加回来。启用 Skill 命令的 Pi 可用 `/skill:computer-use <任务>`，也可由主控按描述加载说明；开工以宿主实际发现和展开结果为准，不新增 `/computer-use` 包装命令。工具描述和手册都要求首用先读。既不靠解析聊天文本判断已读，也不接受模型自报的授权标志；直接调用仍走全部安全检查。

手册改为 Pi 的待用、禁用、驱动异常、权限拒绝和未决输入处理，说明优先专用文件、Shell、网页工具。保留先锁定窗口、元素优先、截图不可信、前台仅在必要时请求、不得输入凭据或代点授权、核验后才继续。区分需要新捕获和连捕获也被锁住的情况。

### D2. 每次检查调用资格，只有准备工作可复用

- 默认 `idle` 表示待用而未探测；`disabled` 只表示桌面总开关关闭，保留状态和手册、不开放操作工具。整个 Forge 关闭时沿用外层不加载规则。`preparing`、`ready`、`failed`、`closed` 分别表示准备中、基础条件已满足、准备失败和最终关闭。`ready` 不是已授权、持锁或 MCP 已连接的同义词。两处状态说明一致，保留 `ready`、`probed`、版本与失败原因；`probed` 按是否真正发起 manifest 记录，不把找不到路径或用户拒绝算作已探测。可对存活连接做有界健康查询，不启动新进程、不打开锁、不读桌面。
- 在解析之前检查主控或 Worker 身份与归属、有效会话和代次、Forge 就绪、当前模式、总开关、取消、`resolveProjectTrust(ctx)`、所属主会话的 `ctx.hasUI` 及可用确认接口；按 `safety.ts` 拦截危险键别名和 `type`、`set_value` 危险文本。无可信信号即拒绝。`src/forge/workflows/index.ts` 的 `tool_call` 规划限制仍在；审批后、拿锁后和实际派发前复核，不能靠一次成功永久放行。
- 同一个有效会话只允许一轮准备，复用进行中的结果或明确返回忙，不共享动作、审批或其他会话的身份。确认和探测均可取消、有截止时间，取消者不继续。关闭、切换及失效先阻止新准入，取消未完成工作，丢弃迟到结果并回收局部资源。已关闭实例不可复活。失败只在新的合格请求下重新尝试准备，不重放原动作。
- `trusted-resolve.ts` 优先核实 `OPENCODE_CUA_DRIVER_CMD`，否则检查 PATH 所有候选及标准位置；不采用范本中直接取首条命中的简化逻辑。拒绝相对路径、项目内路径与链接回流。非标准位置在运行 manifest 前单独展示来源、绝对路径与真实路径；不记永久许可。确认后、探测后、实际使用或重启前复核真实路径、大小、修改时间、设备与文件标识。`contract.ts` 解析出的 `mcp_invocation.command` 不天然等于批准的文件，启动应绑定已核验的二进制，不重新用裸命令搜索，指向异物则拒绝。
- 复用异步有界 `probeContractAsync`，检查语义版本 ≥ 0.28.0、有效 `mcp_invocation.command/args`、`mcp --direct` 声明；0.28.2 仅是实测参照。契约合格才准备 `SharedDriver` 和 `DesktopLock` 连接；连接不等于占有操作锁。实际获准且需要通信才由 `shared-driver.ts` 懒启动 MCP 并核验 `REQUIRED_TOOLS` 及 `start_session`、`end_session` 的具名参数，不兼容不部分执行。保留 MCP 子进程环境白名单与禁遥测设置，普通编程不受故障牵连。

### D3. 预授权只替代对应的动作确认框

**按动作判定，不凭模型判断用户同意。** `openspec/specs/desktop-use/spec.md` 的旧文字泛称输入双确认，`src/forge/desktop/tool.ts` 实际按前台意图区分。`tests/offline/desktop-real-provider.js` 的 type、key 都显式请求前台。按用户追加的预授权方向，以现行代码为未授权兜底，明确修改文字合同。每个动作仍逐项核对权限，不因有一项许可跳过整个 `ask` 链。

**唯一来源是当前主会话用户通过既有 `/forge` 命令明确作出的授权。** 按用户批准的方案，在既有 `/forge` 命令下新增 `computer-use` 子命令（不新增独立注册命令）：`/forge computer-use allow` 一次授予读屏、后台输入与前台三类；`/forge computer-use limit`（默认仅读）或 `/forge computer-use limit read` 只授予读屏；`/forge computer-use limit background` 只授予后台输入；`/forge computer-use revoke` 收回全部会话授权并回到逐动作询问。命令本身不直接生效：每次变更都弹出 `ctx.ui.confirm` 用户确认框，显示当前范围、新范围、适用本主会话及其合格 Worker、持续条件以及仍然生效的检查；用户确认且会话身份、可信项目与模式未变才生效，拒绝、取消或超时保持原范围。Pi 1.10.0 无法辨别文字来源，因此不解析聊天文本、不按关键词或整句授予；模型、子代理、截图、历史、工作流唤醒、Skill、配置、引用、疑问或否定即使写出相同文本或斜杠样式也不产生许可。未授权时仍可以通过 Skill 使用工具，缺哪项就逐动作问哪项。重复执行 `limit`/`allow` 是替换原范围而非追加。以下计数针对 D6 的七次操作，假定每次询问均同意。

| 命令或当前状态 | 有效范围 | 读取 `computer:read` | 基础输入 `computer` | 前台 `computer:foreground` | 动作弹窗合计 |
| --- | --- | ---: | ---: | ---: | ---: |
| 未授权、已收回或确认被拒 | 无 | 5 | 2 | 2 | 9 |
| `/forge computer-use limit` 或 `/forge computer-use limit read` | `read` | 0 | 2 | 2 | 4 |
| `/forge computer-use limit background` | `background-input` | 5 | 0 | 2 | 7 |
| `/forge computer-use allow` | `read`、`background-input`、`foreground` | 0 | 0 | 0 | 0 |
| `/forge computer-use revoke` | 无 | 5 | 2 | 2 | 9 |

读取包括 capture、zoom、verify、wait、list_apps、list_windows；非读取动作检查基础输入，`raise:true`、`delivery_mode:foreground`、`launch_app` 明确非最小化等前台意图额外检查前台权限。`capture_after` 也需读屏权限，须在拿操作锁前检查全部所需权限，拒绝则不执行组合动作。免问不改变后台优先的投递策略。

**来源与生效核验。** 命令处理只接受主会话可信交互 UI 与可用确认接口：不满足信任、无 UI、无确认、会话身份在确认期间变化或控制器已关闭时拒绝执行，不修改任何范围。命令与确认在本地消费，回显实际范围、适用 Worker 和持续条件，不调用模型或唤醒 Goal。与 D2 一致，授权不跳过可信项目、角色/席位、主会话交互 UI、危险输入阻断、驱动路径确认、桌面独占或目标复核。

**撤销与证据。** 许可只存内存，绑定当前主会话、可信根和代次；Worker 每次按所属主会话实时查询，不复制到子会话。`revoke` 立即清除；任何范围变更递增授权代次，使主控及关联 Worker 受影响的待答、排队及未投递请求失效；入队、确认返回、获得锁和派发前复核代次与所需权限仍被覆盖。已投递不谎称撤回。停止主会话、切换、`/new`、重启或失信自动清除，历史恢复不重放。收窄或撤销立即使相关旧请求失效。状态（`computer_status` 与 `/forge status` 的 `authorization`）显示当前范围、适用对象、持续条件与撤销命令；免问动作在工具结果与有界本地内存审计标明主控或 Worker、动作、权限类、会话免问或单次确认、结果或阻断原因；不记原授权文本、完整路径、窗口内容、按键、输入值或图像。状态和手册说明范围、期限与撤销办法。

**共同底线。** 没有命中的权限按现行 UI 展示动作、适用目标、前台意图及脱敏预览，仅当次有效、最长 60 秒，拒绝、取消、过期、状态变化或 UI 不可用都不派发。预授权绝不跳过 D2 的任何检查或非标准驱动位置确认。权限等待不占桌面；通过后才 `DesktopLock.acquire()`，复核 epoch、PID、窗口、会话修订和适用的快照 token；选定或启动目标的动作沿用其建立目标语义。`lifecycle.ts` 串行处理完整操作。禁止把 Plan、Goal、路径确认、Skill 或上一次逐动作审批当本次许可。

只有可信内部回执能证明输入已完成。`done` 或已识别且成功的 `verify_fresh_state` 按现规释放；后者仍需核验效果。缺失或不确定的输入回执保留持久声明，阻止包括捕获在内的新操作，先独立核对，不重试、不自动解锁；读取失败不遗留输入声明。切换只清旧会话目标、缩放与快照，最终关闭共用一次有界清理，等待已有 `SharedDriver.close()` 完成或超时收束，再关闭锁连接，不能因为两个 shutdown 入口而重复清理。

### D4. Worker 默认获得工具，缺少的许可由主会话询问用户

**角色开关。** 与现有 `run_in_background` 等字段一致，角色 Markdown 的 YAML frontmatter 使用 `computer_use`，内部配置为 `computerUse`。沿用 `src/custom-agents.ts` 的 `parseBooleanWithDefault`：缺省、null 或空字符串默认 true，布尔值或不区分大小写的字符串 `true`、`false` 按值解析，其他输入报错，重复键拒绝。以正常优先级选中的生效角色为准，不跨副本拼接。`computer_use: false` 关闭该角色的两项注入，true 只允许提供工具，不免除审批。`src/forge/pool/` 的配置校验、预览、保存回读、有效权限与实际派发一致，角色变化纳入派发前和恢复时的权限复核。

**注入边界。** 主控与普通、工作流、恢复 Worker 走同一桌面控制器。保留 `src/agent-runner.ts` 的 `noExtensions`，只为合格子会话显式提供绑定身份的 `computer` 和 `computer_status`，校验 `customTools`、实际注册及激活清单一致。手册随该能力提供，不借此开放其他扩展或技能。总开关、父级工具限制、显式拒绝及受限席位优先；reader、只读调查、空工具、严格范围及不含桌面的固定工具清单不加工具。默认开启不突破隔离；关闭后旧句柄不能绕过，重新开启不静默扩张既有派发权限。

**选择管理器回传确认，而非缺预授权一律拒绝。** 子会话通常没有交互 UI，若一律拒绝，默认可用会变成还得先授权。通过 `src/agent-manager.ts` 绑定可信的主会话确认通道：由宿主提供主会话、运行代次、Worker、子会话、派发尝试及请求标识，不能信任模型参数或消息中的身份。每次实时查询 D3，不复制许可到子会话。已覆盖的动作权限不弹窗；缺项逐次在所属主会话向用户显示 Worker 身份、动作、目标和脱敏参数。非标准驱动路径仍单问。并发提示串行、按请求匹配，不靠模型转述或 steering 文本代签，等待不占锁。无有效主 UI、错会话、拒绝、超时、取消或归属失效则明确拒绝，不转发给别的用户，不自动重试。

**执行与退出。** 每个 Worker 在 D2、D3 下独立复核角色、信任、驱动、危险输入和 `DesktopLock`，拥有自己的目标、快照、缩放及驱动会话。授权缩小或撤销立即约束全部关联 Worker；结束派发只清理本次尝试，恢复重新绑定，不继承旧确认。停止主会话同时取消关联等待，迟到答复不得派发。

### D5. 同批去掉重复验收命令

`src/extension-main.ts` 的 `/swarm-accept` 拆前两个参数后直接调用 `reviewAccept`。同一闭包传给 `registerWorkflowCommands`；`src/forge/workflows/commands.ts` 的两种 `accept` 先检查 ID、对象是否绑定执行及模式匹配，再调用 `manualAccept`。两者共用 UI 与评审器可用性检查，没有旧命令独享的无 UI 路径。逐条独立证据、报告与无需修改警示、最终确认、模式和代次复核、验收及条件唤醒都在共享路径上。

差异在外层：旧入口不用指定模式、缺少同等 ID 检查，成功是 `Acceptance recorded …` 文本；保留入口要求 `/crew accept <object> <task>` 或 `/swarm accept <object> <task>`，返回含 `accepted`、`object`、`task`、`mode` 的 JSON。合法任务验收能力重叠，但不是字符串等价替换。使用已有 `list`、`show` 核对模式，错模式拒绝，不给旧式非法 ID 开后门。只删除旧注册，保留闭包及注入，不留别名、补全、转发或隐藏 handler。

现有三份主规范均未点名 `/swarm-accept`；`forge-workflows` 的「两种调度规则」要求同一验收语义而非该拼写，故无需额外 delta。`add-agents-overview-frostpi` 中保留其他命令的要求针对其交付基线，不改该批历史证据。待两项前置归档，重新核对主规范和完整清单；若届时出现明确冲突，先停下修订约定并重审，不直接改其他规范。README 当前未点名旧验收命令，需补正确路径；现行旧引用在 `docs/legacy-entry-mapping.md` 和 `docs/forge-integration-design.md`，历史审计与归档不改。

### D6. 验证证据与缺口

下列是开工后的验收要求，不是通过记录。使用隔离 HOME、agent、会话、项目、Forge 数据和自有测试窗口，固定 Pi/SDK 1.10.0、候选构建指纹、驱动实际路径类别和版本。先确认驱动存在及可信来源、版本、manifest 与命名会话支持；对非标准二进制不得借探针绕过用户确认。脚本 provider 与网络守卫替代真实推理，记录脚本请求、真实模型请求、外联尝试和异常，后两项必须为零。

| 层次 | 需要证明的结果 |
| --- | --- |
| 离线单测和故障注入 | 先留旧行为与失败用例；统计解析、启动、审批、锁和派发次数。覆盖取消竞态、拒绝、替换、缺工具、并发、崩溃、未决声明、Worker 和重入关闭。 |
| 真实 Pi 离线 RPC 及键盘 TUI | 默认工具声明、Skill 发现和展开、两处状态、命令注册与补全、两种模式的独立验收。按请求 id 比对确认域与回应；另跑禁用、工具排除、无 UI、规划和不可信项目。脚本不得预先强开工具冒充默认可见。 |
| 真实驱动与隔离窗口 | 迁移 `tests/offline/desktop-real.mjs` 七次调用，查操作回执、图像格式与大小、文本保存结果和脱敏。主控及默认 Worker 分别验证无授权、仅读、仅后台、命令全授权的 9、4、7、0 次动作确认，并对照角色关闭后无工具、无动作。非标准位置另加 1 次路径确认，不固定为“十次启用流”。分别验证路径拒绝、动作拒绝、授权撤销、限定与免问审计。 |
| 主代理实机必验 | 主代理用 Computer Use 操作真实 Windows Terminal 内运行的 Pi 1.10.0 TUI，按 tasks 的矩阵核对窗口、输入恢复、审批、拒绝与清理。操控终端的外部通道与候选插件控制的自有测试窗分离，禁止自批权限或代替用户作安全决定。管道终端、RPC、单测和旧截图均不能替代。 |
| 条件客户端 | 如需 FrostPi 等 GUI，单独核实实际客户端确认呈现、拒绝、取消和回焦；协议录制不能证明真实点击或视觉结果。 |

逐项记录实际环境、命令或操作步骤、预期、结果、退出码及脱敏证据位置。缺可用客户端、驱动、交互桌面、授权或其他前提时分别写清缺什么、为何受阻、已证范围、负责人、补齐条件和补跑步骤，标为未验；必验项缺失阻塞交接，实际失败须返工。对照上一闭环，禁止连续两次挂同一缺口。不记录凭据、业务截图、完整图像数据或敏感输入。

## Risks / Trade-offs

- 工具可见易被误读为可任意操作 → 工具说明区分待用和授权，首次调用与后续调用采用同一安全边界。
- 首调引入延迟或准备期间换会话 → 有界可取消的准备与归属复核，迟到结果不派发。
- 模拟环境改变 HOME 使安装目录分类变化 → 记录实际解析来源和真实路径，按确认原因核对，不靠总数猜测。
- 旧斜杠文本可能被 Pi 当普通提示 → 以实际注册表、RPC 和补全缺席证明删除，不向真实模型发送负例，也不承诺宿主必报未知命令。

## Migration Plan

用户批准且两项前置归档后，先冻结基线与探针，再调整桌面门禁、审批与关闭接线、角色开关及 Worker 工具注入，删除两处旧命令注册，更新 Skill、现行文档和测试资产，在同一候选上验收。无需配置、锁表或用户数据迁移；若失败，仅撤回本次接线、文案及其夹具，不回滚用户会话、账本、未决声明、其他 change 或原有未提交工作。不改主配置，不安装、不发布、不运行 `package.mjs`，不提交、不推送、不归档。
