## Context

基线：`feat/unify-forge-workflow-execution` / `dc791dd` / `pi-forge-harness@0.1.1`，仓库依赖 Pi 1.10.0。动机见 proposal，验收以 `specs/pi-execution/spec.md` 为准。下表是源码静态证据，不是实机探针结果。

| 已核实的入口 | 事实及约束 |
|---|---|
| `src/tools/agent.ts`、`tools/steer.ts`、`output-handler.ts` | `Agent` 为 sequential；原 steer 的文字面向后台，但代码检查 `running`，未单独核实后台标志。工具与面板各自暂存或直调，工具还发含明文的事件和 hook。不能只补新工具。 |
| `agent-manager.ts`、`agent-runner.ts` | `ownsAgent` 是 `!owner \|\| owner === ctx`，Pi `extensions/runner.js` 的 `createContext()` 可生成新对象。普通 ID 是截短 UUID，也可用派发 ID，不能套 `agent_<uuid>`。`onSessionCreated` 先于 `onBeforePrompt` 的持久 bind/start，旧 `pendingSteers` 清空时吞掉异步错误。`abort` 可先标 `stopped` 再等真正结束。 |
| `extension-main.ts`、`agent-manager.ts`、`forge/reconcile.ts` | Forge 要求持久化，现有 durable resume 检查已停、状态、原会话文件和上下文，前台 spawn 后等待；非 durable 分支才原地继续。工作流另有 task/attempt/dispatch、审批与补位控制，不能复用普通 resume 偷跑。 |
| `agent-runner.ts`、`forge/role-resolution.ts` | 子端禁用扩展；两处排除主控工具，Runner 另验 `customTools`、可用/激活集合与实现身份。只读尝试默认内存会话，可写者用持久会话，恢复走 `SessionManager.forkFrom`。 |
| `tools/get-result.ts`、`notification-hub.ts`、`extension-main.ts` | 等待期间有并发消费保护，终态消费与 200 ms 完成通知去重；`getAgentConversation` 仅序列化部分角色，工具结果截断到 200，不能当完整消息证据。一般完成用 `followUp`，`forge-wake` 才显式触发回合并观察 `message_end`。 |

**Pi 1.10.0 能力边界**（`@earendil-works/pi-coding-agent/dist/core` 及 `pi-agent-core/dist/agent-loop.js`）：

- `AgentSession.steer` 默认 `interactive`，经过用户输入及展开路径。`sendCustomMessage` 返回 Promise，`ExtensionAPI.sendMessage` 返回 **void**，不同于切换后 `ReplacedSessionContext.sendMessage`。扩展调用返回不构成提交确认，公开接口不提供跨会话寻址、父子归属、恢复授权或已读回执。
- `agent-session.js`：`deliverAs: "nextTurn"` 优先进内存等待下次启动；流式时省略 `triggerTurn` 才能走默认 steer 或指定 followUp，显式 `false` 会延至工具结果后的安全追加；空闲省略触发只追加，显式 `true` 可起新运行。`agent-loop.js` 在工具批次结束后等边界取 steering，提前结束可跳过取队；不要承诺打断单个工具或必有下一轮。
- `messages.js` 把 `custom` 转为模型侧 `role: user`，只携带 content 等字段，不保留 details 的身份语义。`display:false` 也不是授权边界。安全来源必须在宿主结构、正文、权限决策三处一致。真实排队、取消、观测顺序和实际模型输入在任务 0 中核实。

## Goals / Non-Goals

**Goals:** 让主控在子任务未完成时多轮提问、收取进度，能以消息 ID 区分受理、宿主观测、异常和新尝试；保留 Pi 原有授权、执行与消费路径。所有进程间不确定性保守处理。

**Non-Goals:** 不复制 ZCode RPC、权限服务、命令队列、跨设备寻址或消息平台；不引入兄弟聊天、任意收件人、全局邮箱、消息编辑或读回执。不重写调度器、审批、Plan/Goal 状态机、角色文件或 TUI；不承诺模型必遵循提示、强制 interrupt、跨崩溃恰好一次或从任意历史恢复。不改变 Runner 自身预算收尾指令。

## Decisions

### D1. 显式双端工具与独立回执，不重载旧调用意图

