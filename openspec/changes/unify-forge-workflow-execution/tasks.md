# 实施清单：先后端，后前端

先读 [开发约束](../../../docs/forge-integration-design.md) §§1–4、17–21 和 [决策与判据](design.md)。必须另获开工授权，不能把这份清单当作授权。用户环境、发布、推送和 OpenSpec 归档不在范围。

**换手必读：** 从最早缺证或未勾的编号恢复，而非从最新聊天摘要恢复。按 §19 对应阶段读完指定章节和规范场景，检查依赖与工作树。每项先实测后勾，在紧接任务下方按 §19 格式缩进两空格记 `证据：`，未完记 `进度：`，关口逐行记 `验收：`。只改勾选和这些记录，不改约定来迁就实现。换手与阶段交接按 §21 运行只读核对并复查实测。缺证、跳过或失败的行为不可勾为已通过；阶段关口未通过不跨阶段。下文 R/A/P/F/G/U 对应 §20 的必验行。

## 1. 基线与复现

- [x] 1.1 核实项目、分支、工作树、前置加固差量与旧 D6；记录实际 HEAD、构建来源和正式/候选包完整哈希，证明无混用。按 §21 核对实施与本地提交授权，在独立分支核实已有或单独保存未勾的七份约定文件，记录不可变基线完整提交号，运行只读核对；未获对应授权不要代为提交。
  证据：基线/分支/构建=ddf99db → feat/unify-forge-workflow-execution / 正式39a6a88ab274629f069f23fab6df1ddaa722ed505c0893a88cab52c4ffc0c1b8 / 候选7aac27b30beb514fd7f728d18c9de81b1b38d33db9fd6e6dde9453e4610c63e9 | 范围=七份约定文件（docs/forge-integration-design.md + openspec/changes/unify-forge-workflow-execution/） | 命令=git rev-parse --show-toplevel; git status --short -uall; sha256sum artifacts/*.tgz | 观测=项目根正确、基线提交791c8b5保存未勾七文件，工作树仅此文件；包哈希与文件名一致 | 定位=本行、791c8b5 | 后续=1.2
- [x] 1.2 建立可复用的临时 HOME、Pi agent 目录、数据根、工作目录、脚本 provider 与网络守卫；运行一次空会话，断言无真实推理、无外发、无真实配置写入。
  证据：基线/分支/构建=feat/unify-forge-workflow-execution / Node 24.14 / Pi 1.10.0 | 范围=tests/offline/empty-session.mjs（复用 hardened-env.mjs + provider.js + network-guard.cjs） | 命令=node tests/offline/empty-session.mjs → exit 0 | 观测=offline-script 2 messages、totalTokens=0、outbound=0、真实 ~/.pi/agent/settings.json 哈希 unchanged | 定位=empty-session.mjs | 后续=1.3
- [x] 1.3 记录 typecheck、三组无重试 Vitest、Node 测试和现有离线链路的基线；逐项区分已有失败、跳过和新增预期失败，确保夹具读取本轮构建。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution | 范围=基线回归 | 命令=npm run typecheck → 0；vitest root --retry=0 → 118 files 1932 passed 6 skipped；forge-tools → 19 passed；workflows → 36 passed；node --test tests/*.test.mjs → 62 pass | 观测=全部通过，无新增预期失败；本轮新夹具读取 src 或先 npm run build 的 dist | 定位=/tmp/vitest-root.log、/tmp/node-test.log | 后续=1.4
- [x] 1.4 固化 R01/R02、A01/A02、P01、F02/F03、G01/G02 的最小反例；逐例记录实际错误或已修复的证据，不能以历史报告代替。每个命中预期的失败指向 2.8、3.12、4.6、5.8 或 6.6 对应复验关口。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / dist 构建 | 范围=archive/2026-12-17-unify-execution/baseline-repro.mjs | 命令=node archive/2026-12-17-unify-execution/baseline-repro.mjs → 0 | 观测=A01 auto→crew/crew→crew/swarm→swarm；P01 AgentBlocked=true；F02 completed+not_executed 且原文命中→accepted；F03 单任务 tick 后 plan_close→done 且 dispatchAfter=0；G01 first/second dispatch 均=1；G02 两次 get_subagent_result→noProgress 1→2；A02/R01/R02 基线受限部分在 3.4/2.5 用真实角色夹具补齐 | 定位=baseline-repro.mjs 输出、dist/forge/reconcile.js、dist/extension-main.js:637-639 | 后续=分别转 2.8/3.12/4.6/5.8/6.6

## 2. 账本、恢复和数据兼容

- [x] 2.1 先只读识别旧库、当前库和未来版本，准备一致性备份及回退副本；R04 验证备份失败、存在未停写记录时不篡改状态或强行升级。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / src/forge/ledger.ts 当前工作树 | 范围=tests/ledger-v2.test.mjs R04（schema 识别、备份、失败不篡改） | 命令=node --test tests/ledger-v2.test.mjs → 8 pass 0 fail | 观测=旧库先只读识别并 VACUUM INTO 备份+integrity_check=ok 后单事务迁移；未来 999 版本只读诊断且文件哈希不变；未停写旧库/备份目标占用/迁移故障均拒绝且源哈希与表不变 | 定位=legacy ledger migrates once / future schema version / legacy unstopped attempts tests | 后续=2.2
- [x] 2.2 增量持久化稳定工作流身份、归属、任务认领、历史证据引用、模式及决定版本；R04 验证事务中断与二次迁移计数、引用和预算不变。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / src/forge/ledger.ts | 范围=workflows.workflow_id/state_version、workflow_transfers、decisions、session_modes、attempts 证据列 | 命令=node --test tests/ledger-v2.test.mjs → 8 pass | 观测=迁移前后 attempts/receipts/tasks/checkpoints/workflows 引用与计数一致，二次打开不重复迁移；决定重放拒绝、模式 epoch 持久化；注入 after-schema 故障回滚后可重试 | 定位=legacy ledger migrates once / session mode and decisions tests | 后续=2.3
- [x] 2.3 分开排队意向、尝试预留和可选文件声明，建立幂等请求与唯一活动认领；A02/R04 用两个连接竞争，确认一次认领、零声明可追溯。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / src/forge/ledger.ts | 范围=request_intents、attempts.request_id、零 claims 预留、部分唯一活动任务索引 | 命令=node --test tests/ledger-v2.test.mjs tests/ledger.test.mjs → 8+11 pass | 观测=零声明预留成功且 request_id 可追溯；同 requestId/digest 重放返回原状态、冲突 digest 拒绝、独立同文 requestId 不吞；第二连接 acquireControl 被拒、活动任务二次预留被拒 | 定位=zero-claim reservations and idempotent request intents test；two processes compete test | 后续=2.4
- [x] 2.4 拆开初始对账和派发，正常启动及手动控制恢复共用就绪流程；R01 覆盖禁用、失控、重启前 ready/queued 和启动失败不误记 failed。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / src/forge/reconcile.ts reconcileReadOnly+admitReady、extension-main 启动与 recovery control 共用顺序 | 范围=tests/offline/stage2-recovery.mjs R01 + tests/offline/restart.mjs 回归 | 命令=node tests/offline/stage2-recovery.mjs → 0；node tests/offline/restart.mjs → 0 | 观测=r01Positive attempts=1 receipts=1 workerRequests=1 schema=1；r01Locked attemptsForRun=0 taskState=ready owner=fixture-seed newRequests=0；restart 回归 staleOwnerBlocked=true duplicateDispatches=0 dispatchExcluded=true；queued 请求意向由 2.3 持久化并在 3.5 接容量队列后复验 | 定位=stage2-recovery.mjs r01Positive/r01Locked；restart.mjs 输出 | 后续=2.5
- [x] 2.5 以当前控制权验证历史尝试，不改旧代次；R02 验证已停工待验收和已验收待关闭跨重启成功，旧控制者和不匹配回执被拒绝。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / ledger.authorizeAttempt + workflow_transfers 链校验 | 范围=tests/ledger-v2.test.mjs、tests/offline/stage2-recovery.mjs R02/R03 | 命令=node --test tests/ledger-v2.test.mjs → 8 pass；node tests/offline/stage2-recovery.mjs → 0 | 观测=来源控制器移交后 accept 被拒 /transferred/，目标控制器经移交链验收成功且 attempt generation=1 保持原值，accepted_by_run=target；重启后已验收记录与历史回执仍可读；r02Restart attempts=1 receipts=1 newProviderRequests=0 | 定位=historical stopped attempt is accepted... test；stage2-recovery r02Restart/r03 | 后续=2.6
- [x] 2.6 建立未知写入的观察和恢复路径；R02 模拟超时、取消后代仍存活、迟到结果，验证 60 秒披露但不解锁、不重派、不自动验收。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / ledger retainForObservation/observation/recordResult 围栏 | 范围=tests/ledger.test.mjs、tests/ledger-v2.test.mjs、stage2-recovery 观测事件 | 命令=node --test tests/ledger.test.mjs tests/ledger-v2.test.mjs → 11+8 pass | 观测=60999ms 为 unknown、61000ms 为 blocked；期间写冲突持续拒绝，旧代次迟到回执只存事实不置 reported、不自动 accepted，恢复确认后仍拒绝自动验收与重放 | 定位=unknown observation discloses... test；reported writer keeps claims... test | 后续=2.7
- [x] 2.7 原子移交含历史证据的静止对象；R03 验证同名碰撞、活动对象拒绝、中途中断、重复移交与目标会话继续关闭，来源不能再操作。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / ledger.handoffWorkflow 单事务+workflow_transfers | 范围=tests/ledger.test.mjs handoff、tests/ledger-v2.test.mjs atomic handoff、stage2-recovery R03 | 命令=node --test tests/ledger.test.mjs tests/ledger-v2.test.mjs → 19 pass；node tests/offline/stage2-recovery.mjs → 0 | 观测=活动/未停写对象拒绝、目标撞名拒绝、after-delete 注入故障回滚保留来源与唯一对象、重复移交 stale 拒绝；真实 Pi 目标会话加载后 targetWorkflows=1 sourceWorkflows=0 且无重复派发 | 定位=handoff is atomic... test；stage2-recovery r03 | 后续=2.8
- [x] 2.8 在临时磁盘库和真实 Pi 复跑 R01–R04，记录故障点、原始与当前身份、实际启动数、回执数和回退演练结果。
  证据：基线/分支/构建=791c8b5 / feat/unify-forge-workflow-execution / Node 24.14 + Pi 1.10.0 dist 未改源码加载 | 范围=R01–R04 | 命令=node --test tests/ledger.test.mjs tests/ledger-v2.test.mjs → 19 pass；node tests/offline/stage2-recovery.mjs → 0；node tests/offline/restart.mjs → 0 | 观测=R01 attempts=1/锁定启动 attemptsForRun=0/taskState=ready；R02 重启 attempts=1 receipts=1 newProviderRequests=0；R03 原始 generation=1 移交后目标 generation=2 验收 acceptedByTarget=true；R04 备份失败/迁移故障/未来版本/未停写均保留源哈希，失败后可用新备份路径重试成功，回退演练以备份副本 integrity_check=ok 且原计数/引用一致 | 定位=stage2-recovery.mjs 输出；ledger-v2.test.mjs；restart.mjs 输出 | 后续=阶段3（3.5 接容量队列后复跑 R01 queued；5.5 后复跑 R04 写入验收）

## 3. 角色、单次派发与资源协调

- [ ] 3.1 统一可信项目/全局/内置角色解析和有效能力；A06 覆盖禁用、歧义、无效、模型固定、推理 off、继承、上级禁止和扩展注入不扩权。
- [ ] 3.2 加入角色快照与出队撤权复核；A06 记录审批与实际 provider/model、提示、工具、Skills，验证排队中改配置不会静默换人。
- [ ] 3.3 普通 Agent 固定单次派发，兼容读取旧设置并更新说明、健康报告和旧选择项；A01 覆盖四种旧值、关键词、前后台及 Join 不增派、配置未改写。
- [ ] 3.4 所有来源统一准入；移除普通角色默认 cwd 读锁/独占，保留持久尝试；A02 在真实 Pi 并发两个普通可写与一个只读，验证真实启动及零隐式根声明。
- [ ] 3.5 实现真实容量与等待原因，获得容量后才申请必要范围，出队复核；A05 四席三容量叠加其他请求，验证不超额、等待不占文件、暂停及取消不误启动。
- [ ] 3.6 明确声明按规范化物理目标协调，未知范围自动写按工作目录串行；A03 覆盖跨对象、跨连接、同文件、父子、Windows 别名和普通入口不得绕过已知保护。
- [ ] 3.7 保持严格文件工具限域，处理旧内容覆盖、目录和缺失目标；A03 验证严格模式不支持时明确阻塞、越权零副作用、普通新建仍可用。
- [ ] 3.8 将获授权的 Worktree 接入实际工作目录准入；A04 验证并行隔离、脏输入、无 Git、失败不降级、保留未交付现场且不擅自提交合并。
- [ ] 3.9 统一定时、RPC、向导、手动 Steer 和取消的来源、权限与配额复核；A07 验证停用、撤权、跨会话、取消等待及重叠触发。
- [ ] 3.10 为 Resume 和向导修正创建新尝试，复用上下文不复用执行身份；A07 验证旧回执可查、晚到结果不串账、不能安全复用时明确提示。
- [ ] 3.11 接通工作流角色字段、持久化绑定和有界 Worker 执行说明；A06 用预置已验收依赖和三个自定义角色实际派发，捕获子请求，核对目标、子任务、依赖摘要、权限和验收标准，依赖文本不能扩权。
- [ ] 3.12 汇总 A01–A07 的实际 Manager、临时库及宿主证据，核对活跃尝试、队列、文件声明、子会话与真实工具面一致。

## 4. 显式规划与版本授权

- [ ] 4.1 分离文档、会话模式与执行授权，移除任意 draft 引发的全会话限制；P01 覆盖草稿 A、已授权 B、无关开发及旧草稿重载。
- [ ] 4.2 接通显式进入、退出、当前草稿编辑与模式持久化；P02 验证恢复同会话选择、退出仍保留草稿、撤销权限不恢复、其他 session 不继承。
- [ ] 4.3 按最终能力实现规划只读和管理例外；P02 验证可调查、可收回执、可安全退出，Shell、写入、桌面、递归、RPC 和新定时写入均不能绕过。
- [ ] 4.4 贯通严格 reader 与探索搜索两个工具面；P04 验证真实子工具、同名 grep/find、链接去重、外部授权与目标替换，两种引擎均覆盖。
- [ ] 4.5 实现语义版本、可信决定、防重放及仅批准/批准并执行/显式 run；P03 验证改范围需重审、勾选无需重审、过期确认不生效、无 UI 不代签。
- [ ] 4.6 接通 Plan 控制命令、工具与帮助；P01–P04 实测有参兼容、无对象选择、退出不执行、已有独立后台不被取消或触发主模型。

## 5. Crew、Swarm 和完成证据

- [ ] 5.1 基于 3.11 的角色绑定校验 Crew/Swarm 任务图；A06/F01 验证自定义角色、可选声明、非空验收、缺失依赖、环、错误波次和旧任务兼容。
- [ ] 5.2 为实际任务图建立 A06/F01 依赖流转回归用例，先记基线，在 5.8 必须通过：前驱仅报告时依赖任务不启动，验收后子请求仅携带本版本已验收摘要，返工前的失效证据不得复用。
- [ ] 5.3 共用准入与事件，Crew 限最早未结波次，Swarm 按空位补位；F01 在两席六任务中验证慢任务、未验收依赖、返工及真实峰值。
- [ ] 5.4 统一人工与自动验收，核对 status、outcome、必要验证、停工、身份及独立证据；F02 覆盖空执行、原有文本、预算、检查失败和独立无需修改认定。
- [ ] 5.5 原子记录验收与解锁，区分可重试、待决定及未知；F01/F02/R04 验证重复验收幂等、受限返工、未确认写入不自动重放。
- [ ] 5.6 执行层先关闭再结算 Plan 和 Goal，异步检查前后复核版本与取消；F03 验证提前关闭不改变状态、取消后无假通过、合法下层关闭不被上层反锁。
- [ ] 5.7 实现 Crew/Swarm 独立暂停、恢复、停止和验收命令；F04 验证命令实际注册、停止按归属、回执仍入账、恢复不重跑、迟到批准无效。
- [ ] 5.8 按 §10 六任务对照复跑 5.2，核对 F01–F04 全层级、A06 真实依赖摘要、R04 新验收路径中断恢复。比对实际事件和账本明细，确认未使用聊天文本替代权威证据。

## 6. Goal、自动续跑与后端总验

- [ ] 6.1 将队首限制贯通提议、准入和出队，分开监督暂停、执行暂停、解除和停止；G01 验证双目标与独立任务、恢复及 4320/5760 分钟预算。
- [ ] 6.2 以归属明确的新进展事件核算轮次与停滞；G02 验证两轮不同有效回执、重复读取、无关写入、等待中 Worker、无进展和预算耗尽。
- [ ] 6.3 分离结果通知、内部补位与主模型续跑，统一开关和触发资格；G03 统计无 Goal、开关关闭、规划中及暂停时额外主请求均为零。
- [ ] 6.4 提交前重核资格，持久去重并观察实际投递；G03 验证压缩、输入、重试、重启与投递不明交错不重复唤醒，不误消费验收。
- [ ] 6.5 更新离线夹具为显式授权路径，保留旧行为的负面断言；G04 在真实 Pi 逐一核对全部 12 组合及异常路径。
- [ ] 6.6 后端硬门槛：构建后无重试复跑 R/A/P/F/G、现有离线回归和三组 Vitest、Node、typecheck；记录失败与网络计数，核心缺口未解决不得进入 7。

## 7. 验证后再做 TUI

- [ ] 7.1 `/agents` 与 `/forge-pool` 共用角色页及来源切换，保留运行监控；U01 验证两入口同一角色、同一生效路径、搜索与返回。
- [ ] 7.2 实现提供商→模型→推理联动、继承/关闭、工具与 Skills 多选；U01 以真实目录夹具验证手工配置零推理、实际派发生效。
- [ ] 7.3 打通预览、原子保存、版本冲突、重载反馈和高级编辑；U02 验证并发修改不覆盖、未知字段保留、取消零写入、重载失败不报成功。
- [ ] 7.4 提供工作流对象、角色、波次/依赖、执行方式及 Goal 选择，展示队列、证据和恢复；U03 核对操作与实际记录一致，无隐式审批。
- [ ] 7.5 用隔离 TUI 复跑 U01–U03，覆盖中文、窄屏、空列表、无 UI、重复按键；留存可复查的操作轨迹和未验证体验项。

## 8. 总回归与移交

- [ ] 8.1 更新 README、工具提示和来源差异登记；验证所有文档命令可达、旧配置行为有说明、原迁移哈希未覆盖。
- [ ] 8.2 按开发约束 §20 重跑全套构建、无重试回归、真实 Pi 离线矩阵与 OpenSpec 严格校验；核对每行证据、真实加载路径和真实推理为零。
- [ ] 8.3 在隔离环境验证本地候选打包、加载、重启、卸载和回退副本；对账正式包未覆盖、用户安装未变、无外发，失败不得称可发布。
- [ ] 8.4 核对 Git 差异与每阶段本地提交、归档一次性探针、复核红线，汇总未达项、原因与补跑方法；确认未发布、未推送、未自动归档，停止等待用户验收。
