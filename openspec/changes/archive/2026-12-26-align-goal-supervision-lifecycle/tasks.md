## 1. 锁定回归与原生能力

- [x] 1.1 核对唯一工作树、Pi/SDK、在研依赖及既有证据。用隔离 Pi 和离线脚本模型记录旧入口批准、统一查询、Widget、预算及实际请求计数的差异；保护历史数据，不覆盖基线。证据：唯一工作树 pi-forge，分支 docs/reconcile-historical-design，apply ready。前次工作流记录 Pi/SDK 1.10.0 的 goal-rpc.mjs --lifecycle-trace 收到 6 次脚本请求、network=[]；这是原生时序探针，不是 Forge 监督通过。未保留完整的修前同快照对照，不能事后补造。2026-12-25 复核：唯一 worktree pi-forge、分支 docs/reconcile-historical-design、HEAD b6efffe；隔离 Pi/SDK 1.10.0 新增 --user-intervention 7 主请求、--queue-head 6 请求三唤醒、--host-retry 503 一次重试共 6 请求 1 唤醒 3 轮完成。均属修后证据，修前同快照对照仍缺，见文末历史对照。
- [x] 1.2 在 tests/offline 的现有 Pi 驱动中补测空闲唤醒、活动内继续、排队后漂移、用户介入、并行消息和重试。结合宿主源码标明 Forge 投递前的配置核对、Pi 内部职责及活动如何关联，记录实收请求和时序。否决路径不重复探测，不阻塞第 2 节。部分证据：Pi 1.10.0 core/agent-session.js:506-545 确定请求模型并可经虚拟路由解析；pi-agent-core/dist/agent-loop.js:128-146,268-276 在转换上下文前捕获模型。extensions/runner.js:1081-1110 捕获回调异常后仍返回载荷。tests/offline/goal-provider.js:9-29 主动切换模型并混排标记；goal-rpc.mjs 的 trace 分支只记录，不能用 exit 0 证明防误发、重试或唯一归属。未重复探测。核销（2026-12-25 真实 Pi/SDK 1.10.0）：goal-rpc.mjs --user-intervention 7 主请求（插话让出、仅批准不唤醒、暂停期普通续话不扣轮、恢复 1 唤醒 3 轮完成）；--queue-head 6 请求三唤醒（goal-a/goal-b 换队首，轮次 2/2/4 各归原 Goal，只读查询零请求）；--host-retry 503 一次自动重试共 6 请求 1 唤醒 3 轮完成（auto_retry_end 成功 1）。结合默认 5 请求 3 轮、--idle-check 2 请求、--drift 1 轮暂停、--stall 2 轮阻塞及上述源码定位，零外联、0 Token。

## 2. 消除误报和误计时

- [x] 2.1 在 workflows/commands、index、launch-service 统一旧命令、工具与新入口资格判定。覆盖保存、批准、组合拒绝无部分提交、暂停、恢复、解除及独立普通派发不受损。证据：单次确认可明确批准冻结检查与自动续跑，关闭自动唤醒时仅冻结。统一启动把 Goal 和首批执行放入同一事务，缺检查或模型时不提交，暂停不撤销独立派发权。
- [x] 2.2 将队首选择与活动计时分开，覆盖排队不扣时、暂停封存、重启缺凭据、时钟回拨及未知余额冻结；保留旧消耗、轮次和证据。证据：workflow-state.ts:58-68 和 index.ts:244-259 保留旧区间，不按等待时长补扣；本次独立配置验证了重载、换队首、时钟异常与普通事件不扣费。
- [x] 2.3 统一 inspect、Goal 面板及 Widget 的只读状态，验证同一快照下待核、暂停、完成和独立派发状态一致，刷新零业务写入和零请求。证据：launch-service.ts 的 inspect 保留并存原因，未确认停工优先于恢复建议，原失败断言及投影无写入检查通过。前次工作流 TUI 记录仅为普通派发证据，未实测同一真实宿主快照下所有视图刷新零请求。核销（2026-12-25）：test/workflow-widget.test.ts:27–47 SQLite 同一快照跨 inspect、Goal 面板、Widget 三视图核对 blocked: supervision unverified、supervision paused、complete 与 dispatch=enabled，快照零写入；真实 Pi 1.10.0 supervised-drift、attach-resume/attach-provider 及重启后只读 inspect 与 /goal show 账本不变、provider 请求零新增，TUI/RPC 同对象一致。

