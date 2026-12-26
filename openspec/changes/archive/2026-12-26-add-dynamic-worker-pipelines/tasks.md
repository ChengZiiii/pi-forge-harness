> 本轮按工作流同构建报告核销，未另跑测试。RPC 指 `node tests/offline/dynamic-rpc.mjs --scenario=<场景>`，TUI 对应 `tui-dynamic.mjs`，案例对应 `dynamic-example.mjs <场景>`。仅引用报告列明的退出 0 场景；主 Vitest / Node 首轮有失败，修后仅定向回归，非二次全绿。脚本模型不证明自主判断，未验 Pi Web。

## 1. 静态拓扑与预检

- [x] 1.1 先用隔离 Pi 探测同 Worker 连续两次请求与逐项回执，记录真实会话标识和上下文，再在 `src/forge/workflows/dynamic/data.ts` 与 `program.ts` 增加独立的新增 Requirement 校验分支：可选 `channels`（类型、容量、`maxItems`）以及 `emit` / `consume` 步骤、固定角色池与穷尽路由表，全部纳入原有 64 KiB、步数、尝试数与深度上界，且保持 `map` 分支不变；验证：`npx vitest run test/dynamic-program.test.ts test/dynamic-contract.test.ts`，含未知角色、越界容量、类型不合、非穷尽路由整份拒绝用例。
  - 核对：下方为早期探针与接线前记录。src/forge/workflows/dynamic/data.ts:23–39,55、program.ts:44–84,136,191–224 共用 64 KiB、深度与预算门槛；定向 test/dynamic-channels.test.ts:42–59 拒绝类型、角色、容量及路由错误。

探针：`node -e 'const q=JSON.parse(`{"default":"slow"}`);console.log(q["toString"] instanceof Function,Object.hasOwn(q,"toString"))'` 输出 `true false`，路由须用自身属性判断。Worker 适配交接的隔离 Pi SDK 1.10.0 探针：同一 `01a2b1c8-7cc5-7272-9717-d2bc68c2079f` 依次收到 `receipt1:unique793`、`receipt2:true`，两次 isIdle=true、无错误、网络 []；非构建后 Worker 验收。

实现留痕：`dynamic/channels.ts`、`program.ts`、`engine.ts`、`runtime.ts` 和 `control/recovery/store.ts`。静态端点在顺序块或 parallel 分支各声明一次；`emit {channel,value,each?:true}` 从已验收列表逐项供给；`consume {channel,parallel,max,group}` 或替换 group 为 `routes:{field,cases,default}`，绑定组输入 `{item:通道类型}`，可用 `into` 接力，返回计数。监听池先于汇合点按实际入队工作；`/dynamic resize <runId> <consumeId> <parallel>` 只收紧或恢复。`test/dynamic-channels.test.ts`、`tests/offline/dynamic-channels.mjs` 已添加；公共入口接线前两个 `--scenario=channels` 命令均退出 1（场景名单未包含 channels，未进入 Pi），其余测试未运行，任务不勾选。

## 2. 引擎与 Worker 租约

- [x] 2.1 在 `src/forge/workflows/dynamic/engine.ts` 实现有界队列、项序号、领取租约与确定顺序公平背压，使生产者在满队列等待真实出队、消费者按 FIFO 公平取项，消费并发只在 `min(consume.parallel, limits.parallel, 会话席位)` 内调整；验证：`npx vitest run test/dynamic-engine.test.ts test/dynamic-budget.test.ts`，覆盖单席位交替、暂空与生产结束、满队列背压、并发收缩/恢复与不扩容。
  - 核对：src/forge/workflows/dynamic/channel-core.ts:113–155、control.ts:10；定向 test/dynamic-channels.test.ts:23–39,62–105 单席位排空，满队列不插队，轮转 0/1/0，未关生产端不汇合，收缩保留在途、越界拒绝。
