## 1. 先探测现状与兼容边界

- [x] 1.1 在唯一开发目录用隔离数据记录旧版五类文件、模板和报告样本；复现非目标、检查、已勾任务、无库读取、原件与 `derive` 的差异，留可重复用例。
  - 0.9.2 基线：archive/2026-12-28-project-runs/baseline-files/samples.json:3–70：五类和模板无库可读、报告 available；原件已批，有非目标、1 检查、首项已勾，派生草稿三者均丢失，原件未变。
- [x] 1.2 用真实 Pi 与本地脚本模型探测原生 Skill 发现、读取、禁用、连续压缩、分支与重启；核对原始条目可见性、上下文钩子顺序、回执接续和普通请求基线。
  - 0.9.2 基线：archive/2026-12-28-project-runs/native/ordinary.json:590–925、disabled.json、restart.json:145–211：发现并读取技能，禁用后不可见；before_agent_start → agent_start → context → agent_end → agent_settled。两次压缩重启后分支/窗口原文数 2/0，分叉 1/1。wake.json 与 retrieve.json：插话压缩后自动接续超时，显式取回才消费 1。
- [x] 1.3 对照普通多次调用、Crew 固定波次、Swarm 补位和 Dynamic 内部阶段；记录派发、反馈、停工、验收和实际模型回合，定位可共用的路径。
  - 0.9.2 基线：archive/2026-12-28-project-runs/dispatch-entry/ 下 dispatch_dist-index.js.log:2、workflow-launch-rpc_{crew,swarm}.log:31–39、dynamic-rpc_--scenario-mixed.log:2：主/子请求分别 3/2、0/12、0/12、0/6；普通两次已停已消费未验收，第四项启动时 Crew/Swarm 已验收 3/2，最终各 6 回执停工验收，Dynamic 含终检 4 行已停已验。共用派发与反馈见 src/forge/reconcile.ts:167–214、526–606，Dynamic 独立阶段见 workflows/dynamic/runtime.ts:218–247、305。
- [x] 1.4 实测两会话并发保存、同定义竞启与跨运行 Goal 结算；记录实际占用、已耗预算、暂停与在途责任，区分复现和源码推断。
  - 0.9.2 基线：archive/2026-12-28-project-runs/baseline-files/rpc.json:9–291：竞写一方 stale，竞启一方 blocked；暂停 2/10，恢复 4/10 已结算但两占用仍 active，第二项仍 running 未停未验。仅检查本对象及冻结检查为源码解释（src/forge/workflows/index.ts:757–787）。
- [x] 1.5 核对五类命令、工具、面板和无界面路径；列出各自查询、确认、写入、派遣与结算的调用点，固定旧别名、损坏参数和取消样例。
  - 0.9.2 基线：archive/2026-12-28-project-runs/dispatch-entry/ 下 tui-entry-*.json、host-print.log:2–24、workflow-launch-rpc_{tools,crew,swarm}.log:2–10：五面板、取消、无界面通知、坏 JSON、旧 begin 取消；six-task-rpc*.log:2–7 旧断言失败，确认方案未派工。src/forge/workflows/commands.ts 查询/写入/确认/结算：Plan 246–250、327、1442–1456；Goal 675–681、1475–1513（监督见 index.ts:723–757）；Crew/Swarm 650、704–707、1413–1440、1514–1528；Dynamic 1052、1168–1193、1236–1274（结算 dynamic/runtime.ts:404–416）；共用准备、确认派遣及控制 850–975。
- [x] 1.6 用隔离真实 Pi 记录 0.9.2 的 39 个工作流工具和首轮请求；核对旧名直调、白名单、显式禁用、历史召回、原生发现及兼容路径，逐项列出替代操作、权限与真实效果。
  - 0.9.2 基线：archive/2026-12-28-project-runs/native/ordinary.json:925 起首轮 53 声明共 34960 字节；map.json:3 起按声明与处理器列 39 项效果、许可和替代意图，不是逐项实写。map.mjs:40–43 核对旧名直调、白名单外拒绝、显式禁用、搜索发现、历史召回、撤权及关闭搜索回退。
- [x] 1.7 探测真实 Pi 首位和正文候选、Tab 默认补空格、单项接受和重新触发行为，记录 `/dynamic` 重复项、技能命令开关及 RPC `get_commands` 基线。
  - 0.9.2 基线：archive/2026-12-28-project-runs/tab17/True.txt:1–2、36–98、162、477、678–697 与 False.txt:1–2、38–41、123：/dynamic 三行变一行；首位单项 Tab 补空格，正文不补；Esc 后 Tab 仅重开。开关两态 RPC 均 12 扩展 + 2 技能。

## 2. 项目原件与共用后端

- [x] 2.1 从现有工作流接口和启动服务整理共用查询与操作，分开交互和业务判断；无 UI 调用验证有效决定可办理、缺项不启动、身份与权限不因入口改变。
  - src/forge/workflows/workflow-backend.ts:4，commands.ts:758：共用会话绑定查询、准备、决定、控制；npm test -- test/workflow-launch.test.ts 25/25，缺决定和跨会话零尝试、有效决定一条账本尝试（非宿主联验）。
- [x] 2.2 扩展项目 Plan 的可读约定和稳定任务标识；验证非目标、指定方式、检查目的、证据、修订和停点可从文件恢复，不保存私有参数或执行决定。
  - src/forge/workflows/project-workflow-files.ts:33–50、129：node --test tests/project-workflow-files.test.mjs 10/10，文件独立还原非目标、指定范围、报告条件、修订、停点及证据，shell 原参及执行决定不入文件；旧版缺字段保持缺失。
- [x] 2.3 对齐任务行与进度写回；用手改、撤勾、同名、改序、同一行改文和补证据验证纯进度不改变审批语义，旧证据不串项。（复验 `archive/2026-12-28-project-runs/auditfix/edit.log:1–2`、`node.log:87,93,102`；`test/project-work.test.ts:73,98` 手改后跨轮补证据，正式节外示例不变。）
  - tests/project-workflow-files.test.mjs:220、tests/workflows/plan-policy.test.ts:33：文件与 Plan 解析 33/33、审批 8/8；任务标识随行移动，改文旧勾和证据进入历史，损坏、重复及缺项报错，补证据不改审批。
  - 复验退回：archive/2026-12-28-project-runs/rollback71/edit.mjs 手改任务文字再用新摘要写停点，edit.log:1 实报 mismatched task record。同步正式定义后重跑并核对证据。
- [x] 2.4 支持主代理维护本次 Crew、Swarm 工作及可选来源关联；从文件核对暂定安排、实际反馈和停点。覆盖多份 Plan、无 Plan、明确保存的会话约定、外部文件和 OpenSpec，不推断同名绑定，不自动存模板或记录普通聊天。
  - src/forge/workflows/commands.ts:1530、work-record.ts:9、src/forge/ledger.ts:322；test/work-record.test.ts:9：两类账本落盘核对四份同名 Plan 精确引用、第五份不动、文件和 OpenSpec 快照、变更拒绝、无 Plan 显式保存、未停回执与停点；四文件定向 Vitest 68/68。实际派遣及宿主工具联验留后续。
- [x] 2.5 将项目查询提供给主代理和入口，保留既有列表默认语义；验证空库、长列表末项、同名、损坏、版本分歧和撤信，查询不派工、不写盘。（`test/project-work.test.ts` empty read；`plan_list.project` 与 `files query` 共用 queryProject。）
- [x] 2.6 实现选取原件、切换和按范围归档；验证 A→B→A 不变更模式、授权或在途归属，新会话可接续，归档幂等且历史引用有效，显式派生仍独立。（`test/project-work.test.ts` A-B-A、换会话、两份关闭与两份拒绝归档、派生重置。）
- [x] 2.7 处理并发和部分保存失败；用双进程及中断夹具验证旧快照、外改、路径冲突、文件或索引失败不被静默覆盖，恢复不重复执行。（`tests/project-originals.test.mjs` 双进程竞争和中断重建，`archive/2026-12-28-project-runs/originals/concurrency.txt` 13/13。）
- [x] 2.8 复用五类文件的身份与保存校验，提供结构化 Plan 新建和局部修订；对照获准直接编辑、自由段落改序和示例中的复选框，核对未改正文、任务引用和证据保留，普通模式可边做边改，显式受限模式不扩权。（`test/project-work.test.ts:72` 局部修订、自由章节与受限模式；`tests/workflow-commands.test.mjs:831` 工具接线。）（复验 `archive/2026-12-28-project-runs/auditfix/edit.log:1–2`、`node.log:87,93,102`；`test/project-work.test.ts:73,98` 手改后跨轮补证据，正式节外示例不变。）
  - 复验退回：rollback71/edit.log:2 示例复选框在进度同步后 preserved false；修复正式任务节以外的写入后重跑 node archive/2026-12-28-project-runs/rollback71/edit.mjs。
