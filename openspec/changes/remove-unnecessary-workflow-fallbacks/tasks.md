## 0. 普通协作先脱离专属调度，再验证 Pi Web 全程

按下列顺序实施。每项记录入口、观察结果和证据位置；编号对应设计中的旧版审查项，删除前置后验证替代路径，仍可调用的旧路径单独保留回归。独立 P0 可以并行修复。

- [x] 0.1 从两份 Skill、恢复提示、Agent、旧 begin/close、通用操作、派遣与回执追到实际调用。对照设计表逐项记录普通必需、仅受管兼容、移除重复声明或证伪及依据，先跑无 Plan、无图、无专属工具的失败对照。不得以新包装器代替删除前置。
  - 补跑正式 0.12.1 真实 Pi RPC 脚本对照：仅三个通用工具时旧 Skill 仍指向不可用的 crew_begin/swarm_begin；强制普通 Agent 派遣和取回 worker-proof 均成功，workflows=0，accepted_by_run=null。失败点是指引和工作归属，不是普通派遣能力。
  - 0.12.1 两份 Skill 把专属启动作为入口，隐藏旧名且无图时旧 begin 不能提交。现 Skill → tools/agent.ts → agent-manager → subagents:record；普通仅需 Agent/结果/通信，旧 begin/close 和 run_start/run_verify 仅结构化路径，未再平铺。orchestration-dispatch 固定 single，未改不可达 fan-out。
- [x] 0.2 重写 Crew/Swarm Skill 和相关说明，普通任务由主代理直接调 Agent、取结果、通信和调整，移除专属实例、首批图、wave、审批令牌和关闭调用前置。核对用户指定与自主分工、仅命令偏好、草稿与执行，普通派遣不暗建受管运行。
  - 真实 Pi Web 及 archive/2027-01-01-ordinary-rpc 无 Plan 样本：主模型逐个 Agent 派遣，未建受管运行；只有明确方法计入 cooperation。仅命令、草稿与无标签续派见 workflow-entry-turn 及 orchestration-dispatch-integration。
- [x] 0.3 真实派遣验证两席快 A 慢 B、独立 C、依赖 D、撤下 E 和必要返工。Crew 收齐本波反馈再决策，Swarm 在 B 仍运行时派 C；核对模型调用和 Worker 回执顺序，不能靠拒绝、强制串行或后台自动派发过关。
  - archive/2027-01-01-ordinary-rpc/{crew,swarm}-depends-b-summary.json：真实 Pi RPC、真实模型，仅 Agent/结果/消息，无 Plan/专属工具，双席各 5 个 Worker 含 A2 返工，E 撤下，零确认。Crew A/B 11.619/40.701s 完成，A2/C 49.094/49.607s 启动，D 54.661s；Swarm A 11.202s 完成，C 13.423–14.954s，A2 20.473–21.868s，B 44.646s 完成，D 46.776s 才启动。D 均取得 B 的 341425943。
- [x] 0.4 复用实际派遣关联与工作记录，联测同会话普通、指定 Crew/Swarm、Dynamic、Goal，验证上限、权限、暂停/取消、切换方式、迟报、防重、未知工作总量与无关 Worker 隔离。无专属运行也能查看、通信和干预。
  - 独立二次复核：同轮 Crew A + 普通 B 的不同依据按各自工作关联，不要求两种关键词出现。单一工作只改标签仍继承，未给依据仍按当前工作。最终归属组 92/92，构建产物 same-session 与 cancel 复验通过。
  - 独立复核后，明确两种方法、不同 work_basis 同轮按各自类别和 ID 派遣；非逐字英文摘要可用，同一工作改标签不换席位。入口、派遣和状态 4 文件 91/91。
  - archive/2027-01-01-ordinary-rpc/same-session-results.json：真实 Pi 1.10 脚本 RPC 同一 session/run 顺次联测。普通、Crew、Swarm 各一人，Dynamic 三阶段均按 dynamic 计；共 6 个模型 Worker 和 1 次固定检查。Goal complete、Dynamic completed，Goal 未重复占位，前三条均有回执且未伪造自动验收。
  - orchestration-dispatch-integration 23/23：同会话普通、Crew、Swarm 同时在途，拒绝和派遣限额不增加 Worker，原排队工作继续完成；另见 cancel-results.json 的迟报与不唤醒对照。
- [x] 0.5 以实际模型输入验证三次压缩、重启、切换工作、改约、结束和新会话重选。核对方法、具体指引、停点和未结工作，确认无串用、重派、历史授权转移或额外提醒请求。
  - manual-held.mjs 真实 Pi 手动压缩：修前取消时已完成 Worker 仍 0 通知；修复后 Crew、Swarm 成功均 1 通知 1 唤醒，取消均 1 通知 0 唤醒。
  - 升级 archive/2027-01-01-ordinary-rpc/compact.mjs：真实 Pi 和一个真实 Worker，loopback 响应，三次压缩共 14 主请求 + 6 摘要，切换、重开、改约和结束对照；另由 Pi Web 新会话读旧 launch 未接管。
  - 早期合成回执对照：Pi SDK 离线 provider 实际捕获 19 个请求（13 主请求、6 摘要），覆盖三次压缩、重开、切换、改约、结束、新会话。
