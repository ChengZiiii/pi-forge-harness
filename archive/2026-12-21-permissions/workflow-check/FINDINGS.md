# workflow-check：stage5-f02-budget / stage6-g03-zero / stage6-g04-exceptions 退出 1 诊断

日期：2026-12-21（本地）。任务：只做真实宿主隔离测试与诊断；不改产品、原测试、
桌面、生产、外网；只写本目录；不提交。

## 0. 对照物与验源

- 正式版：`../pi-forge/archive/2026-12-21-shell/release/pi-forge-harness-0.5.0.tgz`
  - SHA256 实测 `507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef`
    = 先验值，解包于 `b-official-0.5.0/unpacked/package/`（含 dist/index.js）。
- 第一项候选：`../pi-forge-delivery/dist`（index.js sha256 `f6587e30...`）。
- 澄清：`baseline/dist-e8194db` 是第一项候选的快照（与 delivery 仅 agent-runner.js
  一个 js 文件不同，172a3a9b vs 7fe94e1d），不是正式版。正式版 tgz 与 delivery 的
  差异集中在 agent-manager/extension-main/harness-runtime/worker-extensions/
  role-* 等 runtime 隔离面；`forge/workflows/*`、`forge/reconcile.js`、`forge/ledger.js`
  完全一致（本任务三个失败面都不在这些差异文件里）。
- 运行环境两轮一致：Pi CLI 1.10.0、本机 SDK 1.10.0、Node v24.14.0、win32。

## 1. 双版本实测（gate.mjs --case 三例，串行，全隔离）

| case | 正式 0.5.0 tgz（b-official-0.5.0/run） | delivery/dist 复核（a-delivery-dist） | 原始 gate（runs/2026-12-21T14-49-19-705Z） |
| --- | --- | --- | --- |
| stage5-f02-budget | fail：child did not exit cleanly (code null) | fail：child did not exit cleanly (code null) | fail：expected at least 3 executed SDK session calls |
| stage6-g03-zero | fail：no-goal completion triggered extra main request 3!==2 | 同左 3!==2 | 同左 3!==2 |
| stage6-g04-exceptions | fail：4 cell 挂（3 个 "no executed createAgentSession found in V8 coverage" + plan-crew-goal coverage） | fail：5 cell 挂（4 个 coverage + plan-swarm-goal coverage） | fail：10/12 cell 过，plan-crew-goal / plan-swarm-goal 挂在 goal_attach CAS |

结论：三个 case 在正式 0.5.0 与 delivery/dist 上**同样失败**，且同一 case 在
不同轮次的失败点还会漂移 —— **均非 delivery 第一项的回归**。

## 2. 逐例归因（实际失败原因 vs 原有预期）

### 2.1 stage5-f02-budget

产品断言全部通过（三轮一致）：回执 `status=aborted`、`outcome=blocked_budget`、
`error/outcomeReason="Session turn limit reached (1/1)"`；ledger attempt
`accepted=0, stopped=0, observation_state=unknown`；`/swarm accept` 被拒
（"Task has no reviewable report"）；`/swarm rework` 授权后仍被
"Previous writer stop is not confirmed; rework blocked" 拦住；`attempts` 恒 1 条。

失败点在测试驱动侧，共两个且互相独立：

1. **checkExecutedSdk 阈值错配**（14-49 轮命中）：`version-check.mjs` 的
   `checkExecutedSdk(coverage)` 缺省 `minCalls=3`，但本 fixture 全程只产生
   2 次 `createAgentSession`（RPC 主会话 1 + 预算中止的 worker 1；worker 被
   1/1 回合上限截断后不重试，不会再有第 3 个会话）。该断言对本 fixture 形状
   永远差 1。
2. **child 8 秒内未干净退出**（两轮复核命中）：`child.stdin.end()` 后等 8s
   超时 taskkill，`exitCode=null !== 0`。worker 被 abort 后宿主进程收尾慢于
   8s 窗口（Windows 进程树收尾），14-49 轮同机同代码却是 exit 0 —— 环境时序
   波动，非版本差异。

原有预期合理（预算中止语义、reconcile、拒绝链路），需要修的是驱动：
`checkExecutedSdk(coverage, 2)`；退出等待放宽容忍 taskkill 收尾（或延长窗口后
把 taskkill 视为可接受收尾）。

### 2.2 stage6-g03-zero

探针（`probe-g03/`，delivery/dist，独立副本 + 请求全量落盘）实测 no-goal 场景
3 个请求：

1. 主会话 SPAWN-NO-GOAL 回合（发 Agent 工具调用，`run_in_background: true`）；
2. 主会话第二回合（Agent 后台已受理 → 输出 `no-goal-parent-settled` 落定）；
3. **worker 自己的模型请求（`tools=[read]`，`g03-no-goal-task`）**。

断言 `requestCount()===settledRequests` 的基线在主会话落定后立即采集
（再 +200ms），而 background worker 冷启动 ~1.2s 才把请求发到 fixture server
→ 必然落在基线之后 → 3!==2。`requestCount()` 统计的是**全部**模型请求
（主 + worker），而断言语义是"完成后无额外**主**请求"。产品行为完全正确：
receipt 持久化 1 条、wakeCount()==0（无 forge-wake、无 Goal 续跑）、零外联
零 token —— 被断言误伤的是 worker 自身请求。