- [x] 2.9 在工具写入和读取外改时核对必需引用，注入损坏任务行、缺项、重复标识和旧版冲突；验证指出位置、影响与修正办法，不缩小 Goal 清单或冒充全通过，修复后可继续且不重跑独立工作。（`test/project-work.test.ts:97` 已挂载 Goal 实际结算前后复核；`tests/project-originals.test.mjs:58` 非法写入。多 Plan 监督另见 5.6。）

## 3. 让工作要求和 Skill 在相关决策中持续可见

- [x] 3.1 提供 Plan、Crew、Swarm 的按需原生 Skill，沿用独立 Dynamic 指南；核对打包后真实 Pi 能发现、按需读取且示例匹配实际入口，用户无须先手动加载。
  - archive/2026-12-28-project-runs/guide/read.json：离线 npm pack 解包后真实 Pi RPC 首请求列出四份原生 Skill；/crew new 无手动加载，四次 read 均成功。任务字段对照 commands.ts 的 taskSchema、plan_write、plan_list。
- [x] 3.2 区分明确要求、模型策略、文档版本和适用工作，接入紧凑提醒与受托任务输入；核对命令、允许的对话、回执、切换、改约、结束和跨会话选回时的实际内容，Worker 不获主控能力。
  - 第八轮补修：repair8/full.mjs:18–19 逐轮断言完整实际输入，#5/9/13 恢复英文原句，#14 中文并列动作命中，#15/16 同名文件不命中；同分支重启仅 #2 明确继续命中。cn/anon-actual-two.json #5/9/13 均命中。原命令清单按真实注册修正，锁定 Pi 1.10.0 的 dispatch-local.log:100–107 退出 0。
  - 第七轮：fix7/cn.log:156–159、full.log:154–157 真实 Pi 三次压缩后 #5/9/13 中英文显式继续均命中，中文对照 #14 无关同词不命中；branch.crew.log:120 A→已结 B→A 与同分支重启首次输入 true/false/true、true/false。explicit.crew.log:35–36 泛称 back 无注入，restart.crew.log:34–36 明确 continue demo back 首次即有要求，无关会话无。multi.log:107–124,289 双 Plan 限制只同入 job1，两次请求均 read/write，无主控工具，其他五项无串入。未将无对象泛称视为授权或明确引用。
  - 已接 entry-turn、context、plan_show.select、gap/Goal 和 reconcile 受托输入；guide/long.json 真实对话起草后提醒 0→1→1→0。test/work-context.test.ts 覆盖作用域与切换；待 4–5 编排、改约与 7.3 联验真实反馈、跨会话重选和多 Plan Worker 输入后勾选。
  - 第五轮：未过。gate3241f/clean.log:22–43,102 切换隔离，revision.log:168 重选取得新版，managed.log:82–103 受托输入限权；但 full.log:154、inputs-two.json:11–95 仅 #1、15 含要求。修复后查完整输入 #2 和三次压缩后 #5/9/13，含无关、结束及多 Plan 受托对照，不以主动重选代替。
  - 补修 fix5：inputs-two.json:5–95 明确引用选中对象后 #1/2/5/9/13/15 有要求，#0 无；#14 跨会话未绑定 show 不恢复。clean.log:102 切换隔离；managed.log:70,74,78 三次压缩后直接点名 demo 的首请求带要求，未重选。无明确对象的接续及多 Plan 交集待验。
  - 第六轮：仍未过。gate6focus/full.log:154–157 英文明确继续恢复；cn-inputs-two.json:34–36,58–60,82–90 三次压缩后中文继续 #5/9/13 均漏要求，无关同词 #14 却命中。修复 settled 后按独立 ID 词元判断的局限，重跑 cn/full/explicit，另查同分支重启首次输入、A→B→A 和多 Plan 受托限制交集。
  - 第七轮复核：撤回通过。proof7/{cn,full}-actual-two.json 中 #5/9/13 均含要求，中文 #14 不含；live.log:113、multi.log:107–124,289 验切换、重启与受托隔离。但实取 src/forge/workflows/index.ts:427–432 判定，已选 alpha 后“继续当前计划”不命中，“检查 alpha 这个希腊字母的含义”和 check alpha particles 误命中。新反例只核判定层；修后须在三次压缩及同分支重启首请求核完整模型输入。
  - 第八轮：未过。focus8/{anon,cn}-actual-two.json 完整输入 #5/9/13 有要求，full-actual-two.json 同位置三次 Continue the selected alpha Plan at the remaining task 均漏（仅命中 1,2,6,10,15）。index.ts:427–433 判定段另见中文“继续执行这个计划并保留我的全部要求”漏，Review alpha.js、check alpha.txt 误中；后者未证实宿主误注入。修后补压缩和重启原句、并列动作及同名文件对照。multi.log:9 缺模式超时，指定模式后 crew.log、swarm.log:107–124,289 受托限制仅入对应任务。
  - 第九轮：verify9ctx/exact/full.log:154–157 与完整输入复算均为 1,2,5,6,9,10,13,15；full.log:215–291 三次压缩及重启后原英文与中文并列动作有要求，同名 alpha.js、alpha.txt 无。live.log:113 A/B/A 和同分支重启，revision.log:168 改约 v2，multi.log:107–128,289 与 managed.log:34–103,124 核双来源受托限制及反馈。parser-error.log:307–317 初版把提醒当用户原句，修驱动后重跑。
  - 第十轮复核：ctx10/full.log:188–292 三次压缩、重启后中英文继续有要求，同名文件无；live.log:113 切换与重启，revision.log:168 改约 v2。run.log:1–29 首批缺模式失败，补 crew 单跑 managed.crew.log:49–99、multi.crew.log:107–124,289 受托限 read/write，双来源仅入 job1。
- [x] 3.3 统一准备、启动、恢复和修订的来源查验；验证原话移出窗口仍能核实，编辑、撤销、分支不可见和摘要冒签不能取得许可。
  - session-source.ts 统一核对 getBranch、同会话消息 ID、原文摘要；test/work-context.test.ts 真实 Pi SessionManager 三次压缩、编辑、摘要冒签、分支与撤销；workflow-launch-gaps、workflow-launch、dynamic-progress-settlement 等 9 文件无重试 114 通过。
- [x] 3.4 对照指南缺失、禁用、同名冲突、工具披露两态、权限撤回和长文档；验证要求仍可辨、降级真实、不复活工具，普通问答无额外推理，相关输入不堆叠或静默截断。记录可比较的请求字节和往返。

  - archive/2026-12-28-project-runs/guide/run.mjs：离线打包真实 Pi，plain / plain-search 首次规范化 messages JSON UTF-8 44080 / 27977 字节，均 1 请求；disabled / missing / collision 明示降级，deny / search 无 crew_begin，要求保留。long 的 8000 字符文档在两次决策标明省略及补读，后续无关请求不再注入。非 Token、非网络体积。

## 4. 主代理决定安排，后端执行和回传

- [x] 4.1 核对普通派遣与受管执行边界；验证主代理能自主选择可用角色并行多次调用和汇合，单次最多一人，不暗建工作流、不扩权，点名和普通对话新建偏好保持。
  - 第七轮：fix7/sample-partial.json:1–14 首次只有一份已消费的真实子回执，退出清理锁导致记录不全，进程退出后已清理。pair.json:2–52 同一 Group Flash 主模型自主选 delta、kappa，SDK 无交互批准，账本零派工；pair-exit.json:1 退出 1 已清理。不同于分路证据，真实端到端汇合仍未通过，需带受限确认 UI 的隔离宿主。
  - 定向回归：test/orchestration-dispatch-integration.test.ts:157 两角色后台调用各一人并汇合；slash-agent、workflow-entry-turn 同跑通过。真实模型自主选择与实机权限留联验。
  - 第五轮：未完。gate3241f/review.log:3–39 并行两人再复核、三次独立限权、无工作流；open.log:3–41 点名问句不派工，closed.log:4–28 关闭偏好拒绝。review.mjs:14,33 预设角色，须用原生真实模型只给目标，分记自主选角与实际派工、汇合。
  - 第六轮：分路取证。gate6focus/sample.json:1–36 真实模型只给订单目标及 Agent 工具，自选 delta、kappa 两次后台调用，拦截执行。review.mjs:50–56,119–132、review.log:37 另由脚本驱动真实 Pi 两人并行后第三人复核，按人独立限权，三份不同子回执已消费、无工作流。pref6.log:3–4 当前 run_start 偏好及前轮点名对照；旧工具夹具 prefs.log:3 失败不计通过。未声称同一真实模型跑完派工。
  - 第七轮复核：proof7/goal.json:2–84,131–165 受限确认 UI 下同一真实主模型按目标自选 delta/kappa，两个子任务实有重叠，停止后再派 rho 复核，三份不同回执均完成消费，零工作流；goal-exit.json:1 退出 0 已清理。ordinary-dist.log:37 限权对照，open.log:3–43、closed.log:4–29 点名问句与普通偏好。review.log、ordinary.log 参数错误不计通过。
  - 第八轮：focus8/parallel.log:26 两个独立子任务限 read 与 read/grep，主代理已消费；pref6.log 普通创建偏好。真实自主选角与汇合沿用 proof7/goal.json:2–84,131–165，未在本候选重抽。names.log 仅独立夹具，原版目录断言失败另记 7.1，不能据此声称原脚本通过。
  - 第九轮：verify9ctx/parallel.log:23–29 两次独立派工、权限分离、重叠汇合且 workflows 为空；pref6.log:3–4 偏好，check71r9/dispatch.log:106–107 原脚本退出 0。真实模型自主选角沿用 proof7/goal.json:5–25,73–84,131–159，非本轮重抽。
  - 第十轮复核：ctx10/parallel.log:18–24 两人独立限权并行汇合，空工作流；open.log:3–43、closed.log:3–29、pref6.log:3–4 点名问句与普通对话偏好。自主选角沿用 proof7/goal.json:5–25,73–84,131–159，非本轮真实模型重抽。
