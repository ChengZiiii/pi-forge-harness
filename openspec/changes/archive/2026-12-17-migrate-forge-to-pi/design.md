## Context

2026-12-16。旧 Forge 0.37.1，forge-tui-subagent-config / 3f6c678，工作树非干净，HEAD 不能代替实际文件。Computer Use 0.6.0。当前 Git Bash PATH 未找到 pi、paseo，不代表未安装。以下是静态审计，不是宿主测试。

## Goals / Non-Goals

主会话只负责治理和验收，Pi 执行模型与工具，Paseo 负责交互。不同客户端展示不改变执行事实。不移植 OpenCode 服务发现、全量历史、RPC 桥，不引入 OMP、多客户端写入或内建 OpenSpec。旧 pair WebUI 设置页未批准；窄窗、符号链接和旧宿主验证仍单独列账。

## Decisions

### 源码选型（npm 固定包内路径，行号为审计入口）

|来源|采用与舍弃|许可证与验收|
|---|---|---|
|@earendil-works/pi-coding-agent 1.10.0|宿主 API，由基座调用公开 createAgentSession；dist/core/sdk.d.ts:10–67 提供工具和加载器选项，extensions/types.d.ts:841–845 有两种结算事件|MIT 元数据，包未见独立 LICENSE；核对上游声明。用真实子会话证明模型、取消和工具隔离|
|@groeponline/pi-agent-orchestrator 0.19.1|主源码基座，直接合并改造 src/agent-runner.ts:508,564,734,800 的订阅、取消、加载；agent-manager.ts:447,1018 父取消和清理。保留 orchestration-dispatch.ts 派发链，在原实现上修正内存会话恢复和模型覆盖，不另写 runner|MIT / GroepOnline；测创建中取消、异常退出和资源清理|
|pi-dag-workflow 0.7.5|src/{goal,agents}/domain/owner.ts:116,147 分别参考 pendingWake 和代次；不引进另一套 Plan 互斥规则|MIT / pi-dag-workflow contributors；重载过滤旧回执|
|pi-messenger 0.15.2|crew/state-autonomous.ts:9,49 波历史和 PID；crew/agents.ts:65,299 Windows CLI 和终止仅作对照，不复用进程执行器|MIT 元数据，包未见 LICENSE，不复制；同目录两会话及波次测试|
|pi-subagents 0.90.0|src/runs/shared/child-session.js:389,548 取消和 SDK；background/completion-replay.js:112、result-watcher.js:381 参考重放校验，不安装第二执行器|MIT / Nico Bailon；结果落盘后崩溃再投递|
|pi-goal-x 0.36.4|extensions/goal-events.ts:281、goal-startup.ts:41 参考旧续跑拦截；storage/file-lock.ts:80 的 TTL 不证明写入已停|MIT / Lucas；停止后迟到唤醒无效|

以 Orchestrator 固定版源码作为维护分支起点，保留 MIT 声明和原测试；不将其作为并列插件加载。直接合并 src/ui/agent-dashboard.ts、agent-list-views.ts、dashboard/swarm-section.ts、agent-wizards.ts 及依赖，让原面板读取同一账本，手动向导写入同一配置。蜂群显示和创建向导不等于完整编辑器，先盘点再补缺。其余四包表中为候选位置，优先合并现成模块及测试（含 Goal X 的 extensions/widgets/goal-dashboard-* 和 Subagents 回执重放），不引入第二执行循环。逐项记录直接使用、改造或不采用的源码依据；只有许可、兼容性或行为缺口有证据时才新写。保留上游版本、补丁和升级回归记录。发布包不能提供完整测试基线；引入前核验固定版本对应上游测试、完整许可、文件头、转依赖与完整性，记录来源、哈希、改动及声明；升级重跑同一矩阵。旧两包 package.json 均标 MIT，移植前逐文件记录工作树 SHA-256 和版权。

### 旧行为到 Pi 的对应关系