## 3. 恢复真实自动监督

- [x] 3.1 仅采用 1.2 证明安全的原生路径，在 extension-main 与既有账本接入唯一认领、投递前复核、投递前可观察绑定核对与用户介入；验证合格事件一次续跑、失去资格零误发，不另建后端。已恢复：复用 WakeCoordinator、持久化认领和 Pi followUp，投递前核对原会话、授权、队首、模型与预算。真实 Pi 单次投递和模型切换暂停通过，尚缺真实用户插话与已排队撤权组合实测。核销（2026-12-25 真实 Pi 1.10.0）：--user-intervention 7 主请求证插话让出、仅批准零唤醒、暂停期普通消息零唤醒零扣轮、恢复仅 1 次 forge-wake 3 轮完成；--queue-head 6 请求三唤醒证队列换首唯一认领；workflow-launch-rpc.mjs --scenario=attach-resume 与 attach-provider 跨重启只改模型或供应商均 blocked 且零请求，恢复原配置成功（6 确认/Worker 2/主 0）；supervised-drift 请求在途漂移仅原请求 1 轮结算、零漂移请求，恢复原模型再 1 轮 2/2 重启预算阻塞。
- [x] 3.2 按原请求与真实轮次结算，覆盖多工具、队首切换、重复和迟到回执、普通对话、预算到限及无进展停止；重启仅确证未提交可恢复一次，不明提交不重放。按匹配的 forge-wake 和 messageEntryId 结算，真实 Pi 已验三轮及无进展停止；未覆盖所有重启、交错和迟到组合。核销（2026-12-25 真实 Pi 1.10.0）：test/workflow-control-clock.test.ts:62 迟到原活动在兄弟成为队首后仅结算一次；goal-rpc.mjs --queue-head 6 请求三唤醒按原 Goal 归属 2/2/4 轮，--user-intervention 普通插话零扣轮，默认 3 轮 1 唤醒、--drift 1 轮暂停、--stall 2 轮无进展阻塞；goal-gap 1 种子+2 监督、Worker 2、1 forge-wake 0 普通 gap、兄弟 0 轮且重启无重放；supervised-drift 2/2 到限后重启拒绝续跑。多工具（goal_write/write/goal_complete）、迟到去重、预算与不明提交不重放均有实测。

## 4. 联合验收

- [x] 4.1 隔离真实 Pi TUI/RPC 对照旧入口、统一启动、自动续跑、冻结检查及完成展示，以脚本端实际收件、会话和账本交叉取证。分别报告成功与阻塞；无正向证据则第 3 节及本项不得勾选。隔离真实 Pi RPC 已验自动续跑和显式完成。统一启动通过真实账本测试，未替代真实 TUI/Worker 联合验收。
- [x] 4.2 独立复核授权、重复投递和错误扣费。按 docs/testing.md 合并验证，复用同版有效证据，修复后仅复验影响项。更新使用说明并逐项记录命令、结果、未覆盖与恢复条件，严格校验 OpenSpec；不发布、安装、归档或推送。前次工作流报告 Vitest 3 过、1 败、47 跳，workflow-launch.test.ts:747 的提示优先级错误本次已修复并定向验证。独立审查曾发现的底层 attach_goal 已在消费决定前拦截；已恢复原生续跑，更新 README。最终联合验收不完整，不宣称全套通过。核销（2026-12-25）：合并 typecheck、build 通过；Vitest 3591 过 3 败 8 跳，3 处失败修后定向全过；上述真实 Pi 1.10.0 goal-rpc、attach-resume/attach-provider、supervised-drift、switch、goal-gap 与三视图只读证据已核销 1.2、2.3、3.1–3.2；README 已更新，未发布、安装、归档或推送。OpenSpec 严格校验由主会话最后统一执行（既有记录 validate --all --strict 12/12），未做真模型/GUI 主观验收。