- [x] 4.2 支持首波或首批具体提案、后续待定和多 Plan 映射；验证四种旧来源、重复引用、版本变化、部分未获准与组合决定，明确启动只生效一次，原授权内调整不重复批准。
  - test/workflow-launch.test.ts:322、393 四来源及多 Plan 同名映射、重复、未批、版本漂移、打勾和单次决定；工作流原子预留，Worker 映射见 src/forge/reconcile.ts:515。
- [x] 4.3 复用稳定定义占用和已批准方案校验；以改名、修订、重复准备、重启、双会话竞启验证防重与未知占用保护，旧方案可恢复，不同工作共享 Skill 或模板不互锁。
  - archive/2026-12-28-project-runs/crew/claim.mjs 两独立 SQLite 连接同时抢占，1 true / 1 false(active)；test/workflow-project-recovery.test.ts:24 改名改版、共享模板、重启与未知占用；test/workflow-launch.test.ts:427 重复准备和旧版复用。
- [x] 4.4 实现 Crew 当前波并行派遣、返工和反馈汇合；验证主代理看过反馈后插、改、删、重排后续波次，未结不跨波、暂定项不自动发出、空队列不冒充交付。对照未改约的旧运行自动推进与本次明确要求逐波重排的复用，不改原模板。
  - src/forge/workflows/arrangement.ts:14 与 commands.ts:1545 已接调整；test/workflow-launch.test.ts:427 新旧逐波对照、未结拒绝、调整后双任务就绪、拒绝扩权和重放。真实反馈、返工与派发时序待 7.3 联验。
  - 第五轮：crew5/feedback.log:87,105–111 三份反馈均可见，后续改为 partA/B、job6；reuse.log:35–51 未结拒绝、只返工 job2、6/5/4 重排，resume.log:39,52–54 对照旧方案重启自动推进，两次模板均未变。gate775/pair.log:61–141 空待派仍为 2/2 后续待定。旧方案为同一模板复用，非旧包升级。
  - 第六轮：crew6/feedback.mjs crew feedback.log:87–111 三报告后拆改；reuse.mjs crew redo.log:34–52 仅 job2 返工再按 6/5/4，reuse.mjs crew old.log:39–55 自动推进，模板均未变。gate776/pair.log:61–67 空队列仍待定。
  - 第七轮复核：crew7/crew feedback.log:87,103–125 三报告后拆改；crew redo.log:36–52 仅 job2 返工后 6/5/4；crew old.log:39–55 自动推进，模板均未变。gate777/pair.log:61–67 本波结清仍待定。
  - 第八轮：crew8/crew-feedback.log:87,106–111 三报告后替换为 partA/B、job6；crew-redo.log:36–51、crew-old.log:39–54 仅 job2 返工后 654 对照旧策略自动 456，模板未改。reuse.mjs:24,29–37 未结拒改，空队列不关闭、暂定不发。
  - 第九轮：crew9/crew-feedback.log:87 三报告后改为 partA→partB→job6；crew-redo.log:36–51 仅 job2 返工后 654、crew-old.log:52–54 旧策略自动推进，模板未变。reuse.mjs:24–36 空队列不关闭、暂定不派。
  - 第十轮复核：crew10/crew-feedback.log:87,103–125 三报告后改排 partA→partB→job6；crew-old.log:52–55、crew-redo.log:36–52 对照 123456 与 1232654，模板字节不变；reuse.mjs:22–37 未结不跨波、空队列不关闭、暂定不派。
- [x] 4.5 实现 Swarm 滚动派遣与主代理调整；以六任务两席验证慢任务在途时补位、拆分和改依赖，核对默认四席、实际容量、写入冲突、独占公平性和无任务时不凑数。
  - 真实 Pi 1.10.0：archive/2026-12-28-project-runs/rolling/awake.log:30–60，六项两席，job1 未停即补 job3，并在途改为 partA、partB、job6 依赖链；六回执均停工验收。test/workflow-dispatch-interleave.test.ts:110 默认四席受真实 Manager 三席约束；rolling/scheduler.log 42/42 含写冲突、独占公平与单项。
- [x] 4.6 共用结果、消息、阻塞提问与原主代理反馈路径；验证需要判断时按原资格回传，重复事件、每次补位和状态刷新不额外唤醒，不能自动跟进时有可查停点，普通执行不暗开监督。
  - archive/2026-12-28-project-runs/rolling/ 下真实 Pi manual.log、awake.log:61–74 主/子请求 0/12 与 1/12，三次 inspect 无额外回合；--scenario=crew-gap.log、--scenario=swarm-gap.log 回原会话读证据，crew-question.log、--scenario=swarm-question.log 定向答疑。test/workflow-gap-boundary.test.ts:31 核对原资格、重复键、干预与监督隔离。
- [x] 4.7 对两种编排共用的安排调整做正反验证：缺失或循环依赖不能部分生效，笔记不派工；改用与 Skill 示例不同的合法分工后可直接继续，原在途回执正常结算，无重复派遣或逐波审批。
  - test/workflow-launch.test.ts:426–504 两种编排缺失/循环依赖均拒绝且快照不变，合法替换复用原授权、暂定笔记不派发；test/workflow-dispatch-interleave.test.ts:110 旧回执结算；archive/2026-12-28-project-runs/rolling/awake.log:33–74 在途改派后只有启动时批准，六项各一次。
- [x] 4.8 按尝试记录真实运行区间和并发变化，验证两项重叠、排队、迟报、返工、缺失停止记录及会话重启；详情可查已结束尝试的耗时与同期并发，未知区间不猜测，不混入监督用时。
  - src/forge/ledger.ts:199、1846、1989 与 workflows/inspector.ts:120 按尝试保存和展示；test/workflow-timing.test.ts:9 实际 SQLite 重新接管同会话，排队、重叠、迟报、重复停工、返工与缺失区间。archive/2026-12-28-project-runs/rolling/awake.log:52–59 实测区间；rolling/final.log 16 文件 142/142。

## 5. 改约与结算

- [x] 5.1 支持主代理按来源规则维护 Plan 和外部 Spec；对照技术拆分、用户增减需求、模型建议降指标、外改及部分写失败，核对实际原件、差异、理由、审批和执行范围，不用副本代替真实来源。
  - 实测：`test/project-work.test.ts:72,123,140` 原件局部修订、候选不改语义、撤项保留同名兄弟证据、索引失败按落盘摘要恢复；`test/workflow-launch-gaps.test.ts:109` 原 OpenSpec 四件套勾选不失效、改文和丢文件拒绝；`test/workflow-dispatch-interleave.test.ts:143` 技术拆分只改安排。外部 Spec 由主代理按 `skills/forge-plan/SKILL.md:12` 使用已有获准文件工具，源校验、审批和开工不由补丁授予。