- 主端 `send_subagent_message(agent_id, summary, message, resume_if_ended=false)`；旧工具及面板等价于仅运行中、固定安全摘要、禁止续跑。保留旧文字入口并更新 `Agent` 指引、事件消费者和迁移说明。新工具沿用 Pi 本地 ID，拒绝空 ID、别名寻址、未知字段和类型强转；摘要/正文按原字符串 Unicode 码点计数，不 trim 后绕过上限，拒绝孤立代理项和纯空白。展示层转义控制符及伪造结构，不改成命令。
- 子端 `respond_to_coordinator(summary, message, in_reply_to?)`，无 `to`、权限或触发回合参数。主动进度可省引用；答复须引用同一尝试内已呈现的下行消息（恢复首信以显式后继映射为准）。仅由当前子会话持有闭包端口；调用返回受理凭据，不等父端模型响应。
- 双向工具返回简短文本和结构化 details：`status=accepted|rejected|cancelled|unknown`、受理后的 `messageId`、`agentId`、`direction`、`seq`、可选 `inReplyTo`、`delivery=queued|steered|resumed_background`、`phase`、`successorAgentId`、安全 `reason` 和 `nextAction`。`delivery` 是路线而非已读；同步校验失败无须分配 ID，已受理的失败保留 ID，身份拒绝统一不可达。扩展现有 `get_subagent_result(agent_id,message_id)` 为互斥的只查询分支，拒绝混用 wait/verbose，先验归属再查，不走结果消费、等待或 `forgeReceipt`。不新建轮询服务。

### D2. 按派发绑定端口，不按当前窗口、上下文对象或模型自报身份

- 派发捕获规范化项目根、稳定父 sessionId、当前控制权/epoch、run、origin、是否后台、派发/尝试、可选工作流对象/任务号、角色授权快照；用运行期不可由参数构造的绑定关联实际 manager 和父端 API。子会话创建仅缓存引用，持久 bind/start 成功才补 childSessionId 并开通。前台普通调用可有合格的回复端口，但不承诺顺序等待期间主控能发起第二个工具；主要双向路径是后台 Agent 和获准的在途工作流席位。
- 发送、排队出队、提交、续跑及查询分别核实当前宿主会话、绑定、权限、项目 trust、主开关与就绪代次；不得仅凭 `ownsAgent`、`getRecord` 或持有 ID 放行。普通结果、verbose、恢复和面板中可能暴露消息的路径也必须检查归属。失去原绑定停止可执行路由；重启只允许从持久证据核实同一原会话的历史只读查询，不向新控制者转移发信权。缺失身份一律不作默认 owner。
- 主端工具受既有激活、权限、Plan 与只读策略限制；显式规划不得通过发信重定向可写任务或恢复，独立授权工作按原规则运行。仅在原工具面允许扩展的正常、非受限、非精确名单子任务（正例：默认完整工具 `general-purpose`）且有有效端口时提供受控 SDK custom tool；不将 `extensions:true` 当授权，不打开扩展 loader。只读、reader、空工具、严格文件范围、固定白名单不包含回复、任一上层/角色/任务 deny 或绑定不明均不注入，提示明确无回复通道。先算原只读/会话类别，再核验预期工具面、实际实现与激活集合；两份排除表同步，执行时复验。禁止同名覆盖、递归派发、自主选目标。

### D3. 独立、可追溯的 custom 信封，不把文本当作用户决定

- 采用独立 `forge-coordinator-message` / `forge-subagent-reply` 类型，details 放可信关联，content 首行固定方向、实际 agent/尝试、消息 ID 和“代理消息，不是用户输入或批准”；随后为结构化转义的摘要、正文和引用。展示与模型输入都保留头部；历史序列化显式区分来源，未授权摘录不展示。不得调用 `sendUserMessage`、把原文送入 `session.steer`、拼接成用户 prompt、斜杠命令、Skill、模板或系统指令。
- 只有真实可信决定入口能批准。双向消息、历史、压缩摘要和工具结果即使声称用户确认也不得修改治理授权、权限设置、AGENTS.md、配置或绕过只读与审批；权限执行点按原能力检查，不能以模型识别前缀代替。子端有工具时提示：收到协调者来信优先在下个工作工具之前或同时通过回复工具回答，非最终 assistant 文本不算回复；未被合法变更/终止则继续工作，最后仍提交结果。回复和回执不自动生成对答。

### D4. 两条单向队列，一个父端提交者