- [x] 2.2 在 `src/forge/workflows/dynamic/dispatch.ts` 与 `runtime.ts` 实现固定代理池的按结果路由与同 Worker 上下文连续消费，每项独立类型化回执与停工证据，租约在全部生产结束且排空、达到上限、暂停或取消时释放，按结果只选冻结绑定内角色；验证：`npx vitest run test/dynamic-dispatch.test.ts test/dynamic-worker-settlement.test.ts`，核对第二项能引用首轮独有信息、同一会话两次独立回执，无运行时换模或重复派工。
  - 核对：src/forge/workflows/dynamic/dispatch.ts:118–144、runtime.ts:222–224,322,427–428 按上限、暂停、取消或排空关池。RPC channels 三次 fast 同一会话且记住私有响应，12 次唯一计费均有回执、验收和停工（tests/offline/dynamic-channels.mjs:66–72,108–120）。

## 3. 控制、恢复与展示

- [x] 3.1 将 Channel 项领取、租约与在途停工接入 `control.ts`、`recovery.ts` 与 `store.ts` 的取消、暂停派发、中断重启和迟到回执对账，保证已领项落盘后才派工、重复恢复不重放已验收项；验证：`npx vitest run test/dynamic-control.test.ts test/dynamic-recovery.test.ts test/dynamic-recovery-boundaries.test.ts test/dynamic-store.test.ts`。
  - `test/dynamic-channels.test.ts` portable7：在途 claim、派工 journal 写入真实 SQLite 并重开，未核实停工时 verifyClaimRecovery 拒绝重派；gap6 验证暂停保留与迟到去重。RPC channels 实测结算后重开、调宽、取消；未模拟 OS 强杀。
- [x] 3.2 在 Dynamic 只读摘要与 RPC 文本中展示 Channel 等待原因、背压与公平状态，不改变控制码与会话隔离；验证：`npx vitest run test/dynamic-view.test.ts test/dynamic-projection-events.test.ts`。
  - 核对：src/forge/workflows/dynamic/runtime.ts:741–746,762–766 展示等待原因、背压数和下一轮转位；RPC channels 读到在途 1、排队 1、背压非零（tests/offline/dynamic-channels.mjs:103–105）；轮转字段仅静态核对。

## 4. 真实 Pi 自动验证与回归

- [x] 4.1 在 `tests/offline/dynamic-rpc.mjs` 增加真实 Pi + 构建后扩展的 Channel 场景（多生产消费、按结果路由、同一 Worker 会话多轮请求并以首轮独有信息核实上下文复用、逐项独立结算、单席位背压与公平、并发内调整、取消/重启、简单 `map` 回归），执行同构建定向命令 `node tests/offline/dynamic-rpc.mjs --scenario=channels`，新增场景和相关旧场景在隔离环境通过且无重复派工或越权。
  - 核对：工作流回执 RPC channels 通过；tests/offline/dynamic-channels.mjs:98–142 覆盖背压、路由、map、重开、调宽和取消；公平顺序结合已执行的 test/dynamic-channels.test.ts:65–82 FIFO 和轮转断言。
- [x] 4.2 更新 `skills/dynamic-workflow/SKILL.md` 中的 Channel 编排说明与边界，扩展并执行 `node tests/offline/tui-dynamic.mjs --scenario=channels` 与 `node tests/offline/dynamic-example.mjs success` 完成真实 Pi TUI/CLI 预览与启动自动验证。
  - 核对：skills/dynamic-workflow/SKILL.md:31；TUI channels 预览、批准、启动后 SQLite 两队列且等待期零尝试（tests/offline/dynamic-channels.mjs:150–163）；案例 success 启动至完成，验收及停工落账（tests/offline/dynamic-example.mjs:222,298–301）。
- [x] 4.3 复用本批同一构建的 `npm run typecheck && npm test` 结果 与 `openspec validate add-dynamic-worker-pipelines --strict`，确认既有 `map` 语义、预算与顶层决定不变，且未引入审批、供应商自动退避或额度恢复。
  - 核对：工作流回执类型检查及本变更严格校验通过，RPC channels 包含有序 map；主 Vitest 采用等价的 `--retry=0` 首轮，失败文件修后定向通过，未重跑全量，不称第二次全绿。