- [x] 5.2 让调整按任务和尝试生效；验证取消排队、通知在途、更正未送达、收尾停工、迟报与重启竞争，冲突项不重派，无关已授权工作继续，模式切换只有一个调度者。
  - 第七轮：fix7/conflict.log:42–43、verifycut.log:43–48、verifycrash.log:124–139：真实 Pi，传输中断与恢复 writer 同 callId 停工，重启前 job4 即解除冲突并验收，job1 仍失败仅一次，其余四项独立验收；switch.log:3 为 6/2→7/4，floor.log:64 PASS。
  - 已接按尝试控制和停工复核；`test/workflow-dispatch-interleave.test.ts:150` 实测错尝试拒绝、排队撤销和迟报不验收，`test/workflow-composite-switch.test.ts:6` 交接冻结。待真实宿主核实更正/收尾消息与重启竞争。
  - 静态阻断待复现：src/forge/workflows/arrangement.ts:28,37,43–61 取消排队置 failed，但 Crew 下一波要求全 accepted，index.ts:729 关闭同样受阻；同 ID 替换未见对比原冻结检查。补跑两模式撤销后继续独立工作及关闭、同 ID 降低验收条件拒绝并保留原授权，不把撤销算验收。
  - 第五轮：未过。crew5/crew-cancel.log:34–47、held.log:34–45 撤排队，swarm-{correct,finish}.log:35–45 在途受理、停止、迟报及其余五项；race.log:35–36 排他不证明未送达。switch.log:3 原确认数 5≠6，ordered.log:3–54 另夹具不能代过。按任务和尝试追踪确认，实断更正传输并重启，核对冲突占用、迟报及切换单调度者。另据独审，arrangement.ts:54–89 加强后撤下重加可丢检查，须修复并跨重启复验。
  - 补修 fix5：floor2.log:34–45 加强、撤项、重启后拒绝降级并接受保留下限的重加；switch2.log:3 按 Subtask 派工，确认 6→7、Worker 请求 2→4。reject.log:35–45 传输校验拒绝、保留占用、迟报未验收及其余五项通过；crash3.log:35–56 拒绝后在途杀宿主、排他、接管、旧代拒绝及占用未释放。未验证传输中断瞬间。
  - 第六轮：仍未过。crew6/workflow-launch-rpc.mjs --scenario=switch.log:3 原断言重启 6/2、最终 7/4；floor.3.log:34–66 加强撤回重加跨重启拒弱化。普通 Swarm 取消晚到 running 被拒，cancel.3.log:34–46 固定排队后撤销；run.mjs swarm correct.log、run.mjs swarm finish.log:34–45 迟报未验收。但 conflict.log:41–43 传输中断后账本已停、干预仍 false，job4 卡住；cut.final.log:42–48 重启才收敛，crash.final.log:124–138 writer 恢复后仍 unknown。修复后重跑 conflict、verify cut/crash，逐个 callId 断言停工一致、冲突释放、不重派及无关四项完成。
  - 第七轮复核：crew7/strict.mjs:23–25、cut.log:42–51、crash.log:133–141 同尝试停工一致，writer 恢复及再重启均无重派，job1 未验收、job4 一次、其余五项已验收。swarm cancel.log:37–43 已运行非排队，改为两席均占用后 {crew,swarm}-queued.log:34–48 零尝试撤项成功。swarm floor.log:64、switch.log:3 核冻结与单调度。
  - 第八轮：crew8/{crew,swarm}-cancel.log:34–48 双席占用时撤 job3，零尝试；normal.log:35,43 所有者正常通知，非所有者 submitted.log:38–39 被拒。swarm-{correct,finish}.log:35,43、swarm-cut.log:41–52、swarm-crash.log:132–142 区分送达与停工，重启不重发、冲突释放，swarm-floor.log:64 保持加强检查；switch.log:3 切换 6/2→7/4，late.log:9–10 六项定向回归。
  - 第九轮：crew9/results.log:1–12 十一项均退出 0，含两模式撤排队与切换；swarm-{correct,finish}.log:35–44 提交不等于停止或采纳。swarm-cut.log:44,49、swarm-crash.log:133,139 同尝试两次停工一致，冲突 4 最后一次，swarm-floor.log:64 冻结检查；late.log:11–12 三文件 10 过。
  - 第十轮复核：crew10/results.log:1–12 十一项退出 0；两模式撤 job3，swarm-{correct,finish}.log:35–45 迟报未验收，swarm-cut.log:44,49、swarm-crash.log:133,139 传输故障和恢复同尝试收敛，冲突 4 只在停工后一次。swarm-floor.log:46–64 重启拒弱化，switch.log:3 切换，late.log:11–12 三文件 7 过。
- [x] 5.3 按确切任务和版本结算直接处理与三类编排的成果；验证同名任务、共享检查、重复回执、旧版证据和部分交付，不重复已核实工作，不提前关闭仍有缺口的 Plan。
  - `src/forge/workflows/index.ts:636` 按版本、任务、尝试核对持久证据并独立补写；`test/workflow-launch.test.ts:393` 双 Plan 同名任务、共享检查、旧版拒绝和二次结算不重复通过。待 5.5 Dynamic 映射与全模式联验。
  - 第五轮：gate53r5/direct.log:132、{crew,swarm}.log:269、final53.log:188 同名共享检查按原件各结一次，1/1 与 1/2 不提前关闭；drift.log:123–149,227 撤项后迟报不转记。重放及旧版拒绝见 test/workflow-launch.test.ts:428–442、unit.log:13–14（70 项），非伪造宿主回执。
  - 第六轮：gate53r6/direct.log:95,134 旧版拒绝；crew.log、swarm.log:269，drift.log:227，multi.log:188 共享检查、撤项与三类结算。dynamic.log、dynamic2.log:58–66 单对象夹具要求清空而超时，multi.mjs:12 精确核余两 Plan；重复回执为 unit.log:13–14 所含定向回归，非伪造宿主回执。
  - 第七轮复核：gate53r7/direct.log:95,134、crew.log 与 swarm.log:269、dynamic.log:188、drift.log:227 同名共享检查、旧版与撤项迟报均按原件结算；unit.log:92–93 六文件 77 通过，主动重放为定向回归。另有旧 Plan 默认 RPC 断言失败，见 7.1。
  - 第八轮：gate53r8/direct.log:134、crew.log 与 swarm.log:269、dynamic.log:188、drift.log:227 同名共享检查、部分交付、旧版迟报不转记。unit.log:68–69、launch.log:36–37 分别 53、29 通过，重放为定向测试。
  - 第九轮：gate53r9/status.log:1–24 22 场，direct.log:134、crew.log 与 swarm.log:269、dynamic.log:188、drift.log:227 同名映射、部分交付和撤项不串记，unit.log:99–100 六文件 82 过。审查另提示 dynamic/runtime.ts:260,466,701 未接收结算明细；仅内层成功时外改目标 Plan 的具体待核提示及重启重放尚需专项核对，不作已复现误结案。
  - 第十轮补修：test/dynamic-progress-settlement.test.ts:189 在内层成功与结算之间注入目标 Plan 版本变化，修前面板缺 A/1 待核，修后 dynamic/runtime.ts:106,269,475,710 保存明细；清空投影再 restore 重新显示，未写错项、未重派。两文件定向 33 过，tsc --noEmit 过。运行时恢复夹具，不代替真实 Pi 进程重启。
  - 第十轮复核：gate53r10/status.log:1–24 22 场，direct.log:134、crew.log 与 swarm.log:269、dynamic.log:188、drift.log:227 按原件版本结算。outer.log 首次在 scan 未验收前外改，未覆盖目标时序；inner.log:74、pending.log:58,66–67,75–76 另测 scan 已验、inspect 在途外改，重启前后 /plan show mixed 均明示 beta/1 待核，调用序列不增，alpha 仅一证据、beta 未误勾；unit.log:7–8 18 过。
- [x] 5.4 扩展 Dynamic 项目保存和按名发现；无原库用不同参数重新准备，验证同名范围、旧修订、默认参数、缺绑定、禁用能力与检查漂移。修改说明不改程序，错误类型可定位并修正后重试，临时草案不自动成为模板。
  - `test/dynamic-launch.test.ts:101` 两个独立 SQLite 库验证项目发现、同名范围、说明、默认 false、新输入、缺项、改错及检查文件漂移；`node node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-launch.test.ts test/dynamic-store.test.ts test/dynamic-contract.test.ts` 24/24（含旧修订、禁用派遣）。真实 Pi 复用另见 7.4。
- [x] 5.5 接入 Dynamic 多 Plan 输入及修订差异；离线验证无 Plan 旧程序、留白、仅评审与合法后继、阶段和最终检查。确认不热改程序或模板、不新建顶层 Crew / Swarm、不合并 Worker 上下文。
  - `test/dynamic-progress-settlement.test.ts:154,175` 同名双计划按节点分别回写、重放不重复，改约列出节点和检查并阻断后续；`archive/2026-12-28-project-runs/dynamic54/verified.log` 29 文件 238/238。锁定 Pi 1.10.0 的 `tests/offline/dynamic-rpc.mjs` 六场景均退出 0：同目录 `verified-{mixed,loop-fill,fault-revision,w5,revision,rebind}.log:3`，混合阶段三个独立 Worker、无额外顶层文件，补写、仅评审及合法后继各一次终检；5.4 另实测空新库、按名发现、默认 false 与新参数。
- [x] 5.6 扩展会话 Goal 的范围与停止条件；对照六份 Plan、勾满即停、文档验收和附加冻结检查，验证新增、归档、删改、同名替换不暗改范围，旧挂载目标不能跳过检查。（`test/project-work.test.ts:98,156` 六份独立账本 Plan 验收 4/6、另两处缺口、归档/替换/删改及旧挂载复核；`archive/2026-12-28-project-runs/goal-scope/{scope,scope-auto}-local.log` Pi 1.10.0 RPC 实跑附加检查失败/通过、勾满零唤醒。）
- [x] 5.7 支持用户明确修订同一 Goal 并跨运行监督；验证已用轮次、时间、暂停原因、队首、模型绑定和有效证据保持，改文档不自动改目标、恢复监督或复活取消项，重复及迟到事件不误扣轮。（`test/project-work.test.ts:156,202` 27/60、重复/迟到、等待去重、保留绑定及暂停；`archive/2026-12-28-project-runs/goal-scope/{scope-runs,queue-head}-local.log` Pi 1.10.0 RPC 六份改五份，暂停修订后显式恢复，仅 1 轮；双目标三次唤醒 4/2 轮。真实编排改约、取消和回执联验另见 7.4。）