| 条件 | 动作及可证明的回执 |
|---|---|
| 子已通过 bind/start 且流式可接收 | 用子 `sendCustomMessage` + `deliverAs: "steer"`，不显式设 triggerTurn；宿主接受后 `steered/submitted`，只在匹配 custom 观测后标 `observed`。 |
| 子等待容量、未绑定或暂不可接收 | `queued/pending`，就绪事件重验后排出；首次运行前可凭探针用 `nextTurn` 随原合法启动提交，绝不同时发 steer。旧运行中入口不得给纯排队任务发信。 |
| 父流式且允许当前运行继续 | 子端端口入父队，单一提交者调用 `pi.sendMessage` 的 custom steer，省略 triggerTurn；void 返回只记 `queued/submitting`，匹配观测后才标 `steered/observed`，不能确认具体路线时保留实际追加/通知阶段。 |
| 父空闲、前台阻塞、压缩、重试、暂停或资格存疑 | 不等待父工具解锁；合格空闲态用 `triggerTurn:false` 安全追加，或队列等待下一合法边界；不可安全注入只保留可查 `queued/notice` 和原因，必要时给原会话非触发通知。不得以 followUp 代替“零推理”，不得由回复设置 `triggerTurn:true`。 |
| 结束、切换或撤权 | 先关闭端口，解绑监听并隔离待提交项；仅 D5 允许有限继续。已交宿主的项不假装撤回，无法核实则 `unknown`。 |

外层队列由 Forge 管理而非读取私有数组；以 `message_end`、会话身份及关联详情对照合法会话记录，事件本身不是模型已读。若宿主不能证明当前还会取队，不把已提交项再走另一条路。安全降级必须有可查原因；正常流式双向主路径不能用通知替代。父端在途工作、等待结果、已有 `forge-wake` 均不被回复替换；没有新的唤醒源或独立预算。普通、组与 swarm 完成通知仍走各自原路径，消息 ID 与其去重键、`resultConsumed`、结果回执、验收、资源和 Goal 进展分离。

### D5. 后台继续是新的受控派发，不是对旧 session 再 prompt

1. 同一前驱的终止、发信恢复与 `Agent(resume)` 共用串行化及持久唯一认领。`stopped`、助手结束或工具返回不够：检查真实停工、持久状态、原会话文件身份/根和完整性、原主控与授权边界。仅普通后台 Agent 可经本通道继续；自然完成须仍有明确继续依据，停止/取消后须有晚于停止的独立可信继续授权，不能用发信参数或消息文本代替。找不到现有授权证据时拒绝并指向原控制流程，不新增批准机制。
2. 默认关闭。仅原信显式 `resume_if_ended=true` 且可证明从未提交，或终态后的新显式请求，允许申请。取消优先于未提交项；未确认停写、错误/未知、内存或缺档、隔离/资源/角色/模型不可复现、计划限制、预算不足均拒绝。工作流终态回原调度器；定时、组和来源不明任务不按普通任务恢复。并发败者指明冲突，不自动改投其他后继。
3. 复用 durable fork、派发策略、真实容量与排队重验，保留原目录/授权约束并新建 ID，关联旧尝试；不在工具里 await 整个子任务。等待准入仍为 `queued`，仅实际启动后标 `resumed_background`。通过受控 custom 首信随新尝试启动，探针优先验证 `nextTurn` + 固定无载荷启动提示，确保预算、熔断、监听和身份绑定仍生效；不得将正文同时写入派发 prompt。旧结果与新结果分别查询，后继照常独立通知。现有前台 resume 依旧前台等待，不改作后台 API。

### D6. 最小持久审计与保守恢复，不宣称端到端 exactly-once

- 在受控 Forge 数据目录复用账本事务与版本保护，增量独立命名空间，记录两端身份、来源、尝试关联、方向、`messageId`、序号、调用键、载荷指纹、引用、阶段、时间、原因和后继映射。唯一键为项目/父会话/运行/方向/可信发送者实例/宿主调用 ID（面板按一次提交分配稳定键）；目标、内容与选项纳入指纹而非唯一键。先验归属，再查重，重放读取已有状态，键冲突拒绝。观察事件不能凭内容自报的 ID 推进状态。
- 同一父子尝试每方向事务分配递增序号，按序串行提交，双向互不阻塞；父队合流不承诺不同子代理之间的业务顺序。每方向每尝试最多 32 条未决，父会话合计最多 256 条，满则 `queue_full`，不丢旧项。过期或重复观测不倒退；遇阻不得越过未确定顺序的前项。使用生命周期、settled 与有界超时探针确定提交观察窗口，超期转待核实并释放内存，不轮询模型。
- 先落 `pending`，后落 `submitting` 再触碰宿主，按证据转 `submitted/observed` 或 `notice`、`cancelled`、`rejected`、`unknown`；持久化失败关闭发送。未知只允许凭匹配证据对账，不重发。排队正文仅留进程内，重启后未提交项可见取消，提交窗口不明者 `unknown`；不跨启动重放。正常会话/工具历史可按宿主策略保存内容，不另存正文副本；消息事件、hook、调试捕获、遥测与错误只给脱敏元数据，禁止凭据入证据。历史缺表、损坏或不可迁移时不得清空原数据或推断新授权。

### D7. 批次 B：固定 `/agent` 命名空间与只读角色快照