- [x] 0.6 单独回归旧受管运行恢复和控制、显式结构化操作、模板复用、Goal 独立监督与 Dynamic 内部分波及滚动调度。验证普通路径不触发旧调度，旧运行不双派，程序预算、暂停和恢复不退化。
  - tests/offline/stage2-recovery.mjs：真实 Pi 1.10 RPC 恢复既有受管任务，一次派遣一次回执，重启无新请求，交接后仅目标可验收。goal-rpc 正常完成与漂移暂停，Dynamic mixed/paused-restart/same-process 通过，独立报告和模板测试另见 2.5、2.6。

- [x] 0.7 在隔离项目记录原始调用、返回及绑定状态。分别复现 plan_list(project) 的 current owner required 和 plan_show(object) 的 workflow not bound to session；对照 select、普通无参列表、初始化失败和会话不匹配，区分已复现路径与另一台机器的未知诱因。
  - 修后同名查询、无参及项目 scope 见 0.8/0.13。select、无绑定和失效索引另由 project-independent 及 project-originals 实文件验证。
  - archive/2027-01-01-workflow-fallbacks-probes/old-owner-rpc.mjs：正式插件 0.12.1，两个真实 Pi RPC 进程打开同一持久会话，第二个初始化报 run already controlled，首 owner 未变。project.status=all → current owner required；object=missing → workflow not bound to session；无参数 → []。同 ID 不同文件则为两条 run。不能据此断定另一台机器诱因。
- [x] 0.8 项目文件操作不依赖执行器。用空数据目录、无账本、另一会话持有控制权分别验证创建、查阅、局部修改、进度和明确归档；区分已归档与未归档、运行与原件，验证只读不写盘、无权不可读写或接管。
  - 复核后 plan_show 改按指定对象读会话快照，真实 ForgeLedger 注入无关坏行不再阻断项目查询，目标自身损坏仍报错；project-independent 6/6、workflow-commands 38/38。
  - test/project-independent.test.ts 4/4：真实空目录无账本，正常创建、改停点和归档；只读可查不可创建/改写/归档，撤信拒读写，原件字节不变。与下面真实双进程、Pi Web 证据联合验收。
  - ownerless-create-rpc.mjs：两进程打开同一持久会话，第二进程无控制权仍创建并读取 Markdown，项目查询可见、会话列表为空，前后 SQLite run_id 和 owner 不变。扩展复验 /workflow files patch 勾选和停点、显式归档预置已完成原件亦通过。
  - Pi Web 0.26.1 同一重启会话，离线脚本调用 plan_write(pweb) 返回 dispatched:false；plan_list(project) pending=2，plan_show(object) 与磁盘 .pi/forge/plans/7ea964fea37a8edd647bd2e3-web6-plan.md 的 SHA-256 均为 cf83eb19ecbb098269744afc45eb1db444014acf59aadd02643e7fc6e7653b8c。无参列表 []，原件含 task-1、task-2。
- [x] 0.9 对照直接改 MD、改名、移动、指定新位置、同名副本、删除及并发写入；唯一时接续，歧义只问定位，冲突不覆盖，不重建旧文件，不影响独立任务。联测 2.1 和 2.4。
  - tests/project-originals.test.mjs：双进程旧写、副本、删除和归档对照。重建后真实 RPC /plan progress 在移动后取消原件不变，再勾选保存并 plan_tick 写回成功。explicit-moved-managed-rpc.mjs 将原件移至项目根，用 project-work 后端明确指定新路径和 digest 登记，再走上述真实 RPC；未自动外搜，不是模型自主定位。
  - moved-managed-rpc.mjs 修前对照：批准并收到 Worker 回执后，唯一原件改名，plan_tick 错误要求旧路径；修后 moved-managed-fixed-rpc.mjs：执行中同时手改勾选、停点和正文并移至 plans 内新名，Worker accepted 后 plan_tick 在新位置保留上述三项及实际回执。
- [x] 0.10 将当前用户明确执行指令接入现有启动决定；验证只写草稿、仅批准、否定、引用、重放、范围扩大、仅命令、只读及外部审批。明确执行只启动一次，不隐式进入规划模式或附加 Goal；检查 Crew 分波与 Swarm 滚动调整不重复审批。
  - 已复现并消除整轮误拒：停止 A 同时普通派遣 B 仍可行，仅提及 A 名称不再继承方法。源码 Pi cancel、三次压缩和切换探针复验无重派。
  - workflow-entry-turn 等 54/54：对话开关、明确草稿、四种混合限制请求；workflow-launch 对照仅批准、超范围、来源审批、一次性启动和漂移。源码加载 Pi cancel-results.json：取消、否定、引用均无新派遣，原 Worker 迟报仍归原工作，额外唤醒 0。执行和独立权限提示见 0.3、0.13；这些样本不代表能从任意自然语言推断意图。