原有预期合理（"无 Goal 不自动续跑"），是夹具计数把 worker 请求误计为主请求
+ 对 spawn 时序的隐含假设（12-18 当轮 worker 请求在落定前到达基线内，后来
机器/构建时序变了就必挂）。修法：requestCount 按工具签名区分 main/worker
（worker 请求 tools 无 Agent/plan_tick），或在 release 前先等 worker 请求
到达（计入基线）再断言"之后无新增"。

### 2.3 stage6-g04-exceptions

12 cell 矩阵，三轮共 3 类失败点，全部随机器时序漂移：

1. **goal_attach CAS 拒绝**（14-49 轮，plan-crew-goal / plan-swarm-goal）：
   `goal_attach` 快照后进入 trusted confirm，worker 回执 reconcile 恰好在
   确认窗口内 bump generation/digest → `checkBoundary` 抛
   "Workflow changed during confirmation"（src/forge/workflows/commands.ts:136）→
   Goal 层未建，后续等待 `goal.completionFailures` 超时。这是**产品防护按设计
   生效**（trusted 决策只作用于所展示版本），不是缺陷；缺陷在夹具时序假设：
   GOALATTACH prompt 在 worker 回执落定前发出（仅在 plane/setupe 后
   promptAndSettle，未 waitQuiet），确认窗口与回执 reconcile 竞态，14-49 轮
   撞上、两轮复核都没撞上（同 cell 走到了 coverage 检查才挂）。
2. **V8 coverage 缺失**（复核两轮，crew 系 cell）："no executed
   createAgentSession found in V8 coverage"。cell 末尾 `kill(true)` 宽限 4s，
   超时 fallback taskkill /T /F —— 硬杀进程的 NODE_V8_COVERAGE 不落盘 →
   matches.length=0。crew cell 主请求最多（13-14 次）+ 重启 + accept，最易超
   4s 宽限。环境时序波动。
3. 12 cell 顺序执行共享同一 fixture server，前面 cell 的失败会污染后续观察
   （active/serverError 全局态）。

修法（夹具侧）：GOALATTACH 前等 worker 回执落定（waitQuiet 或等 task
state=reported）；`kill(true)` 宽限加大并容忍 taskkill 后跳过 coverage 断言
（或 coverage 断言改为"有则校验、无则记账"）。

## 3. 总判定

| case | 原有预期合理性 | 实际失败原因 | 性质 |
| --- | --- | --- | --- |
| stage5-f02-budget | 合理 | sdk 调用数阈值错配（3 vs 实际 2）；child 退出窗口过窄 | 夹具/驱动缺陷 |
| stage6-g03-zero | 合理 | requestCount 把 worker 请求计入主请求 + spawn 时序假设失效 | 夹具缺陷 |
| stage6-g04-exceptions | 合理（CAS 拒绝是产品防护正确生效） | goal_attach 确认窗口与 worker 回执竞态；kill 宽限不足致 coverage 落盘缺失 | 夹具时序缺陷 |

产品（含正式 0.5.0 与第一项 delivery/dist）在三个失败面上行为一致且符合
各自规格；无产品修复项。修复建议全部落在 tests/offline 夹具/驱动（或
version-check 缺省阈值），且均需按工作流立约定后由产品仓闭环处理 —— 本次
未改任何原测试。

## 4. 本目录产物清单

- `a-delivery-dist/`：delivery/dist 三例复核（gate.mjs --out 直写，含
  report.json、三例 stdout/stderr、parent-network）。
- `b-official-0.5.0/unpacked/package/`：正式 0.5.0 tgz 解包（SHA256 已验，
  见 §0）。
- `b-official-0.5.0/run/`：正式 0.5.0 dist 三例对照（gate.mjs --out 直写）。
- `probe-g03/`：g03 探针（原 fixture 独立副本 + 请求落盘补丁 + 两处 env
  适配：PI_FORGE_DIST / PI_FORGE_PROJECT / network-guard.cjs 副本）；
  `probe-requests.jsonl` 为 no-goal 场景 3 请求全量记录。
- `baseline/dist-e8194db/` 与 `main/`：任务开始前已存在的旧诊断残留（非本次
  写入；dist-e8194db 经本次鉴别为第一项候选快照，不是正式版）。

## 5. 复跑入口

```
# delivery/dist 三例复核
cd ../pi-forge-delivery
node archive/2026-12-21-runtime/gate/gate.mjs --case stage5-f02-budget,stage6-g03-zero,stage6-g04-exceptions \
  --extension "<repo>/pi-forge-delivery/dist/index.js" \
  --out "<repo>/pi-forge-release/archive/2026-12-21-permissions/workflow-check/a-delivery-dist"

# 正式 0.5.0 对照（tgz 解包见 b-official-0.5.0/unpacked）
... --extension ".../workflow-check/b-official-0.5.0/unpacked/package/dist/index.js" \
    --out ".../workflow-check/b-official-0.5.0/run"

# g03 探针（谁发的第 3 个请求）
PI_FORGE_PROJECT=<delivery repo> PI_FORGE_DIST=<delivery dist>/index.js \
  node probe-g03/stage6-g03-zero-probe.mjs
```