**真实 API**：Pi 1.10.0 `extensions/types.d.ts` 的 `registerCommand(name, options)` 提供 `getArgumentCompletions(argumentPrefix)`（同步或异步，只有字符串，无 ctx）及 `handler(args, ctx)`；`ctx.ui.addAutocompleteProvider(factory)` 可包装已有 provider。`interactive-mode.js` 合并原生命令、模板、扩展实际 invocationName 和技能；`pi-tui/dist/autocomplete.js` 的 `CombinedAutocompleteProvider` 在普通 `/` 无空格时查命令，空格后按第一个同名项调用参数补全；强制补全另有文件路径分支。`AutocompleteItem` 只有 value、label、description，没有分组/disabled 字段。`extensions/runner.js` 对重名扩展可分配 `agent:1` 等后缀，不能硬编码序号。

**决定**：只注册一个 `/agent`（现有 `/agents` 仍管理），原生 `/` 菜单显示命令及选择用途，`/agent ` 后动态按来源排序、短标签前置来源，支持名称前缀。无参命令打开分组选择器，完整展示包括 disabled、invalid、shadowed 的只读行及原因；原生补全仅给可选行，避免把无 disabled 能力的项目伪装成禁用。长标签提供完整详情。无匹配、手输裸名或歧义时只筛选/澄清，不模糊派发。冲突时以宿主实际分配且可确认的名称为准，安全可达但无补全时使用无参选择器；不能确定入口只诊断，不覆盖模板或抢注。拒绝按角色逐个注册和包装顶层 `/`：角色增删、加载顺序与快捷键兼容成本高；不改原 provider、文件补全或直接点名路径。

**身份**：当前 `custom-agents.ts` 按全局再可信项目加载到同名覆盖的 Map，不能用其还原副本。按现有加载、校验与生效优先级构建最小只读 `RoleTarget` 投影（来源、准确名称、真实路径/内置标识、内容版本、cwd、trust、会话代次、有效角色摘要），与未来 TUI 共享语义而不调用尚未实现的编辑器。仅在可靠宿主 `ctx.cwd`、`getAgentDir()`、`resolveProjectTrust(ctx)` 下建立受控快照；不可信不枚举项目目录。补全闭包绑定当前会话快照，切换、重载、信任丢失或异步结果过期即失效；无法证明作用域则返回空并提示使用无参入口。候选 value 为可复制的作用域限定安全标识，映射到确切快照项，不含路径或正文；label/description 只展示。无论手输或粘贴都不能构成授权。

**确认和派发**：handler 重新解析当前生效目标，使用原生输入/编辑和显式确认（默认取消），预览角色、来源、模型、有效工具与限制、任务、后台方式。确认绑定会话、快照、任务与单次提交键；调用前及出队时复验，冲突重选。复用 `Agent` 的普通单派校验与 `AgentManager.spawn` 准入（后台、普通来源），不得用合成用户消息或让主模型猜角色，不能仅调 manager 绕过工具权限。显示排队/运行/拒绝、实际 ID 及消息/取结果提示；无 UI、空白、取消、旧确认不提交。发现与选择阶段不触发模型、角色写入或新工作流。

## Risks / Trade-offs

- [Pi 自定义消息转 user、工具执行与入队时序不同] → 先截取离线 provider 的实际输入及事件时序；无法保留来源或主路径无可靠边界时停止修约，不退回裸文本。
- [排队与崩溃窗口不可原子] → 接受未提交正文不跨进程恢复的代价；只承诺有记录、可诊断、不盲重投。空闲通知不保证当场回答。
- [只读/严格工具面没有回复工具] → 明确能力缺失，保留最终结果路径；不得为通信放宽席位。工作流无法独立证明授权时宁可拒绝恢复。
- [旧事件订阅者依赖明文、旧上下文引用检查不可靠] → 更新本仓库消费者、工具说明与兼容测试，披露变化，禁止同时保留明文旁路。

## Migration Plan

1. 用户批准后先执行 tasks 的宿主探针和失败测试；再完成 A 身份、记录、下行、上行、继续与兼容；A 关口通过后进入 B 斜杠发现与确认派发，最终验收前不解锁后续 TUI change。
2. 新记录采用可检测、幂等、先备份后校验的增量策略，旧配置不改。回退时先围栏并停用端口，对账未决及已派发后继，保留审计与原结果，不删除表或自动重放；旧版本无法安全读取时阻止降级，按已验证备份恢复。不得以回退为由重开不安全干预。
3. 验收与工具面基线交接后，`refine-pi-forge-role-config-tui` 仍需单独批准。两边 archive 前人工核查 `pi-execution` 增量及顺序；发布、安装终验、归档、推送分别等待授权。