- [x] 0.11 让程序记录派遣、失败、回执和验收，面板分开读文档与运行事实。关闭面板、仅有资料、原件暂不可读、写回失败再重开时验证不丢记录、不重派、不伪造验收。联测 1.1–1.2。
  - 历史 queued/running 若无实时记录，显示待核实和最后已知状态，不提供无效停止入口；有实时记录则覆盖。workflow-status 等回归见 0.4。
  - 补充：独立 Worker 输出初始化/追加失败后仍可取结果（1.9）；真实项目资料与执行账本分别读取（0.8），原件移动和并发冲突保留外改，历史重开不重派。
  - 浏览器经真实扩展输入框 DOM 键盘事件进入 Crew 详情，见原始引文 Marigold；切 Plan，p 打开项目库，账本列 unavailable，另一项仍可进入 revision 2 的任务勾选详情。独立回显证实 ctx.mode=tui，自动化 fill 默认发送括号粘贴，不能当单键。
  - Pi Web：实测超过内存保留期后原页面空白；修复后重启同一历史，/agents → Crew status 在 ledger not open 下仍恢复三名 completed Worker，逐项标记 total unknown / not automatically accepted。
- [x] 0.12 对照模型收到的嵌套参数与实际校验，修正 Plan 和保留的结构化字段声明、必填差异及错误定位；普通派遣无 wave 正常，旧受管接口确需 wave 时能定位并纠正，核对精简前后声明体积和旧名调用，复用 1.3 的请求记录。
  - archive/2027-01-01-operation-rpc/matrix.mjs 及 tests/workflow-commands.test.mjs：嵌套参数真实请求、plan_list/plan_write、旧 crew_begin 缺 wave 定位 first，补 1 后成功，确认一次；普通 Agent 见 0.3，不填 wave。
- [x] 0.13 在真实 Pi Web 用模型完成创建 Plan、审阅修订、查看五类面板、对话“执行，使用 Crew”、按反馈调整下一波并结案。记录工具参数、工作流弹窗数（应为零）、独立权限提示、实际派遣和原件进度；对照已约定方式只说“执行”，确认不重复启动。另用真实模型在无 Plan 且不暴露专属工作流工具时分别执行 Crew 与 Swarm，复用 0.3 证据；与真实 TUI、RPC 分列证据。
  - 两次 Pi Web 实测脱敏调用记录和实际成果见 archive/2027-01-01-workflow-fallbacks-probes/web-sanitized.json。无 Plan 真实模型对照见 0.3，TUI 见 1.1，标准 RPC 见 1.2。
  - 复验：Pi Web 新会话直接 plan_show({object:launch}) 找到带后缀的原件，另起 verifybrief 草稿后仅发「执行」。真实模型派 1 名 Crew，只提示一次独立后台权限，工作流审批 0，无重复派工。取回并核对 brief.md 后自动 plan_write.patch 写回 [x] task-1 和原文、Worker 证据，无需用户补提醒。
  - Pi Web 0.26.1 + Pi 1.12.0 真实浏览器、真实模型，隔离 demo：launch 草稿经两次 patch 改为双语，revision 2；常驻一行，/agents 五页逐一打开返回。只发「执行，使用 Crew」；工作流审批 0，后台 Agent 权限 3。UTC 16:12:59 同轮两个 Agent，16:13:47、16:14:01 收到完成记录，16:14:23 第三名获准，16:14:30 完成。三者同 workId，notice.md 中英文均含 Marigold 和 April 8。首轮只改 Todo，原件 0/4；单独提醒写回后 plan_tick 拒绝、plan_write.patch 成功至 4/4，不计自动写回通过。

## 1. 先解决不可用、数据损失和假成功

- [x] 1.1 [01] 用正常 Plan 前后对照复现并改状态页空间分配；真实 TUI 验证 80×16、80×17、48×24 多组件，五类首页、详情、滚动、返回与聊天输入均正常。
  - 最终恢复分隔线后重建：tui、tui-real-plan、tui-nonempty 三驱动均退出 0。三尺寸均可打开五页、真实建 Plan、滚至合成回执末尾、返回并收到聊天回复。80×16 和 80×17 加外部组件后详情底部提示仍可能不可见，操作有效；48×24 提示可见。
  - tui.mjs 三尺寸退出 Plan 页后，输入普通聊天均收到本地脚本模型回复，邻接 Todo 和 Agent 仍可见。
  - tui-real-plan.mjs：真实 Pi 1.10 通过本地脚本模型创建 Plan，自有状态行三尺寸均显示 pending approval 0/1；详情、滚动和返回可用。邻接 Todo、Worker 由外部测试扩展注入。
  - archive/2027-01-01-ui-probe/tui-nonempty.mjs：真实 Pi 1.10 + 合成 Crew 回执和外部常驻组件，三尺寸 Enter、j 三次可见末尾回执，Esc 返回。80×16 外部组件仍会裁帮助行，不能算自有 Plan 全部通过。
  - 本机 Pi 1.10 真实 TUI 三尺寸 × 五个裸命令共 15 页，与 Todo、Workers 共存，Esc 返回有效；外部常驻组件下的帮助行裁切见上。
