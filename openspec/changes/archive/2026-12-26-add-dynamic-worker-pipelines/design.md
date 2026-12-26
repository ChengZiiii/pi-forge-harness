## Context

现行 `openspec/specs/dynamic-workflow/spec.md` 已定义「封闭程序与类型边界」「唯一调度与固定角色」「统一准入与可取消检查」「分支等待与控制」「持久恢复与产物验收」。真实实现核对结果：

- `src/forge/workflows/dynamic/data.ts`：`Program` 为 `{ v:1, limits, body, final }`，`decode` 限制原始 JSON ≤64 KiB、深度 ≤64、列表 ≤32；`ValueType` 仅 `bool|int|string|module|record|list`。
- `src/forge/workflows/dynamic/program.ts`：`parseProgram` 严格校验字段，步数 ≤256、嵌套深度 ≤8、`map.max` ≤32、`repeat.max` ≤8、`hole` 禁止位于 `parallelMap` 内；`parallel` 上限取 `limits.parallel`。
- `src/forge/workflows/dynamic/engine.ts`：`advanceEngine` 为纯状态转移，实例键为 `[runId, revision, path]`，`active` 仅统计在途 `stage`/`check` 并受 `limits.parallel` 限制；`map` 按输入顺序展开，`inFlight >= step.parallel` 时返回 `pending`（慢项造成队头阻塞）；`parallel` 等待所有分支后汇合。
- `src/forge/workflows/dynamic/dispatch.ts` 与 `runtime.ts`：派工通过 `manager.spawn` 携带 `dispatchId`/`taskId`/`attempt`/资源声明，父级事务内 `reserveChild` 准入、`settleChild`/`rejectChild` 结算，`workerStop` 核对停工证据；回执需通过 `verifyChild` 身份与产物验收。
- `src/forge/workflows/dynamic/bindings.ts`：可信来源提供 `roles`、`groups`、`checks`、`inputs`、`artifacts`；程序候选不得自带角色、模型或命令定义。

因此流水线能力必须作为新的静态类型化拓扑加入现有纯状态机与单一调度链，而不是在运行时创建自由任务或放宽角色绑定。

## Goals / Non-Goals

**Goals:**
- 在冻结的 Dynamic 版本内提供有界、类型化、可恢复的多生产消费 Channel 拓扑，消除 `map` 的队头阻塞场景。
- 复用固定代理池与同 Worker 上下文连续处理，按已验收结果路由至已绑定角色。
- 并发调整、背压、公平、取消、暂停派发与重启对账全部落在现有预算、席位与写保护之内。

**Non-Goals:**
- 不新增用户审批、顶层执行决定或 Goal 语义；不改变 `map` / `stage` / `if` / `repeat` / `parallel` / `check` / `ask` / `hole` 的既有行为。
- 不引入供应商自动退避、失败自动换模、额度恢复、动态角色发现或任意代码求值。
- 不实现与 `add-dynamic-local-steps` 相同的本地步骤要求；两者在 `program.ts` 中以独立新增 Requirement 与独立校验分支并存。

## Decisions

1. **静态 Channel 声明（程序拓扑，不放进运行时状态）**
   在 v:1 程序增加可选 `channels` 表，每项声明 `{ type, capacity, maxItems }`，容量与 `maxItems` 受 `limits.steps`/`limits.attempts` 与 64 KiB 原始 JSON 上界共同约束；`type` 复用 `validateType`。新增独立步骤族：`emit`（向声明 Channel 写入已类型化值）与 `consume`（声明 `channel`、固定 `group`/`role` 池、`routes` 与 `parallel`/`max`）；`routes` 必须为结果记录中某个 `string` 字段的字面量到已绑定组的穷尽映射（含默认路由），不允许表达式或正则。预检单独校验 Channel 名、容量、类型、角色引用、路由穷尽性与无环，任何不合法候选整份拒绝。
2. **有界队列与显式租约持久化**
   Channel 队列、项序号、领取租约与完成状态作为 `EngineState` 的受检字段随检查点原子持久化。生产写入与消费领取均在 `advanceEngine` 中先预留再生成 intent；每项有唯一 `itemId` 与 `claimEpoch`，派工前已落盘，杜绝重复派工。备选的进程内队列被排除，因为它无法支持中断重启与重复恢复对账。