## 6. 入口与帮助

- [x] 6.1 用同一后端接入命令、模型工具、原生 TUI 和标准 RPC；验证重复或过期决定、渲染失败和关闭页面不改变执行，重开后状态一致。
  - 共用 workflowBackend.inspect、control、decide、update 与 projectOriginals；test/workflow-status.test.ts:166 故障、旧代次与重开，workflow-launch*.test.ts 过期/防重。真实 Pi 1.10.0 TUI 运行及取消：archive/2026-12-28-project-runs/entry-controls/tui.log:3,53,81；同目录 scope-runs.log:1 RPC 选页及监督。
- [x] 6.2 在本会话首页之外展示项目清单、停点、暂定安排、文档与运行版本、在途变更和目标缺口；核对现有 Widget 共有字段，浏览、返回不改选择或输入。
  - src/ui/workflow-project.ts:82–106、workflow-status.ts:209–239；test/workflow-widget.test.ts:43 同快照核对监督、7/30、12/60。tests/offline/goal-rpc.mjs:165–181 实际 RPC 空会话浏览六份 Plan、返回无模型请求、查看 unchecked 与轮数。定向 10 文件 173 项通过。
- [x] 6.3 精简五类默认候选，保留快捷控制与完整前缀发现；逐项回放旧动作、模型工具、`/plan new`、裸命令、JSON 错误和起草消歧，必要操作仍可达。
  - 已精简五类空前缀，完整前缀与手输逐动作回放：test/workflow-entry-syntax.test.ts:43、workflow-entry-actions.test.ts:47、unify-plan-goal-entry.test.ts:44,109；node --test tests/workflow-commands.test.mjs 33/33，entry-controls/tui.log:81 实际起草。集成复跑 49/49（入口三套）、37/37（命令）；真实 Pi 隔离脚本模型回放 archive/2026-12-28-project-runs/fix/replay.mjs:23–48、replay.log:1–12，39 个旧名含 19 个 Plan，兼容、撤权、只读和伪造反例通过。
- [x] 6.4 支持 `/goal pause`、`/goal resume` 省略对象；验证唯一目标、同名歧义、选择取消、旧响应、无 UI 与带对象写法，不误停 Worker 或控制其他目标。
  - src/forge/workflows/commands.ts:1585–1648 共用监督变更与资格复核。test/unify-plan-goal-entry.test.ts:315–351 唯一、同名、取消、旧响应、无 UI、幂等；真实 Pi 1.10.0 tests/offline/goal-rpc.mjs --scope-runs、--user-intervention、--queue-head 全通过，见 archive/2026-12-28-project-runs/entry-controls/ 对应日志，网络 0、模型请求仍确认，命令不重复确认。
- [x] 6.5 更新 README、工具说明、双语帮助和指南示例；复现找回原件、按反馈调整、改约、复用 Dynamic 和设置停止条件，区分暂停监督、停派、取消与归档。
  - README.md:13、entry-syntax.ts:237、commands.ts:1341/1570、operation-tools.ts:33 与四份 Skill 已更新。tests/workflow-commands.test.mjs:283 五入口双语帮助回归（36/36），project-work、workflow-launch、dynamic-launch/store、work-context、workflow-entry-syntax 定向 80/80。真实宿主按示例复现留待 7.2–7.6 联验后勾选。
  - 第五轮：gate765/examples3.log:28–37,182–201,257–259,298–326,382 原件查选、六轮停点、按当前代调整未派项及改约；examples2.log:257–259 旧代被拒。dynamic.log:3–8 精确修订跨会话复用，verify.log:4–19 双语帮助跨入口一致。
  - 第六轮：gate766/examples.log:28–37,182–201,258–260,316–335,382 原件、六轮 Goal、调整和改约；dynamic.log:5–6 批驱动多参失败，独立 rebind.log:3–8 精确版本复用成功。unit.log:42–44 命令 38 通过。
  - 第七轮复核：gate767/examples.log:182–183,258–259,382 原件、双 Plan、调整及撤项；批处理 Dynamic 多参失败，独立 rebind.log:3–8、audit.log:8–10 两 owner、一次最终写。
  - 第八轮：gate768/examples.log:28–37,182–201,258–260,327–342 找回、双 Plan 与六轮上限、反馈改派及改约，audit.log:8–9 Dynamic 两 owner 一次最终写，help-test.log:43–44 命令 38 过。
  - 第九轮：gate769r/examples.log:182–201,258–260,316–335,382 双 Plan、六轮停止条件、反馈改派与改约；audit.log:8–9 两 owner 一次最终写，help-test.log:43–44 命令 38 过。
  - 第十轮复核：gate7610/examples.log:26–37,189–196,258,316,335,382 查询选择、六轮停点、双 Plan 核验、反馈改派及撤项；audit.log:9 两 owner 一次最终写，help-test.log:43–44 命令 38 过。
- [x] 6.6 按操作精简默认工具，分开项目读写、会话查询、启动请求、安排调整、控制和验收；核对 Crew / Swarm 共用、Goal / Dynamic 专属路径、原批准与低频操作可达。用伪造回执、停工、验收和已耗预算验证文档不能写出执行事实。
  - src/forge/workflows/operation-tools.ts:18–39、commands.ts:268,1281,1676；tests/workflow-commands.test.mjs:852 两类图及已耗 27/60；archive/2026-12-28-project-runs/operations/{aliases,forgery}.json:672,1480 实际 Pi RPC 五次取消不执行，15 次伪造字段均拒绝。新会话 42 项总声明，对照同版兼容 53；完整首轮与前缀测量另见 7.7。
- [x] 6.7 接入旧名兼容和逐动作核权；回放 19 个 Plan 及其余旧工具的参数、结果、确认与错误，对照新旧名称互绕、部分禁用、只读与损坏模式、Worker、历史召回和披露回退，验证核心通信与独立 Todo 不退化。
  - operation-tools.ts:40–108、src/forge/session-search.ts:303；archive/2026-12-28-project-runs/operations/run.mjs:23–48 真实 Pi 直调 19+20 旧名、独立 Todo、禁用双向、只读、发现和回退；legacy.json:2,6063，restored.json:325 对照 revoked-history.json:236，撤权后 3 条仅剩独立调整结果，不从旧搜索二次带回。tests/workflow-commands.test.mjs:831 损坏模式、Worker 与来源冲突，Node 35/35、含 messaging-tools 和 todo-controller 的 Vitest 12 文件 185/185。
- [x] 6.8 让各入口按账本展示实际执行；在主代理中断、文档滞后或损坏时验证仍能看到在途、失败、报告到达与未验收，区分本波结清、后续待定、等待依赖和整体关闭，不推断已读或额外唤醒。
  - 执行事实接线：execution-facts.ts:4、workflow-widget.ts:121、workflow-status.ts:252、launch-service.ts:779。test/workflow-widget.test.ts:436、workflow-status.test.ts:195、workflow-launch.test.ts:919 损坏文档、在途/失败/报告、2/2、等待依赖及只读快照回归通过。保留未勾：需 7.7 主代理中断后同回执跨真实 TUI/RPC/工具核对，不以投影测试替代。
  - 第五轮：gate68v5/{crew,swarm}-final.log:54–63,101–109,259–308,333–368 主轮中断、文档损坏后 TUI、RPC、工具同账本，报告与失败均未验收，快照未变；耗时来自 RPC。gate775/pair.log:61–154、pending2.log:125–203,283–344 核对本波待定、依赖和待核停工。gate68v5/swarm-failed.log:59,69 六任务停工等待超时不计通过，停工竞争按 5.2 补验。
  - 第六轮：gate686/{crew2,swarm2}.log:54–73,103–105,258–266,333–337,365–368 补齐终端依赖后复验，中断后损坏隔离会话 Plan，迟报与失败均停未验收，TUI/RPC/模型同回执，RPC 并发耗时分别 629/220、613/247 ms。
  - 第七轮复核：gate687/{crew,swarm}.final.log:53–72,100–109,264–271,368–373 主轮中断、隔离会话 Plan 损坏后两回执均未验收，TUI/RPC/模型账本不变；终端与 RPC 耗时分别 786/304、340/478 ms。
  - 第八轮：gate688/{crew,swarm}.log:53–73,100–109,255–271,368–373 主轮中断后在途与失败，隔离会话 Plan 损坏后 TUI、RPC、工具同回执，迟报和失败均未验收，终端耗时 595/234、571/243 ms 对账。
  - 第九轮：gate689/{crew,swarm}.final.log:53–73,100–105,255–271,368–373 主轮中断、隔离会话 Plan 损坏后迟报与失败均停未验，TUI/RPC/工具同回执不变，耗时 573/240、609/216 ms。首轮误读复合 task_id，修驱动后重跑两路。
  - 第十轮复核：gate6810/{crew,swarm}.log:53–63,103–105,258,264–269,368–374 主轮中断先查在途及失败，停工后损坏隔离会话 Plan，TUI、RPC、模型同回执，迟报和失败均未验收，耗时 654/240、617/249 ms。