- [x] 1.2 [02–05,57] 分开浏览和执行检查，隔离坏行、失效来源与初次进入异常。对照裸命令和 /agents，验证同屏一次读取、滚动无同步锁盘，失信不泄漏、错误可见，RPC 刷新不重复发送不变内容。
  - Pi Web 浏览器和真 RPC 见 0.11 及下文；测试覆盖单次采集、坏行、部分来源、撤信、刷新失败和相同内容不重复发送；关闭再开见 0.11。
  - Pi 1.10 标准 RPC 五入口空态均显示 select，无 extension_error，退出 0；另有 workflow-session-views 真实撤信对照。
- [x] 1.3 [06–09] 先抓 Pi 实际声明与 Pi Web 工具页，再按有效组精简。验证首次打开、首轮、普通历史恢复、仅 -bash、旧名子集、撤权、同名冲突、搜索可用和不可用；以旧版 28/8 作对照而非门槛，核对实际精简后操作清单、首轮总体积低于原全量基线、旧调用仍可用、组内不越权并计数注册表读取。
  - archive/2027-01-01-operation-rpc/matrix.mjs：同版同长路径 Pi 1.10 RPC，39 项 43587 B → 28 项 39391 B（-9.63%），系统 5027 B 不变。历史恢复、仅排除 bash、旧名子集、撤销 plan_new、搜索与缺搜索通过；4 次投影各读取注册表一次。宿主拒绝同名重复注册，组内冲突另由 workflow-commands 覆盖（38/38）。
  - 本机 Pi Web 0.26.1 / Pi 1.12.0 浏览器「工具定义」：隔离空白会话默认预设 28 个工作流声明，含 8 个通用操作；发送 hello 后重开同一历史，正式 0.12.1 为 39/0，候选为 28/8，未发探测消息。候选 operation-tools.js SHA-256 前缀 a91dde67d39d。
- [x] 1.4 [10–13] 修复 Plan/Goal 内容往返与错误定位；用同名示例、编号列表、多行、反引号、小数时限和一好一坏检查对照原件，验证不增加或漏掉实际任务、检查、约束与证据。
  - 独立复核后补测 createProjectPlan 真实文件创建、查询、勾选和附证据再读。修前多行任务 invalid or repeated task；复用现有多行编解码后任务、验收、要求、非目标和检查意图均保留；相关 16/16 与文件集成 21/21。
  - Plan/Goal 往返与混合坏检查定向 46 项，编号与非标准列表、手工章节和进度合并见 tests/project-originals.test.mjs、tests/project-workflow-files.test.mjs，未把示例当实际检查。
- [x] 1.5 [17,55] 仅在真正切换时结束原拥有者；验证取消切换、打开目标失败、树导航、实际切换后面板、后台任务、桌面与补全的归属和清理。
  - sdk-switch-failure.mjs：真实 Pi SDK 1.10 switchSession 目标工作目录不存在，已触发 before_switch 后抛错、无 shutdown，原会话、AgentManager、run/owner/generation 不变。树导航重绑由 slash-agent 覆盖，后台/桌面生命周期由 shell-background、agent-manager-desktop 和隔离 MCP 覆盖。
  - tui-session.mjs 80×24 真实逐键 /agent ex + Tab：取消切换候选标识相同，切换成功后变为新标识且可聊天。不存在路径被宿主恢复，不计作打开失败。
- [x] 1.6 [20] 隔离定时存储读取失败，覆盖损坏、超限、缺失与正常并发；验证失败修改后原件字节不变，正常保存仍可重读。
  - `test/schedule-store.test.ts` 25 项通过；无效 JSON、超限、部分损坏与重复 ID 修改失败后原件未变，空库删除重读当前文件；无文件、并发缓存刷新及正常保存对照通过。
- [x] 1.7 [35,37] 分离不存在和基线未知，按文件复用检查；验证旧内容不可冒充新成果、真实新文件及独立验收正常。
  - baseline-rpc.mjs：硬链接触发未知基线，解除链接后旧文件内容未变，stopped=1、accepted=0、Baseline unavailable；独立证据确认后 accepted=1。
  - check37-rpc.mjs：真实 Pi RPC 受管 Swarm 单 Worker，两个同目标 contains 仅一次 openSync，摘要相同，stopped / accepted；独立 accept 每次重读见 test/reconcile.test.ts。
- [x] 1.8 [18,66] 按相关作用域处理权限与偏好异常；验证有效只读加坏并发、语言更新、真实撤权再恢复及排队的结果，不能扩大权限。
  - test/permission-mode.test.ts 额外覆盖排队期间模式来回切换、外部文件撤权和恢复，原排队决定失效。
  - test/session-preferences.test.ts、permission-mode 与角色目录对照：坏并发保留合法只读，语言/其他项目信任不使授权失效；实际 HTTP 撤信阻止接续。