3. **固定代理池与同 Worker 连续消费**
   消费者租约只从可信 `bindings.roles` / `bindings.groups` 取角色，经 `manager.spawn` 建立单个 Worker 上下文后，通过既有消息与回执通路在同一会话内逐项投递与结算；每项以独立请求 ID 在同一 Worker 会话中多轮收发，核实结算及该项写入结束，不要求每项销毁会话。先探测现有 Worker 会话能否持续接收下一项，若只能单次返回，在现有派工适配层保留 Pi 会话至租约结束，不以重复 spawn 加摘要冒充上下文复用。租约达到 `max` 项、生产者全部结束且 Channel 排空、暂停/取消或恢复冲突时释放。这样可以连续工作而不为每项重建上下文，同时保持每项可独立验收与计费。
4. **并发、背压与公平**
   有效消费并发 = `min(consume.parallel, limits.parallel, 会话席位)`；仅允许在此上限内收缩或恢复，不得扩容或重置预算。生产者在队列满时进入确定顺序的等待，消费者按 FIFO + 项序号公平领取，同一租约在还有等待租约时不得连续超额领取；等待原因持久化并可供只读摘要展示。调整由现有控制链路触发，按运行和池指定目标并发，缩容时不强杀在途项，不新增审批入口。队列暂空与全部生产者结束分开记录；空等和背压不得持有下游必需的最后一个执行席位。单席位交替推进，生产结束且排空时关闭下游并汇合。
5. **取消、重启与恢复边界**
   复用 `control.ts` 的分支取消与暂停派发、`dispatch.ts` 的 `workerStop` 与 `rejectChild`、`recovery.ts` 的 `reserve`/`accept`/`recordStop`、`dispatch-budget.ts` 与根事务席位居留。取消立即禁止新领取并跟踪在途停工；恢复只对「证实未提交且仍获准」的已领项继续一次，已验收项保留证据不重放，迟到回执仅对账。
6. **与 `add-dynamic-local-steps` 的集成顺序**
   两个 change 都可能修改 `program.ts`，但使用不同的新增 Requirement 与校验子函数。建议集成顺序为先 `add-dynamic-local-steps`、后本 change；本 change 不假设对方存在任何未归档条款，合并时仅在 `parseProgram` 中各自扩展字段/步骤分支并共同受原有总步数、尝试数与 64 KiB 上界约束。

### 边界与实例

| 维度 | 本次纳入 | 明确排除 |
| --- | --- | --- |
| 拓扑 | 有界 FIFO Channel、多生产/多消费、下游接力、按结果路由 | 无界队列、任意发布订阅、运行时新建 Channel |
| 角色 | 冻结代理池内按结果值路由 | 运行时挑模、供应商切换、按难度/失败升级 |
| 上下文 | 同一 Worker 租约连续消费多项 | 跨运行复用 Worker、绕过停工核清 |
| 上限 | `limits.parallel` 与会话席位内调整并发 | 扩容、重置预算、放宽 `limits.steps`/`attempts`/`seconds` |
| 故障 | 取消、暂停派发、中断重启、迟到回执对账 | 供应商自动退避、额度恢复、自动批准 |
| 兼容 | 简单 `map` 与既有 op 语义不变 | 改变 `map` 的展开顺序、组汇合或预算公式 |

一个受检程序的概念示例（字段名为设计约定，预检时严格校验）：两个 `scanner` 生产者把带 `kind` 的任务写入容量为 4 的 `work` Channel；两个消费者组 `fastReview` / `deepReview` 依据 `kind` 的路由表领取并处理，结果写入 `summary` Channel 后由单一汇总角色消费；所有角色与组均来自可信绑定。

## Risks / Trade-offs

- [风险] 同 Worker 连续消费多项时，单项失败可能污染后续项上下文 → 缓解：每项独立类型化回执与停工证据，失败即终止该租约并按既有失败/取消规则处理，不自动沿用或换模重试。
- [风险] Channel 队列与租约扩展检查点体积，可能触及 64 KiB 程序或存储开销 → 缓解：有界 `capacity`、`maxItems` 与 `parallel` 共同限界，期末清理已验收项，只保留未结算项与证据引用。
- [风险] 并发调整与背压等待引入公平性或饥饿争议 → 缓解：确定顺序 FIFO 领取、等待原因可见、单次运行并发总和只收紧不扩容。
- [风险] 与 `add-dynamic-local-steps` 同时改 `program.ts` 产生冲突 → 缓解：独立 Requirement、独立校验分支、建议按序集成且不依赖对方未归档条款。

## Migration Plan

已有 v:1 程序无 `channels` 字段时走原 `parseProgram` 与 `advanceEngine` 路径，行为与预算完全不变；新增 Channel 拓扑仅在显式声明时启用。集成顺序建议 `add-dynamic-local-steps` 先落地，再合入本 change；若需回滚，撤销新增 `channels`/`emit`/`consume` 校验与引擎分支即可，已归档程序不受影响。

## Open Questions

无。
