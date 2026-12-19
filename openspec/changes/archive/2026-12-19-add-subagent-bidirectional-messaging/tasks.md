# Tasks: add-subagent-bidirectional-messaging

> **优先级**：本 change 先于 `refine-pi-forge-role-config-tui`，不依赖后者。A 双向消息 → A 关口 → B `/agent` 发现与选择 → 最终关口；两批实现、本地验收与工具面及角色身份交接完成后，后者方可另经用户批准开工。Depends on 是文字约束，CLI 不代执行，双方 archive 前人工复核。
> **纪律**：当前仅立约定。用户明确批准本 change 后才能 apply。以下每项行为修改均先核对旧代码、写失败测试或真实探针、记录命中缺口的红灯，再最小实现、同例转绿、跑旧回归，完成一项勾一项并附实测证据。禁止以类型检查、单测或历史截图代替真实终端。任务 0 的探针不引入业务改动。

## 0. 基线与 Pi 1.10.0 宿主探针

- [x] 0.1 核实批准、分支/HEAD、候选版本、Pi 包及实际 CLI、已有变更与回归命令，建立隔离环境和请求计数守卫（保留版本、路径与首次零请求记录，真实用户目录未触碰）
- [x] 0.2 用真实宿主和脚本化离线事件验证不同调用 ctx、sessionId/切换/重载/epoch、子 bind/start、owner 缺失与工具注册（记录对象引用和稳定身份对照、排除表、实际可用和激活工具集）
- [x] 0.3 验证双端 custom 的 steer、followUp、nextTurn、triggerTurn 省略/false/true、流式/空闲、批量工具、等待、settled、压缩/重试/提前结束（留事件顺序、返回类型、宿主历史和离线模型输入，证明来源不丢、无额外真实推理）
- [x] 0.4 验证原 durable fork、内存会话、stop 请求与停工确认、恢复授权来源、角色和隔离继承、容量等待、首信随合法启动进入上下文（记录可恢复与不可恢复对照、无正文双投；不能建立安全依据时停修）
- [x] 0.5 核实原生命令注册、无空格/有空格、强制补全、前缀与替换、无 ctx 回调、重名 invocationName、模板/Skill/文件补全、无 UI、60×24（保留真宿主录屏或按键与列表快照，确认未改写基础 provider）
- [x] 0.6 用现有工具/面板、子会话和离线 provider 建立最小失败复现：同会话新 ctx、pending 静默丢失、无回复端口、旧消息被视为用户、无斜杠角色选择（逐项保留能区分缺功能与环境错误的断言）

## 1. A：协议、归属、持久化

- [x] 1.1 先建双向 schema 与回执失败用例，再实现 D1 校验和兼容摘要（1/200/201、1/20000/20001、补充字符、纯空白、孤立代理项、未知字段、伪造引用和身份均有断言）
- [x] 1.2 建立稳定派发与会话绑定，按收发、出队、查询、清理重验；关闭旧 owner 缺失/引用误判及含消息历史的读取旁路（同会话不同 ctx 成功；并行项目、移交、兄弟、缺 owner、旧 epoch、关停失败且无泄漏）
- [x] 1.3 建立最小持久记录、版本兼容与回退保护（空库、旧库、重复升级、备份/迁移中断、未知版本夹具通过，失败不投递、旧结果和预算不变）
- [x] 1.4 实现事务去重、指纹冲突、两端序号与有界队列（并发相同调用一次、同键异参拒绝、同文独立两次、乱序观测不倒退，32/33 和 256/257 边界不挤掉旧项）
- [x] 1.5 实现 `get_subagent_result` 消息查询与状态对账（与 wait/verbose 互斥，查询不置 consumed、不取消提醒、不生成结果投递凭据，跨会话拒绝与重启只读测试通过）
- [x] 1.6 用故障注入覆盖提交前后崩溃、队列退出、失败写入、迟到观测及超时（pending 可证未发则取消，提交不明保持 unknown，无自动重发或新增推理；记录实际观察窗口依据）

## 2. A：主控下行与子端答复

- [x] 2.1 接入主控发送工具和独立 custom 信封，更新 Agent 提示、主控注册及两处子端排除（离线输入含真实非用户头；命令、伪造批准、模板、Skill、ANSI 与恶意换行均不执行、不扩权）
- [x] 2.2 将旧工具和面板收敛到同一发送路径，移除裸文本双投和吞错 flush（工具和面板 running 成功/初始化 queued/纯等待与终态拒绝，旧两参数文本反馈及 hook 兼容测试通过）
- [x] 2.3 接入子会话绑定、提交、观察与撤销（模拟 queued、running、bind 失败、连续消息、提前结束、取消先赢、提交先赢、清理后迟到，核实次数、次序、拒绝原因和不冒充已读）
- [x] 2.4 建立回复端口及工具面验证，更新子端指令（合格普通及工作流席位有回复；主端、空工具、deny、只读、严格范围、无端口、同名替换不可用，reader 恰为 read，原扩展禁用和会话持久类别不变）
- [x] 2.5 建立父端单提交者和观测关联（两轮问答、主动进度、空闲追加、父工具阻塞、重试或压缩、无资格仅通知、切换失效、未知提交均有离线记录；无伪造唤醒和相互自动应答）
- [x] 2.6 对照普通、组、swarm 结果与通知路径，修正 verbose 来源展示（并发等待、一人/全员取消、200 ms 前后消费、终态和回复交错测试，最终提醒无漏发或重复，回复不结算工作流）
- [x] 2.7 核查事件、hook、日志、调试捕获、遥测及历史导出暴露面（用无敏感信息的唯一标记断言非授权输出不含摘要/正文，未授权历史不泄漏；主开关关闭不注册、不建库）