- [x] 1.9 [71,76] 保留本轮终态和已派 ID；验证进度后模型失败、续跑失败、可选记录初始化及追加失败，不误报成功或重复派遣。
  - archive/2027-01-01-workflow-fallbacks-probes/record-failures.mjs：真实 Pi RPC 初始化 EEXIST 仍有可用 ID，追加 EISDIR 保留结果并提示 incomplete；read 后 HTTP 400 报 Agent failed，无重复请求。续跑错误另有定向测试。
- [x] 1.10 [77,80,81] 保存并执行原预算、模型与取消；验证别名变动、继承、限额耗尽、等待保存时停止、结算失败均无意外新请求。
  - budget-queue.mjs：真实 Pi RPC 单席限额 1/1，修复前 B 卡在 queued；修后 wait 返回 error、消息 queued → cancelled，Worker 请求总数 1。ScheduleStore 重读 max_tokens 123，等待保存时取消派遣 0；别名、inherit、结算失败见 schedule 与 agent-manager。
- [x] 1.11 [92,93] 修正 PowerShell 和路径检查；本机对照 cmdlet 失败、原生非零、成功和项目内绝对路径，验证 Plan/Goal 不假通过，越界仍拒绝。
  - 独立复核实测原生命令失败后追加 Write-Output 曾错误退出 0；已保留最后非零原生退出码 7，同时保留 cmdlet 失败和显式 exit 0，Windows PowerShell 回归组 13/13。
  - 真实 PowerShell、内存 SQLite 和 accept/completeGoal 共 10 组：两个入口均拒绝 Write-Error、退出 7 与越界路径，均接受成功 cmdlet 及项目内绝对路径。失败时 Plan 仍 approved、Goal 未完成。
- [x] 1.12 [108–110] 按真实投递与谓词处理桌面状态；验证本地拒绝可继续、投递未知不重试、同会话读后可用、跨会话目标仍重核、元素不存在与错误索引不假通过。
  - tests/desktop.test.mjs、tests/desktop-fixtures/v2.test.mjs 等桌面回归 85 项通过；Pi runToolCall → 隔离 MCP 子进程 → SQLite：本地拒绝 isError，断连不重发；exists:false 传给驱动，不支持的索引拒绝，同会话与跨会话快照对照通过。

## 2. 项目资料和协作（映射、结构化评审与结案只检查实际使用这些能力的路径）

- [x] 2.1 [14,15,34] 区分勾选、停点和实质改约，支持有效简写原件；验证补进度后可派下一任务、写回证据并保留外改，旧写冲突仍拒绝。
  - progress-next-worker-rpc.mjs：实际受管 Swarm，第一项在途补勾选、手工正文和停点后，验收第一项再实派第二项；SQLite 两个不同任务均 stopped=1 accepted=1，plan_tick 追加回执保留原件。两次确认属旧受管路径，脚本 provider，目标文件由驱动写入。
  - progress-receipt-rpc.mjs：已批准 Plan 的 Worker 在途时加手工正文、勾选首项和补停点，实际 accepted 后写回第二项报告，三处修改均保留。实质改写任务后 plan_tick 拒绝并保留新内容。脚本 provider，目标文件由探针写入。
- [x] 2.2 [16,33] 对照两分支不同模型和既有审批，验证只按当前分支判断且不展示必败选择，真实漂移仍暂停。
  - Pi SDK 分支试验 getEntries 尾为 B、当前 getBranch 尾为 A；切回漂移暂停。Pi RPC goal-rpc --drift 一次请求后暂停；已批准模式选项与受管 U03 对照。
- [x] 2.3 [23,24] 对照不同公开 URL、私有路径、凭据和多行任务，验证资料可重读、不同公开目标不合并且脱敏仍有效。
  - tests/project-workflow-files.test.mjs：公开 URL 区分、敏感路径与凭据脱敏、多行描述往返；项目文件相关 19/19。
- [x] 2.4 [25–28] 按任务核实来源和评审，验证 A 变更不阻断独立 B、映射撤换保留缺口、兄弟回执不丢评审，关联变动仍复核。
  - 受管工作流相关 16 文件 165 项：失效未发任务不占用资源，A 漂移允许调整独立 B，A 及其依赖仍拒绝；撤换保留映射缺口，兄弟回执不撤销同一尝试评审。
- [x] 2.5 [29,32] 验证无 Plan 的 Crew/Swarm 结案有同源报告或真实失败；无关提交不反复回扫，人工编辑不被覆盖。
  - 无 Plan 的受管 Crew 与 Swarm 使用真实 SQLite 验证报告写入、同源关联及无关单对象监听；markdown-delivery 文件冲突不覆盖。