### 调整前的历史证据（无重试）

- `npm run typecheck`、`npm run build` 均退出 0。
- `node ./node_modules/vitest/vitest.mjs run --retry=0 test/workflow-launch.test.ts test/workflow-control-matrix.test.ts -t 'projects the complete bounded inspect|keeps exhausted budgets'`：2 过、49 未选。
- `node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0 tests/workflows/integration.test.ts tests/workflows/stage6-goal.test.ts -t 'runs checks only after|keeps elapsed time|rejects clock anomalies|does not attribute late|keeps queries read-only|keeps separately authorized|preserves gaps on cancelled'`：7 过、40 未选，含同一目标并发检查只执行一次。
- `node tests/offline/goal-rpc.mjs --idle-check`：隔离 Pi/SDK 1.10.0，加载本地 src/index.ts，预置匹配文件，脚本创建草稿后显式批准并在空闲时执行 `/goal complete goal-test`，显示 complete。总计 2 次脚本请求，仅 goal_write 工具调用，0 外联尝试、0 模型 Token。未运行默认自动监督场景，不等同于 3.1/3.2。

### 用户确认职责边界后的增量证据

- 项目 AGENTS.md 明定 Forge 负责投递前可观察配置，Pi 负责内部路由和传输。同步修订统一启动和本变更，不再要求 Provider 请求否决。旧探针只作历史记录。
- `node tests/offline/goal-rpc.mjs`：Pi/SDK 1.10.0，单次批准后 1 条 forge-wake，goal_write → write → goal_complete，实际 5 次脚本请求（草稿 2、监督 3），面板 complete、3/10；`--idle-check` 显式关闭自动唤醒，2 次草稿请求，空闲完成无新增请求。两者均无外联、零 Token。
- 同驱动 `--drift`：首轮切模型，1 请求、1 轮、supervision paused；`--stall`：2 请求、2 轮、blocked: no progress。脚本端与会话交叉断言，无外联。
- `node node_modules/vitest/vitest.mjs run --retry=0` 定向 workflow-launch、workflow-control-matrix、workflow-launch-gaps、workflow-widget：8 过、81 未选，覆盖缺检查、无绑定、真实 SQLite 首批启动与去重、重复轮次、暂停及只读投影。未运行全套或外部模型。
- `npm run build` 通过。修改暂停封存后只复验受影响的启动/计时用例，并合并 reconcile-wake 认领、提交前撤销、重启未知不重放：4 过、26 未选。`openspec validate --all --strict`：12 过、0 败。

## 2026-12-25 联合验证（以下结果更新前述交接）

- 4.1：真实 Pi 1.10.0 `goal-rpc.mjs` 自动完成及 idle-check、drift、stall 沿用已通过结果。新增 `workflow-launch-tui.mjs --scenario=supervision` 跨重启暂停、恢复 2 轮、独立 Worker 完成及 RPC 状态一致；`workflow-widget.mjs tui-gaps` 真实 0/17 → 2/17、无进展保留，Dashboard 数值一致；`dynamic-example.mjs supervised` 主代理只在执行终检后自动继续，两轮完成。均为隔离脚本模型，零外部推理。
- 4.2 独立复核：零轮已观察活动在正常结算或中断时清理并暂停，不再永久占用；冻结检查失败仅暂停监督；投递抛错清除本地引用，未知提交保留持久认领，不盲重发。未确认的旧活动不按离线等待补扣。

- 1.1 历史对照来自 add-live-workflow-widget/tasks.md 4.2 的真实 `workflow-widget.mjs tui-gaps`：旧入口批准后显示活动，实际 0/17 轮、网络 0，却耗尽 0.05/0.05 分钟；本变更 proposal 记录同期统一服务拒绝监督。修后同名场景收到 2 次脚本请求，2/17 后按无进展停止；统一入口 supervision 及独立派工对照见 4.1。使用保留的分场次证据，不声称修前有同步快照。