|入口（同前缀合写）|复用候选与替换|回归依据|
|---|---|---|
|/plan → plan_write/tick/approve/close/reopen/discard|src/plan-file.ts 格式与冻结校验；approve 只能消费可信决定|plan-file、版本变化和重开|
|/goal → goal_write/check/complete/pause/resume/discard|goal-file.ts 状态，替换 60/480 分钟限制、完成弹窗与空闲判定|goal-file、虚拟时间和旧预算|
|/crew → crew_begin/close|crew-gate.ts 波次规则，不解析宿主文本|crew-gate、返工挡住下一波|
|/swarm → swarm_begin/update/status/close|swarm-scheduler、swarm-ledger；从 swarm-native/refill 仅取规则|swarm-scheduler/ledger/store、快慢补位|
|forge_sync|替换为配置重载和有效值反馈；forge-config、forge-config-edit、roster-compile、dispatch-depth|项目覆盖、冲突编辑、真实子会话参数|
|搜索、权限和检查|search-*.ts 适配 grep 与文件匹配；run-check、proc、shell-select 保留有界执行|search-* 双引擎、取消、只读、超时|
|computer_status、computer、Skill|driver-resolve、contract、mcp-client、capture、tool、safety；session、shared-driver、lifecycle、event-correlator 改接 Pi 事件|unit/wiring 夹具 + 两进程争用与隔离窗口|

### 执行和恢复

- 用户数据根默认 `~/.pi/forge/v1/`，测试可独立指定。按规范化 worktree 和会话分区；项目材料与会话绑定分表。采用本机 SQLite 事务协调同用户多进程，跨项目按实际路径检查资源，桌面锁按桌面标识共享。先验证目标 Node 的 SQLite 能力；不可用时阻断受影响执行，不降为内存锁。账本不进仓库。旧文件只按显式选择只读引用或复制成带来源的未激活材料。
- 事务预留 run/task/attempt/dispatch、控制代次和资源；创建受限子会话，绑定 session 并订阅后才 prompt。启动前再验代次；失败区分未启动和不确定。单一主控按版本条件提交，结果与待投递记录同事务落盘，以回执 ID 和完整尝试身份去重。投递后由父端确认消费，重启只补未消费通知，不重放工具。报告释放计算席，写入停止与验收分别决定资源释放和依赖解锁。
- agent_end 仅记观察；before_settle 检查队列和自建 Worker，settled 与持久回执都触发同一重算。先记唯一待唤醒，再通知，消费前重验授权、预算、压缩、重试与排队输入。观察失败立即标未知，首次失败起 60 秒内有限重查，到限转阻塞。旧控制代次失效不能证明旧写入停止。
- 工具按角色白名单构建，禁止自动发现额外扩展、MCP、递归主控。主会话也拦截工具及 Shell 旁路；不能证明只读则拒绝，无法限制的写命令须独占覆盖范围或拒绝。RPC 命令来源不可证明时使用与对象、摘要、代次绑定的一次性可信交互；无通道则阻塞。桌面审批不持锁，获批后锁内复核目标与快照。

## Risks / Trade-offs

- SDK 子会话可能没有 Paseo 原生卡片 → 用真实 v0.21.5 基线验证，单列 Forge 状态、客户端显示、父通知；禁止冒充其他扩展。停止或审批不可达阻断对应能力。
- Windows 路径别名、子进程仍写入、桌面独占不明 → 保守保留冲突声明，不靠 PID 或超时解锁。无隔离桌面不得试用用户窗口。
- 脚本模型只能证明执行路径 → 隔离凭据并拒绝外网回退，统计外发；测试禁止调用任何真实模型（含免费、本地推理和生成向导背后的模型），只用预录或脚本响应，核对模型上游请求数和真实推理 token 均为零；不声称验证模型理解质量。

## Migration Plan

按 tasks 顺序从真实 Pi 最短链路扩展到组合和桌面，再用同一候选走隔离 Paseo、打包安装、重启与卸载。未通过不得切生产。回滚先停止新派发、对账并确认在途写入停止，卸载隔离扩展，保留数据供核查，确认原工具恢复；旧项目无需回写。包名、分发及 Git 初始化不在此次立约中决定。