- [x] 2.6 [30,31,36] 对大量历史和长依赖测读取次数、分配与派工内容；缩小单件范围，验证仍发现冲突、约束与验收可见。
  - 100 模板单项读取 101 → 1，副本仍报重复；2196 B 文件分配 8388609 → 2197 B；14 依赖、4977 字仍含资源和验收。

## 3. Dynamic

- [x] 3.1 [38,39,46] 对照两任务加终检、Channel 加独立补写、模块与显式路径重叠；验证按预览预算完成，非法类型、越界和真实超额仍拒绝。
  - Dynamic 定向 31 文件 200 项，包含阶段步数、独立补写、资源重复与非法输入；真实 Pi RPC channels / mixed，三个不同 Worker 各写一次、终检一次。
- [x] 3.2 [40,41,44,45] 实测暂停重启后显式恢复、冲突释放、重试前中断和独立坏根；验证恢复不重复投递，未知状态不猜测。
  - 独立复核后仅恢复指定 root，普通调整不触发 Dynamic；角色漂移和未确认派遣返回具体原因，解除暂停不冒充已恢复。三条反例先失败，定向 62/62；重建后 paused-restart 和 retry-restart 再次通过。
  - 修复恢复与最终结算混用条件后，tests/offline/dynamic-rpc.mjs retry-restart 实测：重开仍暂停，明确恢复后 5 个唯一派遣，1 次停妥拒收、4 次停妥验收，三次写入和终检各一次。background-conflict：真实后台占用时 0 attempt，释放自动继续。bad-root：损坏 checkpoint 保留 unknown，另一根正常修订完成。Pi/SDK 1.10 回环脚本模型。
  - 新增 retry-restart 修前实测：已停妥且 rejectedForRetry，进程重启后显式恢复卡在 verify original receipt，60 秒仍只有原一次尝试。坏根与独立后继修订对照已通过。
  - 当前构建真实 Pi 1.10 RPC paused-restart 与 same-process 切出再切回均 4 次 stopped/accepted、三次写入各一次、终检一次。停妥待重试用真实 SQLite + 脚本 Worker 同进程复验；AgentManager 后台释放通知 0 → 1，重复释放不再通知。
  - 新增 paused-restart 真实 Pi RPC 通过，重启后显式恢复、原尝试不重发且最终写一次；同进程 dispose 的重复注册另行修复。
  - 隔离 Pi 1.10 RPC + 脚本模型：channels/local-steps/restart/owner-wake/mixed/roots 通过。restart 是等待问题重启，不等同于暂停重启。
- [x] 3.3 [42,49,50] 以两根等待对照查询前后账本、问题 ID 和时钟；验证暂缓后能跟进且答复判重不全扫事件。
  - 真实 Pi 1.10 RPC roots：两根查询前后 checkpoint 全量相同；owner-wake 实际完成 ask/fill，暂缓后触发另由组件测试覆盖。
- [x] 3.4 [43,51,52] 对照业务词与真实拒绝、过滤器仓库和大试算结果；验证合法纠错、只读边界和有界可见片段。
  - Dynamic local-steps 真实 Pi RPC，定向对照业务词、真实拒绝、Git filter、缓冲截断和大试算，合法历史查询不触发工作树过滤。
- [x] 3.5 [47,48] 计量同批重复校验和投影写入；复用未变结果并验证跨时点脚本漂移仍能发现。
  - 真实 Pi RPC w5 复用前四结果，修正第五项，终检一次；投影无可见变化不重写。
  - 同批两检查打开 Node runtime 1 次，下一批重开且入口漂移可见。单次 planSuccession 校验 14 → 1，独立提交边界重验。

## 4. 配置与日常操作

- [x] 4.1 [53,54,58] 验证保存冲突、残留写锁与无运行时覆盖开关的真实提示，普通一屏不逐项读文件，不清理其他持有者。
  - settings-grouped-menu、session-preferences、settings-migration 58/58：权限和四类并发同屏共享一次读取，交互后重新检查，旧选项冲突拒绝；.writer 冲突报告恢复方法、不删他人锁，纯持久化失败显示原值。
- [x] 4.2 [56,60,61,75,86,87] 纠正目录、实际派遣和继承差异；覆盖大技能集加坏项、隐藏技能、角色覆盖读取失败、合法显式参数、固定值冲突及旧键重载，比较同轮扫描次数。
  - 冷启动 160 项实盘，有效项全保留，坏项、隐藏项隔离，候选访问 26080 → ≤320。角色目录同轮扫描 1 次，派遣前复验累计 2 次；150 技能 × 8 角色同屏扫描 1 次，禁用为 0。目录等 5 文件 162 通过，结合角色继承与显式模型派遣回归。缺结构化元数据时仍逐字节读头，不越界读正文。
- [x] 4.3 [62–65] 验证跨旧 1 MiB、离线改阈值、并发修改、未知键与不同 Token 密度请求，保持原模型授权和输出预留。
  - test/compaction-settings.test.ts、test/compaction-summary.test.ts 等：超过旧限制、离线修改、异字段合并、同字段冲突及未知键对照。真实 Pi estimateTokens + 本地模拟 provider 核对请求与输出预留，不计外部提供商验证。