## 3. A：后台继续与关口

- [x] 3.1 先写恢复竞争与拒绝测试，再把 `Agent(resume)` 和显式发信恢复纳入前驱唯一认领（并发胜者唯一，无重复计账或串投，前台仍等待；停止后缺新授权、未知停工、旧会话丢失均拒绝）
- [x] 3.2 实现普通后台受控 fork、旧新 ID 关联与首信（可恢复完成和已重新授权停工夹具各建一个后继；实际启动前只报 queued，首信一次、旧结果可查、新结果独立、父工具不等终态）
- [x] 3.3 验证恢复与等候期间预算、角色、模型、工具面、工作目录、隔离、资源和授权重验（容量满不超派，变化阻塞不替换；取消排队不复活；工作流、定时与组终态不触发普通恢复）
- [x] 3.4 跑真实 Pi 离线夹具，覆盖消息阶段与崩溃、父子工具面、重复和安全输入、工作流审批/验收/唤醒全链路（留真实宿主事件、脚本化输入与输出、请求计数、0 外部推理，非纯 mock）
- [x] 3.5 按第 6 节完成 Windows Terminal M01–M08 并跑相关无重试测试（真机流式双向、真实授权恢复、隔离、取消与零推理强制项均有通过证据；A 未过不进入 B）

## 4. B：斜杠发现、选择与单次派发

- [x] 4.1 先建角色副本、补全与确认失败夹具：项目/全局/内置同名、disabled/invalid/shadowed、无信任、长名和重名命令（保留缺口断言及目录读写/模型计数）
- [x] 4.2 构建最小只读角色目标投影，复用 cwd/trust、当前解析和有效权限（与真实派发配置逐项对照；无可信项目读取、旧缓存跨会话泄漏或低优先级偷换，角色文件摘要不变）
- [x] 4.3 注册单一 `/agent`，实现动态参数补全、来源限定值和无参分组选择器（可选有效行与只读原因分开，增删刷新、过期异步结果丢弃、重名后缀和空态通过，原 `/agents`、模板、技能与文件补全不回归）
- [x] 4.4 实现键盘选择、任务输入、完整预览、明确确认与取消（60×24、中文长名、Esc、空白、无 UI、伪造值、手输歧义和重复 Enter 覆盖，确认前及取消时零派发/零模型/零角色写入）
- [x] 4.5 复用普通单派与排队重验，确认绑定目标版本、权限、任务、会话和唯一键（直接点名与斜杠同角色/模型/工具面；计划禁止、模型失效、覆盖或信任变更阻断；一确认最多一个后台 ID）
- [x] 4.6 完成 Windows Terminal S01–S04，串起选择、确认、实际派发、双向沟通及最终结果（保留同一 ID、有效角色快照、输入序列、截图与请求数，零推理场景和真实派发分开）

## 5. 最终验证与交接

- [x] 5.1 更新工具/命令使用说明、行为差异与故障处理（核对示例包含旧入口限制、不可达、unknown、后继 ID、禁用和遮蔽、无回复能力、未授权不可恢复，不宣称已读或自动批准）
- [x] 5.2 进入本地验证时先读工作区相应阶段细则；执行 `npm run typecheck`、`npm run build`、`npx --no-install vitest run --retry=0`、另以 `--config tests/forge-tools-vitest.config.ts` 和 `--config tests/workflows/vitest.config.ts` 分别无重试运行、`node --test tests/*.test.mjs`（先核实本地 CLI，逐条记录退出码与数量，不用默认重试掩盖失败）
- [x] 5.3 复跑真实宿主离线与终端关键链路、既有 Agent/Plan/Crew/Swarm/Goal/通知/面板回归，审阅 M01–M08、S01–S04 与每条规格的证据（交付红绿对照，强制项无缺口，其他项按 D6 记账）
- [x] 5.4 运行 `openspec validate add-subagent-bidirectional-messaging --strict`、`openspec validate refine-pi-forge-role-config-tui --strict`、`openspec validate --all`，核对两侧依赖与 delta 无覆盖（均退出 0；归档前另经用户明示再复核实际合并顺序）
  - 归档前复核（2026-12-19）：用户明示归档两项已完成 change；三条 validate 命令均退出 0（6 passed，0 failed）；两侧 delta 仅共同涉及 `pi-execution`，无覆盖冲突，按依赖顺序先归档 `add-subagent-bidirectional-messaging`，再归档 `refine-pi-forge-role-config-tui`。
- [x] 5.5 交接工具面、角色身份、实际验收基线与已知限制，一次性探针归入 `archive/<日期-主题>/`（不含凭据；未改真实用户配置，未自动触发 TUI 开工、发布、官方安装、OpenSpec archive、提交或推送）

## 6. 真实终端验收矩阵

环境：离线层用仓库真实 Pi 1.10.0、脚本化 provider 或直接协议夹具、网络守卫和计数器；终端层用真实 Windows Terminal + Pi 1.10.0 全屏 TUI，记录实际可执行路径、模型与候选包来源。两层各自独立临时 HOME、USERPROFILE、APPDATA、LOCALAPPDATA、agent-dir、session、`PI_FORGE_DATA_DIR` 和测试项目；不读取或修改正式 `~/.pi`。零推理（Z）用无凭据、断网、协议重放/受控测试入口，模型推理请求数须为 0；脚本化 provider 的模拟调用单列，不冒充真实模型或 Z。真实模型（G）仅在获准后单独使用 Group Flash，记录父子实际模型与各自请求数，临时凭据不入库、不归档。拒绝/取消验证比较操作前后增量，不为制造状态越权执行。