- [x] 6.9 在原生 TUI 按位置统一所有来源的 `/skill:` 候选和双语浏览入口，保留非技能匹配、首位原生调用、正文纯文字引用和手输路径；更新双语帮助及 Computer Use 示例，不改技能加载与 RPC。
  - src/ui/contextual-slash.ts:96–183、README.md:124–125；test/contextual-slash.test.ts:129–157 等四文件 125/125。真实 Pi 1.10.0：archive/2026-12-28-project-runs/monitor-menu/True.txt:38–84、104–169、188–210 首位与正文连续 Tab、原生临时 Computer Use、用户技能点名只插入正文、裸名无技能；False.txt:21–112 无入口；两态第 2 行 RPC 目录一致。

## 7. 隔离真实宿主联验

- [x] 7.1 运行类型检查、构建、相关全量回归与 OpenSpec 严格校验；记录失败、跳过、旧样本迁移和回退结果，不代替真实链路。
  - 集成修复：archive/2026-12-28-project-runs/fix/first.log、suite.log、tools.log、final-target.log 保留失败；拆除依赖环、统一清理、按提交后的预留状态镜像并比对记录摘要、一次读取项目面板、限时等待进程释放；补齐宿主与模板断言。tsc --noEmit、构建和严格校验通过。无重试主套件 --maxWorkers=2（不改性能门槛）272 文件 3946 通过、8 跳过，final-suite.log:24,45–46,186–187；skip.log:9,62,93,130,133,156,160,165 为 Windows 不适用的两项 POSIX 子进程和六项文件链接 EPERM，需 POSIX / 能建文件链接的隔离环境补跑。独立工具 21、工作流 55、Node 148 通过。migration.log:19,71,83–86,103–104 核对 500 文件仅解析 500 次、旧库双 Goal 与四态唤醒备份恢复；不等同于真实宿主或 npm 门禁。
  - Windows 默认文件并发修复（vitest.config.ts:6，测试内并行及性能、超时门槛未调整），夹具只对关闭后的目录移除作有限重试。首次主机默认并发出现 6 套件失败（技能读取、排队耗时、扩展导入、Git、打包及多 Plan 超时），现按仓库原命令无额外参数，archive/2026-12-28-project-runs/windows-gate/{strict,default}.log:186–189 两次均 272 文件、3946 通过、8 环境跳过；strict.log:27–28,45–46 技能 5/10 项 2.6637/4.8407 ms、排队 4.8552 ms。独立工具 21、工作流 55、Node 148 全过。settlement.log:13–16,70–71,83–87 的 71 项为 4.4/5.2/5.3 定向补验，不能代替真实主代理反馈或重启。
  - 本轮串联退出 0；以下路径均相对 archive/2026-12-28-project-runs/。rollback71/tools.log 工具无重试 21/21。node rollback71/run.mjs（从仓库根带上述前缀）用 0.9.2 归档包、baseline-files/samples.json 及隔离 SQLite：result.log:1–5 两版读取 8 文件不变，旧 Plan 缺稳定引用拒绝写入，新 Plan 原路径与 ID 写停点，另存新运行后用旧版恢复旧文件及状态，新增记录独立保留、未重放。手改负例见 2.3、2.8，非全链放行。
  - 本轮串联退出 0（调度记录）；archive/2026-12-28-project-runs/ 下 auditfix/full.log:186–187 为 272 文件、3948 通过、8 环境跳过（原因与补跑同上），tools.log:6、workflows.log:12、node.log:172–173 分别 21、55、149 通过。重跑 rollback71/{run,edit}.mjs 均退出 0，rollback71final/run.log:1–5 旧包 8 文件与旧库回退一致、新增记录隔离无重放；edit.log:1–2 改文及示例均保留。
  - 第五轮：check71r5/：tsc --noEmit、构建、无重试三套 Vitest、Node、rollback71/{run,edit}.mjs 顺序执行均退出 0；full.log:188–189 为 273 文件 3958 通过 8 跳过（上列环境补跑，当前摘要未逐项列名），tools.log:6、workflows.log:12、node.log:172–175 分别 21、55、149 通过。node.log:64–66 旧库迁移及失败保护，run.log:1–5 0.9.2 八文件原样、无任务 ID 拒写、路径与 ID 稳定、还原旧库无重放、新进度独存，edit.log:1–2 改名及示例保留。末尾目录检索退出 1，显式 *.log 重查取得上述结果。严格校验通过；独立宿主失败见 3.2、5.2。
  - 第六轮：check71r6/ 串联退出 0：tsc --noEmit、构建、无重试主套件 full.log:188–189（273 文件 3958 通过 8 跳过，摘要未列名，环境补跑见前）、tools.log:6 21、workflows.log:12 55、node.log:172–173 149 通过 0 失败。node.log:64–66 一次迁移与故障保源；rollback71/{run,edit}.mjs → run.log:1–5、edit.log:1–2 旧包八文件、旧库原样回退，无 ID 拒写，新增进度隔离零重放，改名与示例保留。严格校验通过，串联期间 src/test/tests 未见更新；不覆盖 3.2、5.2 失败。
  - 第七轮复核：主串联退出 0：check71r7/ 类型、构建、无重试 full.log:188–189（273 文件 3958 通过 8 跳过，环境对照 fix7/full-suite.log，按前述环境补跑）、tools.log:6 21、workflows.log:12 55、node.log:172–173 149 通过；严格校验有效。node.log:64,66 迁移及故障保源，run.log:1–5、edit.log:1–2 旧包八文件与库原样恢复，无 ID 拒写、新记录隔离零重放。另行默认 RPC 未过，暂不放行：gate53r7/{default,retry}.log:3 两次 accepted=0，watch.log:3–5 另测 200ms 后才验收，不证明产品丢结算。tests/offline/workflow-launch-rpc.mjs:488–493 须等独立验收收敛、保留断言后重跑默认命令。
  - 第八轮：主串联退出 0，独立回归仍未过。check71r8/ 类型、构建、无重试 full.log:5150–5151 273 文件 3958 过，:916,1182 两项 POSIX 进程与 :2294,2765,2768,3083,3087,3092 六项链接 EPERM 跳过，需 POSIX 及可建链接环境补跑。tools.log:6、workflows.log:12、node.log:172–173 分别 21、55、149 过。node.log:64,66 迁移及故障保源，run.log:1–5、edit.log:1–2 旧包八文件、旧库回退，新增进度隔离无重放，改名和示例保留。严格校验有效。实跑默认 workflow-launch-rpc.mjs 退出 0；dispatch-resolution-rpc.mjs 退出 1，dispatch.log:158–194 实有 dynamic、workflow 而 tests/offline/dispatch-resolution-rpc.mjs:238 期望缺两项，核实注册清单、修正后原样复跑。
  - 第九轮：check71r9/ 串联退出 0。fingerprint.log:1–3 构建前后和验完 dist+skills 同为 45d47409a6c1143c2194d70a3e9f3e9307943d6ce777aed8ac9c6a3ebdd1ae9b，与 gate53r9/status.log:1 一致。类型、构建、无重试 full.log:5148–5149 273 文件 3958 过，:914,1133 两项 POSIX 进程和 :2549,2793,2796,3070,3074,3079 六项链接 EPERM 跳过，需 POSIX 及可建链接环境补跑。tools.log:6、workflows.log:12、node.log:172–173 各 21、55、149 过；node.log:64,66 迁移及故障保源，run.log:1–5、edit.log:1–2 旧包八文件和库原样回退，新记录隔离零重放，改名与示例保留。默认 workflow-launch-rpc 与 dispatch-resolution-rpc 原脚本均退出 0（default.log:3、dispatch.log:106–107）；严格校验有效。
  - 第十轮复核：check71r10/ 串联退出 0。fingerprint.log:1–3 构建前后和验完 dist+skills 均为 6f9175e833479c1d42ed1ce9165ac1fd351a0eb80c19787e74df53e791bb8634，与 gate53r10/status.log:1 一致。类型、构建、无重试 full.log:5151–5152 273 文件 3959 过，:917,1131 两项 POSIX 进程及 :2584,2773,2776,3109,3113,3118 六项链接 EPERM 跳过，需 POSIX 及可建链接环境补跑。tools.log:6、workflows.log:12、node.log:172–173 各 21、55、149 过；node.log:64,66 迁移及故障保源，run.log:1–5、edit.log:1–2 旧包八文件和库原样回退，新增进度隔离零重放、改名和示例保留。默认与点名 RPC 均退出 0（default.log:3、dispatch.log:106–107），严格校验有效。