- [x] 4.4 [19,59,67–70] 用长会话、切树、压缩、终态留存、无关追加、诊断异常对照；验证成本不随无关历史反复增加、搜索可见命中、未知不报零。
  - test/todo-controller.test.ts 从当前叶回到最近有效快照，遇坏行保留诊断，不遍历更早祖先；session-search 长尾命中与隐藏追加、编辑撤回对照；统计缺表返回 null，Worker 采用宿主压缩投影，刷新复用一次 Worker 列表。

## 5. 子代理、消息与定时

- [x] 5.1 [21,22] 验证校验器本身可启动且不嵌套，启动失败不触发内容返工，单供应商失败不封其他模型。
  - archive/2027-01-01-workflow-fallbacks-probes/worker-real.mjs：真实 Pi 1.10 RPC 本地 SSE，作者与自引用验证器仅产生 1 次验证请求；定向用例覆盖启动失败、模型隔离。
- [x] 5.2 [72–74,90] 默认 smart 单任务连续消息接续两次；验证读取头部开销、终态与后继身份，受管任务、模型漂移和未停工不被放行。
  - 消息服务定向用例覆盖未停工、模型漂移及受管任务拒绝；真实 Pi RPC 见下。
  - 同 worker-real.mjs：默认 smart 后台任务两次 resumed_background，三个 ID 均 completed，末轮输入含两条消息。
- [x] 5.3 [82–85,89,91] 对照排队拒绝、消息提交失败、终态重查、部分成员先消费；验证每条回执、汇合时间、未决记录查询和正文释放。
  - test/messaging-service.test.ts：SQLite 触发器拒绝 queued 前会在 query/replay 假报 accepted；修后首次与重查重放均返回原 ID + unknown，正文已释放，无重复投递；消息与账本 13/13。
  - 真实 Pi 离线 idle 样本：空闲后释放 Worker 增加一次主请求，含实际回执；两个真实模型样本只有一轮最终答复。SQLite 更新失败的重放见上。
  - budget-queue、消息与 JOIN：被拒队列消息取消；两成员先消费一人，另一个立即通知，修正双计后 total=completed=2，timedOut=false、durationMs=0。
- [x] 5.4 [78,79] 验证纯校验不遗留计时器；用相邻计划槽抖动对照下一次展示与实际触发，不重派。
  - 真实 Croner + 文件 ScheduleStore + 可控时钟，00:01 展示 → 63 秒触发 → 00:02 展示 → 120 秒触发 → 00:03 展示，间隔 57 秒共两次，20 次校验新增计时器 0。
- [x] 5.5 [88] 修正交付描述和清理错误；用现有结果样本核对分支、路径、错误文本，不另建开发树。
  - worktree-stage3 与已有结果样本：非 Git 目录清理报告真实 fatal 及保留路径，交付不伪造分支或清理成功；未另建本项目源码树。

## 6. 工具与整体验证

- [x] 6.1 [94,95] 验证授权新文件创建后可读改、抢先创建和外部替换仍拒绝，非法分页不记录成功读取。
  - 作用域文件及检查器 25 通过、1 跳过（Windows 文件符号链接权限），覆盖创建后读改、竞争、替换、非法分页。
- [x] 6.2 [96,101–103] 实测 Windows 大小写、字面目录、候选消失、外链过滤、超长行，核对有效命中、跳过、授权和取消。
  - 搜索及撤权回归 38 通过。普通文件符号链接因 Windows EPERM 未测，需在允许创建文件符号链接的 Windows 环境补跑作用域文件用例。
  - Windows junction 两引擎各授权 1 次，只读 keep.ts，不读 skip.txt。受控候选消失、字面 null、根大小写和 Unicode 长行命中通过；文件符号链接 EPERM，未以目录链接代替声称通过。
- [x] 6.3 [97–100,104] 同树对照原生 rg 的密集命中、窄 glob、少量早停和无链接完整搜索；记录读取次数与耗时，只改有实益的重复工作，不改变忽略与撤权语义。
  - 早停专项：离线独立 trace 500 文件，返回 5 项，宿主正文读取 0，rg 实际启动 26 次。生产不启用 trace；未跑 10k 全量性能基准。
  - 500 密集命中授权读取 2005 → 9；120 目录 stat 批次 96 → 4、realpath 97 → 16。500 文件 Forge 密集/窄/无命中/早停为 591/1081/459/514 ms，独立 rg trace 完整扫描分别 500/100/500。
  - 同树 400 文件单次观测：*.ts 原生扫描 400 → 80，约 2325 → 744 ms；早停 3 项约 137 ms。密集命中授权计数见上。