| 编号 | 模式与操作 | 必须看到的事实 |
|---|---|---|
| M01 | G 普通后台长任务，父子各自执行多步工具，父连问两次、子回复并继续 | 同一尝试两次关联，父活动运行中看见答复且早于子最终结果；非用户来源、工具结果顺序、最终结果独立 |
| M02 | Z 受控容量等待、初始化与旧工具/面板；G 实际队列转运行 | queued 到可观察投递，原任务不抢位，FIFO、单投，旧入口不恢复 |
| M03 | G 已授权普通完成后显式恢复；Z 停止后有/无新授权、前台竞争与缺档 | 真实新后台 ID、旧结果可查、新通知一次；无授权和未确认停工不启动，前台不变 |
| M04 | Z 并发重放、满队列、取消、停止中、进程中断、重开与旧代次 | 相同键同 ID、冲突拒绝、未知可查、不重复提交、无跨会话投递 |
| M05 | Z 跨项目/会话、禁用、Plan、reader、伪造批准、命令、明文标记 | 归属失败不泄漏；工具集合精确、权限配置未变、无命令执行、审计脱敏 |
| M06 | Z 空闲与暂停重放、G 前台或等待工具阻塞及取消等待 | 子回复不死锁，无单独主模型唤醒，下一合法边界或仅通知可辨，终态消费正确 |
| M07 | G 已授权 Crew 与 Swarm 合格席位各交换消息；Z 终态续跑拒绝 | 波次、依赖、预算、冲突保护和验收不被消息改变，不新增补位/返工或重复 wake |
| M08 | Z 完成提醒时间窗、组通知、verbose、重复观察、压缩/重试、回执查询 | 进度与结果去重键独立，取消和并发消费无漏发，历史来源可辨，查询零推理 |
| S01 | Z `/`、`/agent `、前缀与无参浏览，三来源同名和禁用覆盖 | 可选项分来源；选择器保留双副本及原因，无逐角色顶层命令，无错误回退 |
| S02 | Z 切换信任/cwd、增删和刷新、同名扩展/模板/技能、长名与 60×24 | 旧快照不串用，不可信项目未读取，可见真实入口或明确冲突，普通补全可用 |
| S03 | Z 在选择、输入、确认分别 Esc，空白、过期确认、无 UI 和计划拒绝 | 不派发、不写角色、不请求模型、不把命令当聊天；出队漂移夹具另验 |
| S04 | G 选择并确认一次，重复 Enter，凭返回 ID 发信、收回复、取结果 | 正确角色与模型、一个普通后台请求、无工作流扇出；直接点名、`/agents` 与 `/forge-pool` 不回归 |

## 7. 需求追踪、留证与停止条件

| `pi-execution` 新要求 | 决策 | 任务 | 终端 |
|---|---|---|---|
| 父子消息协议与兼容入口 | D1 | 1.1、1.5、2.1–2.2 | M01、M02、M08 |
| 父子路由和不可转授的权限 | D2、D3 | 0.2、1.2、2.1、2.4、2.7 | M04、M05、M07 |
| 主控消息分级投递与终止竞争 | D4 | 0.3、2.2–2.3、3.3 | M01、M02、M04 |
| 可审查的后台消息续跑 | D5 | 0.4、3.1–3.3 | M03、M04、M07 |
| 运行中答复与协调者呈现 | D3、D4 | 0.3、2.4–2.6 | M01、M06–M08 |
| 双向消息可追踪性与故障隔离 | D6 | 1.3–1.6、2.7 | M04、M05、M08 |
| 斜杠发现与精确选择子代理 | D7 | 0.5、4.1–4.4 | S01–S03 |
| 斜杠选定角色后单次派发 | D7、D2 | 4.4–4.6 | S03、S04 |

每项勾选时追加：`任务/场景 | 分支/HEAD/构建/Pi/环境 | 测试名或可重跑命令+退出码 | 操作/预期/实际/红→绿 | 脱敏父子/尝试/消息/序号与事件时线 | 推理计数/模型/磁盘前后摘要 | 截图或日志位置 | 复验/阻塞/下一步`。脱敏后仍能核对同一因果链；未完成保留进度和原始失败，不提前勾选。

**已留证（批次 A 实现与本地验证，2026-12-18，分支 feat/unify-forge-workflow-execution @ dc791dd，工作树未提交）**：