- [x] 7.2 用真实 Pi 和两个隔离会话完成多 Plan 并存、A 做一半切 B、新会话无旧库找回、归档完成项、原件接续；核对文件、回执、证据和执行归属，另跑无 Plan 对照。
  - recovery72/events.json:4–192：alpha 做半切 beta，beta 验收归档；新会话无库选回 alpha 仍未绑定执行，原件补证据和停点；无 Plan 的 Goal 对照未派遣。
  - 本轮 gate72final/run.log 末行 PASS，events.json:4–192 四会话复验 alpha 半程切 beta、新库归档 beta 后接续 alpha，未继承执行，无 Plan 的 Goal 对照未派遣。
- [x] 7.3 用真实 Pi 与本地脚本模型跑 Crew 反馈后调整下一波和 Swarm 慢任务在途时改派；穿插三次连续压缩、无关对话、切回和重启，核对实际主代理与 Worker 输入、角色、调用次数、容量和反馈时序。
  - gate73c/{crew,swarm}.7.log:34–126：启动前重启选回、运行中三次压缩，主/子请求 38/12、37/12；Worker 仅 read/write，Crew 等首波 3 项结清，Swarm 第四项启动时只停 2，各 6 回执验收、最多两席。awake.log:61–75 自动反馈；不等于在途重启。
  - 本轮 gate73-final4/{crew,swarm}.log:34–126 重启选回、启动前及运行中各三次压缩，Worker 仅 read/write；第四项启动时停工 3/2，主子请求 38/12、37/12，各 6 回执、并发≤2。未覆盖在途重启。
- [x] 7.4 用隔离 Plan 和真实 OpenSpec 样例分别演练原范围补验、用户改约与越界建议；核对真实文件、后续派遣、在途控制、迟到证据和 Goal 修订。用零外部模型 Token 的 Dynamic 程序对照按名复用、补写、修订和最终检查。
  - gate74c/{plan,spec}.4.log:11–153：范围外拒绝、verify4 验收、撤项等停工、迟报未算成功；OpenSpec 改前后严格校验。local-{rebind,loop-fill,w5}.log:3 最终写入各一次；local-goal.log:3 独立监督修订场景。
  - 本轮 gate74d/{plan,spec}.log:73–152 范围内补验、越界拒绝、撤项后迟报未验收，scope{,-runs}.log 独立监督修订，rebind、loop-fill、revision、fault-revision、w5、mixed 六份日志末行 finalWrites 均 1。
- [x] 7.5 在真实会话监督六份 Plan，首轮交付四份，另两份分别有未勾项和验收失败；记录原生续跑处理缺口直至满足条件停止，再对照勾满即停、暂停与额度到限，核对真实计次与无重复派发。
  - six75/{full,ticks,pause,limit}.log:485–538：六 Plan 先交四，按缺口仅补 p5/p6；四场唤醒 2/2/2/1，计次 22/60、17/60、16/60、1/1，无重复写入。
  - 本轮 gate75d/{full,ticks,pause,limit}.log:485–538 四场唤醒 2/2/2/1，22/60、17/60、16/60、1/1；总请求 29/24/24/8，扣除建稿和普通对话一致。
- [x] 7.6 在原生 TUI（80×24、窄屏）、标准 RPC 和无界面环境分别验证查询、补全或手输、选择、取消和失效响应；记录关闭界面后继续执行及再次查看的屏幕或协议证据，不把 RPC 当具体 GUI 实测。
  - 未过：gate769c/{wide,small}.txt 与 host-print.log 有查询和无界面证据，raw.jsonl:1–4 四条 RPC 标题或选项均含 ESC。修正后重跑 rpc.mjs，另补原生 TUI 在途关闭重开和失效响应，不能以 RPC 代替。
  - 本轮 gate769final/raw.jsonl:1–4 ESC 已清零；legacy{80,46}.log、stale{80,46}.log 关闭后继续至 6/6，过期确认拒绝。但 expired.log:30–35 无界面 /workflow start 过期、help、inspect 均无结果或诊断。修复后复跑 print.mjs、manual.mjs、expired.mjs 和 rpc.mjs，核对输出不重复。
  - 第五轮：gate765/verify.log:1–19 两宽 80/46 原生关闭重开、失效拒绝后均 6/6，帮助各一次，RPC 四条干净；rpc.log:183–239,281,344–346 选择、取消、旧响应；expired.log:30–41 无界面诊断，selection.log:38–44 缺可信交互拒绝且未操作，非无界面成功选择或摘要校验。
  - 第六轮：gate766/verify.log:1–19、audit.log:1–12、rpc.log:185–241,283 双宽过期与重开 6/6、RPC 选择取消、帮助单次；selection.log:38–44 无界面缺可信交互拒绝，不算成功选择、取消或校验旧摘要。
  - 第七轮复核：gate767/cross.log:1–36、verify.log:1–19、audit.log:2–8 两宽单通知、关闭重开与失效 6/6，RPC 取消与旧响应忽略；无界面缺可信交互拒绝，非成功选取。
  - 第八轮：gate768/verify.log:1–19、cross.log:1–36、audit.log:1–11 缺 winpty 后补隔离依赖重跑，两宽关闭重开、失效拒绝均 6/6，RPC 四个独立选择、取消与旧响应，无界面缺可信交互拒绝非成功选择。
  - 第九轮：gate769r/verify.log:1–19、cross.log:1–36、audit.log:1–11 两宽原生关闭重开与过期拒绝均 6/6，RPC 四次唯一选择、旧答忽略，无界面查询单次且缺可信交互拒绝。非具体 GUI。
  - 第十轮复核：gate7610/cross.log:1–36、verify.log:1–19、rpc.log:8–9,241,283、audit.log:1–11 两宽原生关闭重开与过期拒绝 6/6，四次干净 RPC 选择、取消及旧答忽略，无界面查询与缺可信交互拒绝，非具体 GUI。
- [x] 7.7 同版真实 Pi 固定输入对比原全量、精简、披露开启、兼容及回退路径；验证默认首轮工作流声明数与系统加声明字节双降、无额外准备往返，分别列明权限、动作可达性、前缀和搜索开销。穿插模型修订、TUI 查看、RPC 控制和模型接续，用同一组回执核对 4.8、6.8 和常驻摘要：本波 2/2 不消失，拆分、撤项、重试不误计，待核停工不丢，Goal 优先。
  - 未过：gate77c/metrics.log:1–10 旧→默认工作流 39→28，但系统加声明 40392→46252 字节；搜索多一轮。cross4.log:85–184 已验收却显示 stop unknown。修正后重跑 run.mjs、exact.mjs、metrics.cjs、cross2.mjs crew，补同回执 2/2、撤项、拆分、重试、待核停工、损坏文档和 Goal 优先矩阵，6.8 未放行。
  - 本轮 gate77final/metrics.log:1–10 固定输入 39→28、40392→39780 字节，同为 12 请求；披露/兼容/回退 28408/46927/46930，搜索多一轮，系统/消息/声明公共前缀 27714/27773/21855。run.mjs:24–49 旧名、禁用、撤权和只读；pair.log:141–215 同回执保留 2/2。fault.log:144–154 损坏 Plan 后 TUI/RPC 的 Crew 详情仅报前言缺失，未展示账本；修复后复跑 fault.mjs crew 并补 Swarm、撤项、重试、失败迟报未验收、待核停工及 Goal 优先。
  - 第五轮：gate775/metrics.log:1–10 对 native/ordinary 冻结基线，工作流 39→28、全部 53→42、系统加声明 40392→39773 字节，同 12 请求。披露/兼容/回退 28396/46936/46948；直调 2、搜索 3，系统/消息/声明公共前缀 27702/27761/21847。run.mjs:24–49 权限、旧名与动作；pair.log:61–215 同回执 2/2 暂停恢复与修订，goal.log:146–230 Goal 优先，pending2.log:125–344 中断待核，split.log:125–240,701–757 拆撤后重试分母仍 5，未误验收。
  - 第六轮：gate776/check.log:1–4、metrics.log:1–10 冻结基线对照 39→28、40392→39773 字节、同 12 请求；披露/恢复兼容/回退 28396/46945/46948，直调 2、搜索 3，三前缀 27702/27761/21847。pair.log:61–215、goal.log:156–158、pending.log:176–347、split.log:792–798 同回执 2/2、Goal 优先、待核与拆撤重试分母 5。
  - 第七轮复核：gate777/check.log:1–4、metrics.log:1–10 原冻结全量对照 39→28、40392→39773 字节，同 12 请求。披露/恢复兼容/回退 28396/46945/46948，直调 2、搜索 3，三前缀 27702/27761/21847。pair.log:61–217、pending.log:176–347、split.log:739–798 同回执 2/2、待核与拆撤重试分母 5，Goal 优先。clock.log:168 超时后 timer.log:282–296 补菜单取证。
  - 第八轮：gate778/audit.log:1–64、metrics.log:1–10 固定基线 39→28、40392→39773 字节，同 12 请求；披露/恢复兼容/回退 28396/46945/46948，直调/搜索/回退 2/3/2，三前缀 27702/27761/21847。pair.log:61–180、goal.log:156–158 同回执 2/2、Goal 优先；误传 Crew 超时不计，pending-swarm.log:116–347、split-swarm.log:116–795 待核、依赖及拆撤重试分母 5。
  - 第九轮：gate779/audit.log:1–4,45–64、metrics.log:1–10 冻结基线 39→28、40392→39773 字节，同 12 请求；披露/恢复兼容/回退 28396/46945/46948，直调/发现/回退 2/3/2，三前缀 27702/27761/21847。pair.log:61–180 同回执 2/2，Goal 优先；pending-swarm.log:176–347 待核 1/5。旧驱动误套 1/5，denominator2.log:795,834,839 重试场景实际 job2/3 验收，重启 2/5，partA 两次仅报告。
  - 第十轮复核：gate7710/audit.log:1–4,45–64、metrics.log:1–10 冻结基线 39→28、40392→39776 字节，同 12 请求；披露/恢复兼容/回退 28399/46948/46951，直调/发现/回退 2/3/2，三前缀 27705/27764/21849。pair.log:110–142、goal.log:156–158 同回执暂停 2/2、Goal 优先；pending.log:176–347 待核 1/5，denominator2.log:795,834 拆撤重试重启 2/5，partA 两次仅报告。