- [x] 6.4 [105–107] 验证根退出、管道排空、接管失败及大块输出，状态、真实原因、类别与截断一致。
  - 真实 shell 启动和输出同步，根退出后排空，timeout/cancelled 均保留 partial，70K 单行截断保留末行；接管进度 rg / npm test / printf 分别为搜索、构建测试、普通。4 文件无重试 90 通过，1 平台跳过。
- [x] 6.5 [111–114] 用桌面驱动发现超时、连接失败、关闭、列表与附图失败对照宿主状态和错误标记；已发输入不重复。
  - 同 1.12 隔离驱动：发现超时 25ms、握手失败、断连和禁用均不假报 ready，列表与附图失败保留真实原因及已投递结果。未操作个人桌面。
- [x] 6.6 对设计末尾七项分别按所列取证方法核实，记证据或排除理由；涉及约定冲突或扩范围时另提决定，不凭猜测改行为。
  - 第 4 项：archive/2027-01-01-workflow-fallbacks-probes/transcript-compact.mjs，真实 Pi SDK 压缩投影 9 → 3，输出 9 → 11，前后标记各一次，未丢后续 user/assistant。
  - 第 1、3 项：角色文件竞争替换后未误删；目录读取异常、无目录、真实 Pi HTTP 撤信对照，异常不再无声替换为下层角色。
  - 第 5、6 项桌面取证：两张长度均为 106740 的不同 BMP 被误判 unchanged；交互 YOLO 非标准路径零询问拒绝，标准模式询问一次后成功。仅取证，不擅改独立确认规则。
  - 第 2 项：非法 UTF-8 `61 ff 62` 局部改首字节会把中间字节写成 `ef bf bd`；修后 scoped-files 原字节不变及 BOM 对照通过。第 7 项：local.read 在预检时缺文件即拒绝，已有文件可通过；不把尚未生成的产物当现存项目输入，不扩展当前契约。
- [x] 6.7 按仓库验证流程做类型检查、相关回归与真实宿主沙箱 E2E；复用前述证据，区分真实 TUI、Pi Web、RPC、模拟组件与不可达项，逐项记录修复、证伪或未完成及原因，清理本轮沙箱。
  - 独立 code-review 逐项复核 7 个发现（0.4、0.5、0.8、0.10、0.11、1.4、1.11、3.2 记录相关证据），残留普通 B 误归 Crew 已再修并验证。最终 typecheck、build 均退出 0。审查后按影响面复验，没有重跑完整主套件。临时配置、回归目录及本轮宿主沙箱已清理，保留 archive/2027-01-01-* 的驱动和脱敏记录。
  - 0.13 最终构建（dist JS + SKILL.md 摘要 d70c0684…fb795，启动与结束一致）本机 Pi Web 0.26.1 / Pi 1.12.0 浏览器真实模型：受信项目创建 Plan 后逐一打开 Plan、Crew、Goal、Swarm、Dynamic；两份原件跨会话 plan_list.project、plan_show 摘要与磁盘一致。releaseproof「执行，使用 Crew」：模型误调受管 plan_decide 报 workflow not bound to session，随后自行用普通 Agent 执行，Crew 详情 Work 12c88396 / Worker 1bc54602-ca95-43f completed，与原件一致。nameproof 同会话约定 Crew 后仅说「执行」：Crew 25137414 / b2a7fe22-32a1-455。各一次后台权限、零工作流弹窗、一个 Worker，取回结果、独立复核、patch 勾选与原文证据均落盘。
  - 反例：finalcheck 跨会话只读查询后仅说「执行」，模型省略 cooperation，派一次且写回成功但属普通 Agent，不算 Crew；不由程序从只读历史猜测归属。未明确受信时 indigo 仅保存账本，files.error 指明未受信，外层 isError=false，模型误报原件已保存。两项不计入成功样本。详见 archive/2027-01-01-workflow-fallbacks-probes/web-final-sanitized.json。
  - 独立审查前最终构建、typecheck 成功。标准双 worker 主套件 --retry=0：4130 通过、8 跳过、3 超时（worktree-stage3、dynamic-progress-settlement、schedule）。保持原门槛串行无重试复验这三个文件 66/66，用时分别 3600/5000、3013/5000、6672/15000 ms。
  - 11 个失败均分组无重试复验通过：分隔线恢复原合同后面板组 50/50；草稿 31/31；定时、性能及 RPC 等五文件首轮 76 过，仅打包 ETIMEDOUT；离线打包曾耗时 47.284s，独立夹具改为子进程 120s / setup 150s 后 6/6，不改包清单和产品性能阈值。没有将分组通过计为全库单次全绿。
  - 另三套独立无重试：Forge Tools 21/21、Workflows 55/55、Node 165/165。Swarm 草稿失败文件按新源码独立复验 31/31，非全库重跑。
  - 串行主套件 --retry=0 --maxWorkers=1 第二轮 4121 通过、11 失败、8 跳过。失败涉及三种宽度的分隔线、草稿、打包、RPC、定时、性能，保留原始结论，分组复验另记。已停两套隔离 Pi Web 并清除实验数据，脱敏证据见 web-sanitized.json。