- 0.1/0.3 | Pi 1.10.0 真实宿主（本机 `~/.pi/agent/bin/pi.cmd`）+ 脚本化探针扩展 | `archive/2026-12-18-probes/host-probe.mjs`（exit 0）、`pre-nextturn.json`、`pre-steer.json` | 操作：RPC 会话内以探针工具依次 `deliverAs: steer / followUp / nextTurn` 与 triggerTurn 省略值；预期：custom 消息按语义排队/入上下文且事件顺序可辨；实际：probe_emit 返回 `emitted`，`model_input` 捕获显示 steer 在下一轮转边界并入（count 递增、来源保留），ctxKeys 含 ui/sessionManager/isIdle 等 | 无推理：全部 usage totalTokens=0 | 日志：`archive/2026-12-18-probes/*.json` | 下一步：0.5/0.6 留痕后进 M 关口
- 0.2/0.4 | 同上宿主 + 隔离 HOME/PI_FORGE_DATA_DIR（`tests/offline/hardened-env.mjs` 白名单 env）| 源码核对 Pi 1.10.0 `createAgentSession`/steeringQueue/`SessionManager.forkFrom` + e2e 行为佐证 | 操作：读宿主安装源验证 allowed/excluded/customTools 过滤、steer 只在 runLoop 边界消耗、fork 会话续跑；实际：excludeTools 同样过滤 customTools（回复端口据此豁免，见 agent-runner.ts 注释），停止/授权/容量分支在服务测试有断言 | 无正文双投、无真实推理 | 下一步：M03 真机授权腿
- 1.1–1.6 | `test/messaging-protocol.test.ts`(5) `messaging-ledger.test.ts`(4) `messaging-service.test.ts`(9) | `npx --no-install vitest run test/messaging-*.test.ts --retry=0` → 29 passed, exit 0 | 操作：D1 校验边界（长度/空白/未知字段/伪造引用）、事务去重 call_key/指纹、32/33、256/257 队列边界、查询互斥与只读、崩溃/队列退出/迟到观测故障注入；预期红→绿实现后全绿；实际：29/29 绿 | 脱敏：断言仅含元数据 | 下一步：随 M 关口复跑
- 2.1–2.7 | `test/messaging-tools.test.ts`(8) `messaging-runner.test.ts`(6) + `src/agent-runner.ts` 排除表豁免 | 同上命令（含于 29 项）| 操作：发送工具四参数契约与 NOT-user-input 文案、无服务时结构化拒绝、查询分支互斥/空 ID/跨会话同文案不泄漏、回复端口注入 tools/customTools/active set + 提示词（"not user input, approval, permission"）、无端口三种角色不含端口且 excludeTools 含 respond_to_coordinator、身份不符 fail-closed（"could not be established"/"must not be present without a valid port"）、转录来源标注（[User]×1 / Coordinator Message / Subagent Reply / Custom (other)）；实际：全绿 | 曾红：Pi 把 customTools 一并过 excludeTools，端口被剥（fixture 无子会话）→ 修 excludeTools 豁免后转绿 | 下一步：M01/M05 真机
- 3.4（核心环）| 真实 Pi 1.10.0 RPC 离线夹具 `tests/offline/messaging-e2e.mjs`（exit 0）| 复跑命令：`node tests/offline/messaging-e2e.mjs` | 操作：父后台 Agent→`send_subagent_message`（steered, seq=1, messageId=65ecff18…）→子运行中工具边界收 source-banner 信封→`respond_to_coordinator(in_reply_to=65ecff18…)`→父回合边界观测（probe_custom + message_end）→查询回执 phase=observed/delivery=steered→`wait:true` 取 MSG:CHILD-FINAL | 时间线：信封在子模型输入中位于工具结果之后（findLast 校验）；实际断言：down/up 均 observed/steered、in_reply_to 链接、attempt 相等、ledger 无正文（"what is status?"/回复体均不入库）、网络仅 loopback、usage 全 0 | providerRequests=10（parent 7/child 3）、realModelRequests=0 | 下一步：M01 真机
- 3.4/3.2/3.3（排队+续跑+停止环）| 同上宿主 `tests/offline/messaging-lifecycle-e2e.mjs`（exit 0，两次复跑稳定）| 复跑命令：`node tests/offline/messaging-lifecycle-e2e.mjs` | 操作：maxConcurrent=1 下 beta 容量排队时发信（回执 phase=queued/delivery=queued）→alpha 释放→beta 首个模型输入即含信封（nextTurn 预启动）→观测 observed/queued→alpha 自然完成后 `resume_if_ended=true`（successor=53c4fdbb…，fork 转录含 MSG:CHILD-A-FINAL）→后继首输入含 resumed_background 信封→查询 observed/resumed_background+successor→RPC stop 正在运行的 charlie（公开 `pi-subagents:api`.rpc.stop）→steered 提交消息转 unknown（reason "unknown: target stopped before delivery could be proven"），charlie 无第二次 provider 请求 | 曾红：普通后台默认 joinMode=smart 被判工作流终态拒绝恢复 → `subagents.json` 显式 `defaultJoinMode: async`（普通单派语义）后转绿；发送早于子会话 start 落 queued 路径 → fixture 等待 LIFE:C0 后再发 | ledger 三行 down：observed/queued、observed/resumed_background(+successor)、unknown；无 up 行；无正文入库 | providerRequests=18（parent 14/child 4）、realModelRequests=0、outboundNonLoopback=0 | 下一步：M03 停止后授权腿真机
- 0.5（原生命令面）| Pi 1.10.0 真实宿主，RPC + 管道 TUI 双腿探针 `archive/2026-12-18-probes/host-probe-commands.mjs`（exit 0，断言全过）| 复跑命令：`node archive/2026-12-18-probes/host-probe-commands.mjs`；留证：`archive/2026-12-18-probes/evidence/host-probe-commands-result.json` | 操作：RPC `get_commands` 列出 `probe-with-space/probe-no-space/probe-dup:1/probe-dup:2[extension]`、`probe-template[prompt]`（模板目录为 `<agentDir>/prompts`，非 prompt-templates）、`skill:probe-skill[skill]`；TUI（120×40 管道 + xterm headless）键入 `/probe` 弹出列表含全部四条扩展命令 + 模板 + Skill；`/probe-with-space al` + Tab 强制补全→`completion_call{prefix:"al", ctx:undefined, hasSecondArg:false}` 单参数无 ctx 契约，替换后 handler 收到 `args:"alpha"`；`/probe-no-space` handler 收 `args:""`；跨扩展重名 `/probe-dup:2` 按后缀名执行（裸名 `/probe-dup` 不匹配任何 invocationName、落为普通 prompt——宿主派发按 getCommand(invocationName) 精确匹配）| 实际：`nativeCommandsUntouched` 记录原生 provider/UI/cwd 未被改写；模板命令去重为先到先得 + collision 诊断 | 无推理：usage 全 0，`outboundNonLoopback=0` | 下一步：B 批次 4.3 依此注册单一 `/agent`
- 0.6（最小失败复现）| 同上双腿探针 + `messaging-e2e.mjs`/`messaging-lifecycle-e2e.mjs` 红灯记录 | 0.6 断言：RPC 与 TUI 两腿 `agentSlashCommandAbsent=true`、`screenShowsAgentCommand=false`（get_commands 与弹出列表均无 `/agent` 角色发现/选择入口——批次 B 缺口本证）；无回复端口/旧消息被视为用户/pending 静默丢失等缺口已由 1.x/2.x 失败测试先行固化（见 1.1–2.5 红→绿行）| 缺功能与环境错误可区分：探针在同宿主同会话中成功执行其余命令，仅 `/agent` 缺失 | 下一步：4.1 起补 B 批次
- M01（G 真机流式双向）| Windows Terminal pid 22916 + Pi 1.10.0 全屏 TUI + magpie/group/flash，隔离 HOME/PI_FORGE_DATA_DIR（`pi-forge-mgate-20261218-150203`），单安装源 npm:pi-forge-harness@0.1.1 + 工作树 dist 覆盖 | 留证：`archive/2026-12-18-mgate/screenshots/m01-runD-reply-banner.png`、`archive/2026-12-18-mgate/m01-m02-ledger-evidence.json` | 操作：后台派 m01-worker（无 `tools:` 字段→回复端口合格），父连问两次，子 `respond_to_coordinator` 答复后继续工作直至独立终态 | 实际：同一尝试两次关联（down seq1/2 observed/steered，up seq1/2 `in_reply_to` 精确对应 edce2f11→0d112245、27762106→2d5d2509）；父 TUI 紫色 source-banner 信封在子终态前可见；信封头部 NOT USER INPUT 标注、工具结果顺序正常、子 final 独立（16 tools 18.1s）；ledger 仅元数据无正文 | 模型：magpie/group/flash 真实推理（父子各自计数在转录）| 下一步：M02 队列腿
- M02（Z 队列+G 队列转运行）| 同上环境 | 留证：`m02-three-dispatched.png`、`m02-queue-state.png`、`m02-queued-receipt.png`、`m01-m02-ledger-evidence.json`（含 delta_up_analysis 七步定性）| 操作：默认 maxConcurrent=3 三派全 DONE→改 `subagents.json` maxConcurrent=1：alpha2 运行中 beta2 排队→beta2 FIFO 转运行（无抢位）→beta2 运行中派 delta（排队）→对 delta 发 down 信→delta 启动即收信并答复 | 实际：queued→可观察投递成立（beta2 首输入含信封）、FIFO 单投、原任务不抢位；delta down e3d9ac1a `observed/steered`（发送时 beta2 已完成→实际走 steer，子转录 line 11 信封）；delta up e13e22a3 `in_reply_to` 链接正确、父 TUI 已展示（07:16:17.876Z append，早于子 finalize 07:16:23.727Z），但 ledger 终态 `unknown/queued`（reason "unknown: target ended before delivery could be proven"）| 定性：父空闲 append 用 `triggerTurn:false`（service.ts:730-734）→无活动 run 则宿主不触发 message_end→observeParentMessage 不运行（extension-main.ts:987 只挂 message_end）；子 finalize 将 submitted 转 unknown（service.ts:429-433）；恢复探针回合（cacheRead 18048 证明信封已在父上下文）后 ledger 仍 unknown——历史重放不触发 message_end，`unknown→observed` 边（ledger.ts:818）对 idle-append 场景无后续触发路径 | 判定：D6 文档语义（不能证明投递→保留可核实状态不盲目重试；回执 nextAction "verify delivery via query; do not assume delivery or resend automatically"），非缺陷；已知限制：idle-append 且子先终态后，回执停留 unknown，即使 TUI 已展示 | 下一步：M03 恢复授权腿
- M03（G 已授权普通完成后显式恢复）| 同上环境 | 留证：`archive/2026-12-18-mgate/screenshots/m03-resume-mid.png`、`archive/2026-12-18-mgate/m03-resume-g-leg-evidence.json` | 操作：派 m01-worker "M03 resume probe"（async）→wait 取 M03-ORIGINAL-TASK（证完成态可查）→对同一 agent_id `resume_if_ended=true` 发新任务 | 实际：原 agent eecd66c3-7c65-434 恢复前 completed；回执 `status=accepted, phase=observed, delivery=resumed_background, successor=632e165a-5dfb-4ae`（reason "queued: waiting for successor admission"）；后继真新后台 ID 独立完成 M03-RESUMED-MARK（2 tools 849 tok 3.2s，独立子转录 2026-12-18T07-25-38-965Z_01a2880a…）；完成通知恰一次（07:25:47.149Z subagent-notification task-id=632e165a）；父转录 forge-wake=0（无单独主模型唤醒）；ledger down 行 `observed/resumed_background` 带 successor_agent_id | 模型：Group Flash 真实推理 | 下一步：M03 Z 腿（无授权/停工不启动）+ M04
- M03 Z（无授权/停工不启动）| Windows Terminal pid 22916 + Pi 1.10.0 全屏 TUI + Group Flash，`pi-forge-mgate-20261218-150203` | 留证：`archive/2026-12-18-mgate/screenshots/m03z-no-resume.png`、`archive/2026-12-18-mgate/m03z-no-resume-evidence.json` | 操作：派 m01-worker echo M03Z-STEP-1→wait 得 completed→对同一 agent 不带 `resume_if_ended` 发信 | 实际：completed 前结果 M03Z-STEP-1；发信被拒 `status=rejected, phase=none, reason=Agent is not running (status: completed); set resume_if_ended=true ...`；该 agent ledger 行 0 条、未起新后台 ID、前台协调者未变（停工后无新授权拒绝由服务测试 r-stopped 覆盖）| 模型：Group Flash 真实推理 | 下一步：M04
- M04（Z 并发重放与终态可查）| 同上环境（工作树 dist 覆盖）| 留证：`archive/2026-12-18-mgate/screenshots/m04-replay.png`、`archive/2026-12-18-mgate/m04-replay-evidence.json`；单测 `test/messaging-ledger.test.ts`(4)/`test/messaging-service.test.ts`(6) | 操作：运行中子 `5c7dac23…` 连发两条同文 `send_subagent_message` | 实际：同文独立两次各有 ID/递增序号（8a03155c seq1、5d2b9098 seq2），子均答复且 `in_reply_to` 精确对应（5c84deba→8a03155c、4a68400d→5d2b9098），迟到观测不回退；同键同参去重/同键异参拒、32/33 与 256/257、停止/重启未知可查、崩溃注入由 1.4/1.6 单测断言（同命令 29 passed）| 模型：Group Flash 真实推理 | 下一步：M05
- M05（Z 隔离、工具面、审计脱敏）| 同上环境 | 留证：`archive/2026-12-18-mgate/screenshots/m05-isolation.png`、`archive/2026-12-18-mgate/m05-isolation-evidence.json`；单测 `test/messaging-tools.test.ts`(8)/`test/messaging-runner.test.ts`(6)/`test/messaging-service.test.ts` | 操作：真子尝试伪造发信→查不存在 ID→看角色工具面；交叉项目/会话、Plan、reader、禁用覆盖由单测夹具 | 实际：子工具集无 `send_subagent_message`（子原话 "not available in my toolset"），回复端口 `respond_to_coordinator` 可用（up 807a0aaf observed，body PORT-OK）；查询不存在 ID 返回 `Agent not found: ... It may have been cleaned up.` 与其他会话缺失同文案；面板只显示角色 2 工具；单测断言伪造批准/模板/命令/ANSI 不入上下文、事件仅元数据无正文、跨会话查询 undefined | 模型：Group Flash 真实推理 | 下一步：M06
- M06（G 等待工具阻塞期间子回复）| 同上环境 | 留证：`archive/2026-12-18-mgate/screenshots/m06-busy-reply.png`、`archive/2026-12-18-mgate/m06-busy-reply-evidence.json`；单测 `test/messaging-service.test.ts` 父空闲 append/notice/in_reply_to 断言 | 操作：协调者调用阻塞 `get_subagent_result(wait)` 时子 0d96a24… 回 M06-BUSY-R1 | 实际：等待正常返回无死锁；紫色 NOT USER INPUT 信封 `d5fd187f…`（direction=subagent_to_coordinator, summary "M06 busy reply"）在工具返回后下一合法边界注入（ledger `observed/steered`）；无单独主模型唤醒/无轮询；并发等待、一人/全员取消、200ms 前后消费由 `test/tools-get-result.test.ts` 两 waiter 取消恰一次 nudge 用例断言 | 模型：Group Flash 真实推理 | 下一步：M07
- M07（G Crew/Swarm 席位双向；Z 工作流终态续跑拒绝）| 新隔离环境 `pi-forge-mgate2-20261218-1610`（Windows Terminal 窗口 3545478 + Pi 1.10.0 全屏 TUI + magpie/group/flash，`subagents.json {maxConcurrent:1, defaultJoinMode:async}`）| 留证：`archive/2026-12-18-mgate/m07-crew-swarm-evidence.json`；截图 `m07c-crew-dialog.png`、`m07c-crew-ping.png`、`m07c-crew-resume-rejected.png`、`m07d-swarm2-dialog.png`、`m07d-swarm-ack.png`、`m07d-swarm-resume-rejected.png` | 操作：可信确认 `crew_begin m07crew`→波次派 m01-worker（alpha）运行中 down ping→子 ack；可信确认 `swarm_begin m07swarm2` 席位 1→s1 运行中 down ping→子 ack；对两终态尝试 `resume_if_ended=true` | 实际：crew down 4ad2e1d6 `observed/steered`、up 5dca47de(seq1) 与 cf7fe6ef(seq2,in_reply_to=4ad2e1d6) 均 TUI 紫色横幅可见；swarm down d665c232 `observed/steered`、up 8bf16df4(seq1) 与 bf2e3837(seq2,in_reply_to=d665c232) TUI 可见；两工作流任务状态仅 reported、attempts 各 1 条、ownedChildren 空、wave/预算/冲突保护未变（无补位/返工/新 wake）；up 行终态 unknown/queued（同 M02 idle-append D6 语义）；Z 续跑两条均被拒 `reason=only ordinary background Agent attempts may be continued through messaging` 且无消息行 | 旁证：`confirmBegin` 后 dispatch 等下次 settle/reconcile 触发；m07swarm 首次 s1 与先前 crew 未确认停工 attempt 同工作区 unknown-write 撞预存 resource conflict，经可信 `/forge recovery writer ff70efcb…` 确认 stopped=1（未自动 accept/redispatch）后 m07swarm2 正常 | 模型：Group Flash 真实推理 | 下一步：M08
- M08（Z 完成提醒时间窗、组通知、verbose、重复观察、压缩/重试、回执查询）| 真实 Pi 1.10.0 + 脚本化离线 provider（loopback 网络守卫）+ 隔离 HOME；工作树 dist 覆盖 | 留证：`archive/2026-12-18-mgate/m08-zero-inference-evidence.json`；复跑命令与退出码：`npx --no-install vitest run test/messaging-{protocol,ledger,service,tools,runner}.test.ts --retry=0` → 5 files/29 passed exit 0；加 `test/tools-get-result.test.ts test/batch-orchestrator.test.ts test/group-join.test.ts` → 8 files/92 passed exit 0；`node tests/offline/compact-wake.mjs` exit 0；`node tests/offline/retry-wake.mjs` exit 0；`node tests/offline/messaging-e2e.mjs` exit 0；`node tests/offline/messaging-lifecycle-e2e.mjs` exit 0；`node tests/offline/wake-race.mjs` exit 0（queued-user + abort-delayed-worker 两场景 passed）| 操作/实际：压缩/重试唤醒 receipt consumed=1、wakes 全 settled、realInference=0；并发 waiter 全取消恰恢复一次终态 nudge、batch debounce 200ms 窗内合并 flush、组/部分 swarm missingMembers 通知正确；verbose 读回带来源标注会话，转录 [User]/Coordinator Message/Subagent Reply/Custom(other) 可辨；重复手递 message_end 不回退 phase（ledger 单调）、迟到 receipt 在父 abort 后 consumed=0 且 pending 不唤醒、queued-user 输入不丢；messaging-e2e/lifecycle providerRequests=10/18 全为脚本化、realModelRequests=0、outboundNonLoopback=0，message_id 查询只读不置 consumed/不取消提醒/不生成结果凭据且与 wait/verbose 互斥 | 模型：脚本化 provider（Z），真实模型推理 0 | 下一步：A 关口完成，进 B
- 4.1–4.5（夹具、只读快照、单一 `/agent`、确认与派发重验）| 分支 feat/unify-forge-workflow-execution @ dc791dd（工作树未提交），Pi 1.10.0 真实宿主 + 脚本化 provider，隔离 HOME/PI_FORGE_DATA_DIR/agent-dir/session | `npx --no-install vitest run test/slash-agent.test.ts --retry=0` → 1 file/13 passed exit 0（含预览/选择器/禁用/无效/遮蔽/无信任/长名/过期异步/漂移/重复 Enter/preStartCheck）；`test/stage3-queue-role.test.ts` 出队漂移用例随 5.2 复跑 | 操作/预期/实际：4.1 夹具覆盖项目/全局/内置同名、disabled/invalid/shadowed、无信任、长中文名与重名模板/技能；4.2 `buildRoleTargetSnapshot` 只读投影对照真实解析，摘要/路径/正文不入补全值；4.3 只注册单一 `agent` 命令且 `/agents` 仍打开管理菜单、模板 `/twin`+`/skill:twin` 共存（`s02-conflict-*`），模板 `/agent` 同显于补全而扩展入口仍可达（`s02-conflict-agent-menu/enter`），无逐角色顶层命令；4.4 `/agent` 选择器全副本+只读原因、60×24 中文长名换行完整、Esc/禁用/伪造/手输裸名均不派发（`s01-selector*`、`s02-60x24-*`、`s02-selector-disabled-blocked`、`s03-preview-confirm-cancel`、`s03-cancelled`）；4.5 预览列角色/来源/模型/权限/任务/后台模式/会话，确认前零请求、确认后仅 1 次普通后台单派（`batch-b-evidence.json`）| 无推理 Z 真机：`archive/2026-12-18-sgate/screenshots/s03-zero-request-cancel.png` + 独立计数 provider 日志 0 请求 0 会话/尝试/角色写入；随后确认派发 `s03-dispatched.png`/`s03-dispatch-completed.png` 请求数=1、attempts=1、流式 ZCOUNT_OK | 红→绿：先建测试失败夹具再实现转绿；曾因校验用注册表而非快照副本导致测试无派发，改为快照 copy 配置后绿 | 下一步：5.1–5.5
- 4.6（Windows Terminal S01–S04 串起）| Z 离线隔离环境 `pi-forge-sgate-20261218-08192-z`/`pi-forge-sgate-count-z`/`pi-forge-sgate-conflict`/`pi-forge-sgate-untrust` + 60×24 窗；G 真机 `pi-forge-sgate-g3`（Windows Terminal hwnd 858480，Pi 1.10.0，magpie/group/flash）| 留证：`archive/2026-12-18-sgate/batch-b-evidence.json` 与 37 张 `screenshots/`（含 `s01-*`、`s02-*`、`s03-*`、`s04-*`）| 操作：G `/agent s`→Tab 输入来源限定 id `global:s-worker@450eb4c6d23a`→任务输入→预览（Global s-worker、model magpie/group/flash、thinking low、后台单派）→Down Enter 连按两次；凭返回 ID `293152cb-5e93-427` 用 `send_subagent_message` 发信→子 `respond_to_coordinator` 以 `in_reply_to=91548fbb-d13e-4ff8-b8b2-35531e8711c9` 回复→父 TUI 紫色横幅显示 reply `497ca242-19e6-464d-a687-701de9eff226`→主模型 `get_subagent_result(agent_id)` 得 completed/executed 正文含 s04-worker-done | 实际：down 行 `observed/steered` seq1，up 行 `in_reply_to` 精确对应（phase unknown/queued 为已知 idle-append D6 语义，父已展示且查询可取）；ledger runs=1/attempts=1/request_intents=1/workflows=0/tasks=1/messages=2，确认一次双 Enter 仅 1 个后台 ID/1 普通后台代理 | 模型：Group Flash 真实推理（`s04-dispatch.png`、`s04-after-worker-reply.png`、`s04-get-result.png`）；Z 场景零真实推理 | 回归：`/agents` 菜单可见（`s04-agents-command-regression.png`）、`/forge-pool` 在原生命令补全可见（`s04-forge-pool-regression.png`）、直接点名 `/agent <scopedId>` 已走通；S01–S04 完成，进入 5.x | 下一步：5.1–5.5 最终验证
- 5.1/5.2/5.3/5.5（最终验证）| 分支 feat/unify-forge-workflow-execution @ dc791dd，工作树未提交，Pi 1.10.0 真实宿主/SDK，全部隔离 HOME/PI_FORGE_DATA_DIR、loopback 守卫 | 留证：`archive/2026-12-18-sgate/final-verification-evidence.json`；5.1 `README.md` 已列 `/agent`、消息/回复端口/回执和后继语义；5.2 `npm run typecheck` exit 0、`npm run build` exit 0、`npx --no-install vitest run --retry=0` exit 0（129 files / 2007 passed / 6 skipped / 2013 total）、`--config tests/forge-tools-vitest.config.ts` exit 0（2 files / 21 passed）、`--config tests/workflows/vitest.config.ts` exit 0（3 files / 53 passed）、`node --test tests/*.test.mjs` exit 0（106 pass / 0 fail）；首跑 4 个旧测试断言因新增 lifecycle handler 失败（test/index 计数与 .at(-1) widget handler、session_before_switch 计数、print-mode 单 handler mock），按多 handler 语义硬化并保留非破坏性后转绿 | 5.3 复跑：`messaging-e2e` exit 0（providerRequests=10, parent 7/child 3, realModelRequests=0; down/up observed/steered）、`messaging-lifecycle-e2e` exit 0（18, 14/4, queued→observed/resumed_background successor, stop unknown, realModelRequests=0）、`compact-wake`/`retry-wake`/`wake-race` exit 0（全 settled，realInference=0）、`tui-agents`/`tui-agents-dashboard` exit 0（0/12 provider 调用，原面板/向导/对话/steer/cancel 回归）、`u03-panel-consistency` exit 0（修复 fixture 未关闭 loopback server 的挂起后），`plan-rpc`/`goal-rpc`/`swarm-rpc`/`swarm-rpc --crew` exit 0、`wake-batches`/`wake-ledger` exit 0；强制 M01–M08与 S01–S04 证据齐备、83 个归档证据文件/9 JSON 可解析/凭据扫描干净；红→绿：回复端口 excludeTools 豁免、普通 async join 续跑、最终 4 个测试断言均复跑转绿；D6 仅保留 idle coordinator append 回复可停留 `unknown/queued`（TUI 已显示且查询可取，不重发），README 与任务留痕已披露 | 5.4：两个目标 change `--strict` 均 exit 0；`openspec validate --all` exit 1，仅因 17:02 外部并发创建的空未跟踪 change `add-todo-list` 无 delta（未触碰，待其所有者补齐/删除后复跑）| 5.5：`scripts/probes`→`archive/2026-12-18-probes`（tasks 引用已更新），根目录 stray 启动脚本移入同归档，探针临时目录/孤儿探针进程已清净；无凭据入库，未改真实用户配置，未自动触发 TUI 开工/发布/官方安装/archive/commit/push
- 复跑口径：两个消息夹具与 wake 夹具均以 `--offline` + 网络守卫（仅 127.0.0.1 夹具端口）+ 独立 HOME/USERPROFILE/APPDATA/LOCALAPPDATA/PI_CODING_AGENT_DIR/PI_FORGE_DATA_DIR 运行，正式 `~/.pi` 未触碰；`checkVersions` 断言 hostVersion=localSdkVersion=1.10.0。主开关 `PI_FORGE_ENABLED=0` 不注册不建库（src/index.ts 单测覆盖）。0.5/0.6 已留证；M01–M08 与 S01–S04 全部完成（G 腿用 Group Flash，Z 腿零真实推理），3.5/4.1–4.6 勾选；A/B 关口通过，进入最终验证。

**必须停下修约并重新取得用户决定**：主路径无法在真实宿主安全呈现，须把代理输入冒充用户或依赖私有补丁；需扩展信任、授权、只读工具上限或更改工作流/唤醒/审批语义；无法证明唯一恢复与停工、必须迁移用户配置或更换存储平台；必须靠未来 TUI、逐角色顶层命令或静默改选副本才能派发；需触碰真实安装、凭据或超出隔离范围。常规测试失败先返工，未经修约不弱化断言。

**收尾**：强制项包括真实流式双向、受控后台继续、真实斜杠选择到派发、零推理、身份隔离、审批与停工保护、不重投不串投。不能用 D6 替代强制项。其他确实不可达的腿按工作区 D6 留 `缺什么/原因/影响/责任人/确切补跑方法和时点/上轮同项核查`，不连续两轮挂同一账；不得把未跑写成通过。此处仅定义实现与本地验收关口，不等同发布和用户重启终验闭环。