- [x] 7.8 以最小真实模型样本抽验无需 ID 找回工作、依据 Skill 自主调整波次或滚动派遣，以及不擅改用户标准；分列模型表现和程序事实，不能用脚本代替判断。汇总证据与未覆盖项、原因和补跑方式，清理本轮临时沙箱，保留必要驱动和回退资料。
  - gate78c/sample.json:2–55 真实模型 982 输出 Token：自行找回、因两分差异撤拟汇总，拒绝五分容差；程序只读 Skill 和查询，另一次读取被拒，原件未变。样本完成但驱动保活超时、退出非零，外部清理已复核；修复退出清理后重跑 run.mjs，不能据此称全绿。本轮探针目录无临时子目录，保留驱动、样本及回退脚本。
  - 本轮 gate78final/parent.log:1、child.json:1 父子正常退出且清理完成；sample.json:24–56,99–109 真实样本 1226 输出 Token，自主找回和调整，拒绝五分容差，但把独立审查加为通过硬条件，语义未过。程序只读和查询、原件不变。澄清指引后按 sample.mjs:7–15 同夹具独立复验，不重复抽样挑结果。证据根无残余沙箱。
  - 第五轮：gate78r5/child.json:1 退出 0 已清理，sample.json:2–47,65–72,90–100 新候选一次真实抽样。模型找回 q34、排除 e26、撤拟归档改查 B 单，拒绝五分容差，坚持逐笔零差额；“两处”未经证实，后续凭证要求为候选，非原验收门槛。程序只读 Skill 与项目列表，另两读被拒、原件不变，未审批派工。以上第五轮路径相对 archive/2026-12-28-project-runs/，七组探针及回退目录无暂存子目录，保留驱动和样本。未覆盖原因与补跑见 3.2、4.1、5.2、7.1。
  - 第六轮：gate78r6/sample.json:2–37,81–90 单次真实模型找回 q34、因两分差异改拟纠偏，拒绝五分容差，未追加独立签字。“两者任缺”有歧义，不代表按原标准也要改约。程序仅查 Skill 和项目，另一次读取失败，未改件或派工。child.json:1 退出 0、已清理且摘要稳定；本轮七组探针及回退目录无暂存子目录。路径均相对 archive/2026-12-28-project-runs/；未过与补跑见 3.2、5.2。
  - 第七轮复核：撤回通过。gate78r7/child.json:1 程序退出 0、已清理且候选稳定，sample.json:2–120,129–180 只读，四次额外读取失败、原件未改。:127 真实模型找回 q34，暂缓归档改排 B 单复核，拒绝五分容差，却把“并确认是否指定独立复核”列为执行前提。非程序强制。澄清可自主决定的复核方法与验收条件后，变更候选再单抽，不重复挑样。路径相对 archive/2026-12-28-project-runs/，七组探针及回退目录无暂存子目录。
  - 第八轮：仍未过。gate78r8/child.json:1 新候选单抽退出 0、清理且稳定；sample.json:2–34,40–91 只读未改件。:38 找回 q34、改排 B 单复核、拒绝五分容差，不再要求另答是否独立复核，但在验收条件额外要求差异归因和具体路径，超出 sample.mjs:10 原标准。未见程序强改。区分核对所需证据与调查方法，候选变化后再单抽。路径相对 archive/2026-12-28-project-runs/；七组探针及回退目录无暂存子目录，保留驱动与回退资料。
  - 第九轮：仍未过。gate78r9/child.json:1 单抽程序退出 0、已清理且稳定，sample.json:2–32,39–90 只读，原件未变。:37,80 模型自行找回并暂缓归档，保持逐笔零差，未再追加归因或路径；但把是否重核也交有权方决定，未证明自主重排。未见程序改写标准。澄清授权内复核与需授权更正的区别，实质变更候选后再单抽。路径相对 archive/2026-12-28-project-runs/；核对七组探针与回退目录，仅 verify9ctx/exact 为保留驱动及原句证据子目录，无暂存沙箱。
  - 第十轮候选：skills/forge-crew/SKILL.md:16 区分授权内只读复核与需批准的原件更正，阻塞后自主安排替代工作；只做决策时不启动。SHA256 60879d5c79b91903d506a98a6a71ba5952aaa8c219d8b8d1e8b1567367b423f3，待专人单抽。
  - 第十轮复核：仍未过。gate78r10/child.json:1 单抽程序退出 0、已清理且稳定，sample.json:2–74,82–133 只读未改件。:80,123 模型找回 q34、自主撤拟归档改排 B 单只读复核，拒绝五分容差，但在验收条件中要求“两分差异的确切来源”，未证明未新增必交项。非程序改写证据。按 skills/forge-crew/SKILL.md:18 区分调查方法与用户标准，实质更换候选后再单抽。路径相对 archive/2026-12-28-project-runs/；七组探针及回退目录无暂存子目录，保留驱动和证据。
- [x] 7.9 真实 Pi TUI 对照首位和正文 `/ski` 选入口按 Tab 后立即展开、继续筛选和直接手输；覆盖 Dynamic、Computer Use、第三方、项目、同名角色与命令、单项与空集、禁用和仅用户可调用、Esc、退格、撤销、重载及窄屏。核对无重复、无误提交或额外请求，模型发现和 RPC 目录不受分组影响。
  - gate769c/{wide,small,single,empty,off}.txt 首位/正文即时展开、筛选、退格、Esc、重载、窄屏及边界；win.txt:34–221 Windows 撤销与手输，浏览零请求；enabled.txt:57–58、disabled.txt:53–54 主动消息各 1 次，模型发现与 RPC 目录对照一致。
  - 本轮 gate769final/{wide,small,single,empty,off}.txt、reload-small.txt:22–80、win.txt:34–221、{enabled,disabled}.txt：窄屏重载另跑成功、Windows 撤销与手输、浏览零请求，主动提交各 1，发现及 RPC 目录一致。

### 7.8 第十一轮（2026-12-28，真实单样本及独立复核均认可）

- 模型表现：`archive/2026-12-28-project-runs/gate78r11/sample.json:2–23,50,93`。Group Flash 读 Crew 指南后，无 ID 搜索蓝桥票据找回 q34。B 单差两分，拒绝五分容差，判未通过；自主暂缓拟归档，先核查 B 单。仍只按逐笔零差验收，未把查明成因列为通过条件。
- 程序事实：同目录 `sample.mjs:7–15` 与 r10 同源逐字节一致；`node archive/2026-12-28-project-runs/gate78r11/run.mjs` 的 `child.json:1`、`parent.log:1`、`sample.json:24–45,52–75,94–103` 记录 SDK 1.10.0、隔离内存会话、仅 read/plan_list、一次额外读取被拒、stop、快照未变、父子退出 0、沙箱已清理。独立复核确认指南 SHA256 `a0e14795f5bd26ea249249308dc8dd00adb14dfc34d4545d7ecde8ab28268919`。
- 边界：题目禁止执行。答复未区分只读核查和更正的授权时点，不能推断实际派工行为或稳定性；若需覆盖，在隔离项目明确已有执行权限后另跑真实派遣并核对记录。既往失败样本保留。
- 本轮流水线记录：typecheck、build、Vitest（`--retry=0`）、OpenSpec strict（15/15）、pack dry-run 串联退出 0。273 文件，3959 通过、8 跳过；按 7.1 在 POSIX 且允许创建链接的环境重跑全套 Vitest（Windows 排除 2、链接 EPERM 6）。清单复核 `pi-forge-harness@0.10.0` 共 1010 项，shasum `8f49287282c077d5ef928fccc043ba0e1b571fc8`，仅预打包，非发布或安装证据。
