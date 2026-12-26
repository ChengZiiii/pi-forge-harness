## 1. 授权后核对基线

- [x] 1.1 等用户另行授权开工，核对在研变更和工作树，记录实际快照、生命周期及 UI 接线位置。
  - 已授权；唯一工作树 docs/reconcile-historical-design@b6efffea，保留上下文、启动控制、rg 等在研差异。基线 src/extension-main.ts:958/988、1133、1198–1210（主会话 attach、shutdown、LiveWidgets）；src/forge/ledger.ts:385、904（按 run/generation/session 读原行，提交后刷新），src/forge/workflows/index.ts:441（snapshot 整批解析，坏行需另作隔离）；src/todo/controller.ts:503–570 双端参考。
- [x] 1.2 在隔离 Pi 探测四类状态与组件更新，记录真实字段及不可用字段，确认不改业务数据。
  - 隔离 Pi 1.10.0 RPC 临时探针，复用旧离线 TUI 账本只读行与 dist 模块：parsePlan → approved 1，goal.turnsUsed/maxTurns 3/10、supervisionPaused=false，swarm.tasks[].state=accepted；内存 bind/snapshot 的 Crew 夹具 wave 一项、无 swarm，不能由波次推算任务运行；实际启动可有 swarm.tasks（launch-service.ts:285–297）。无通用当前任务指针、修订处理状态或复用计数。独立探针键 setWidget aboveEditor 两次文本更新后 undefined；前后序列化相同、网络 0、退出 0。非产品组件验收，未启动监督或真实 Crew。

## 2. 只读工作流摘要

- [x] 2.1 复用 Goal 判定与计时规则，用可控时间以实际运行判定为准验证仅监督暂停、普通执行继续时不显示排队，再与 Dashboard 对照轮次、暂停、无进展、检查和预算耗尽。
- [x] 2.2 加入 Plan 与 Crew 摘要，测试当前任务、待审批、阻塞及同对象 Goal 共存不重复计数。
- [x] 2.3 加入 Swarm 摘要，测试并行成功、失败、重试去重和缺失字段。
- [x] 2.4 实现排序、限行、短标识和文本清洗，测试多对象、窄屏、中英文、控制字符及损坏对象隔离。

## 3. Pi 组件与生命周期

- [x] 3.1 接入独立 aboveEditor Widget，测试 TUI 渲染与 RPC 纯文本同义且不覆盖 TodoList、Workers。
- [x] 3.2 接入状态刷新和时间更新，用假时钟验证同轮不增数、跨分钟刷新、去重、部分结束和最后撤下。
- [x] 3.3 绑定主会话，测试切换、恢复、迟到事件、关闭后无定时器及空会话无残留。
- [x] 3.4 验证无 UI、Worker、接口缺失和异常路径，断言执行、授权、持久化及模型调用数不受影响。 【最新交接】四组真实 Worker 对照及撤下失败重试均已补齐，见末尾。

- [x] 3.5 用可选只读快照覆盖分析、接续、真实阻塞、旧数据缺字段、结束撤下；核对 TUI 与 RPC 行不重复计前任、不改 Goal 轮次、不发模型请求。真实修订事件在提供该状态的变更中验收。

本轮离线证据：vitest.config.ts:9–10 收录 test/**/*.test.ts，共 218 文件，与 0.log:352–353 一致；test/workflow-widget.test.ts 无跳过声明，不在 0.log:150–282 六个失败文件内。下列组件级证据不替代真实 TUI 或监督推进。

- 2.1：workflows/index.ts 共享 goalBlockReason、activeMinutes，goal-dashboard.ts 与投影共用；测试覆盖仅监督暂停、模式、异常时钟及恢复。
- 2.2–2.4：workflows/workflow-widget.ts 按计划/协作图投影、限制四行和双语裁切，场景见 test/workflow-widget.test.ts。
- 3.1–3.3：ui/workflow-widget.ts 双端、合并和计时；extension-main.ts 就绪与控制恢复绑定、失败/关闭撤下；ledger.ts 提交后通知，含模式变化，补回滚与退订测试。
- 3.4–3.5：无 UI、异常、修订及撤下夹具见 test/workflow-widget.test.ts；修订为只读夹具，RPC 网络 0；3.4 仍缺真实 Worker 隔离与异常时执行、授权、持久化及调用量对照，需隔离 Worker 下比对开关监控前后。
- 4.2–4.3：tests/offline/workflow-widget.mjs 与 widget-neighbours.mjs 为双端驱动，暂停场景不证明自动监督推进。

## 4. 集成验收

- [x] 4.1 运行仓库类型检查、回归测试与构建，记录命令及结果。 【最新交接】全套原有两项失败，修复后仅定向复验，详见末尾。
- [x] 4.2 在隔离真实 Pi TUI 验证四类进度、Goal 自动推进与异常保留、组件共存、切换恢复和详情入口；存在项目目录时不混入其他会话或未启动方案，记录观察结果。 【最新交接】四类同屏/切换恢复沿用已过 tui 证据；自动监督推进、无进展异常保留、Dashboard 详情与项目方案排除已由本轮 tui-gaps 实测补齐，见末尾。
- [x] 4.3 在真实 Pi RPC 捕获同键新增、更新、撤下帧，核对位置、纯文本和其他组件不受影响。
- [x] 4.4 单独记录 Agent 可执行的 Pi Web 实测结果；无法实测时记录缺口、原因和补验步骤，不以 RPC 通过替代。

本轮集成记录（0.7.1，隔离 Pi 1.10.0，未重试主套件）：

- 4.1 未过：`npm run typecheck`、`npm run build` 均 0。日志 `%TEMP%/widget-gate-ffZmYl/{0,1,2,3}.log` 依次对应：
  - `node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0` → 1，212 文件过/6 败，3402 过/14 败/8 跳，3 errors。index 轮次、workflow-question-revoke ×3 及 runtime 未就绪、role-external-extensions 宽度、agent-catalog-continuation ×5 DNS 隔离、forge-distribution 超时、shell-execution-tool ×3 超时/取消及 EPERM；未归因于既有问题，修复后仅复验受影响场景。
  - `node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0` → 0，21/21。
  - `node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0` → 0，54/54。
  - `node --test tests/*.test.mjs` → 0，127/127。
- 4.2 未过：`node tests/offline/workflow-widget.mjs tui` → 1，Pi ready 超时；修正小写 script 匹配后复验 → 1，:204 清理 EPERM（.workflow-widget-DX12d4）遮蔽结果。修复退出与清理后补 TUI 四类共存、异常保留、Dashboard、切换恢复及项目隔离；监督自动推进需有效授权链可用后补验，暂停不作替代。
- 4.3 `node tests/offline/workflow-widget.mjs rpc` → 0，加载 dist/index.js，network 0；pi-forge-workflows aboveEditor 8 帧纯文本及 1 次省略 widgetLines；Plan 待审批→执行→暂停、Goal paused 0/17 0/60、Crew/Swarm 各 0/1 同屏再逐项撤下，Todos、queued Explore 不变（邻居为夹具输入）。
- 4.4 仅缺口记录完成，Pi Web 未测：`which pi-web` 无结果、`ls node_modules/.bin/*web*` 无匹配。具备可隔离客户端后连接离线 Pi 核验同键刷新、共存、切换、撤下，RPC 不替代 GUI。

- 4.2 失败后修正（复验结果见下）：旧隔离目录 .workflow-widget-DX12d4 的 ledger.sqlite 只读查询 workflows 返回空，不能推断已到达草稿阶段。驱动 tests/offline/workflow-widget.mjs:104–120、152–181、193–200、253–263 记录等待阶段及固定可见标记，失败先退出选择/清空输入，等待子进程管道关闭，超时仅回收本次子进程树；退出和目录清理异常不再覆盖首错，成功输出移至清理后。
- 4.2 单次复验 `node tests/offline/workflow-widget.mjs tui` → 1，`{"phase":"empty","visible":[]}`，`Error: timeout waiting for empty`（tests/offline/rpc-harness.mjs:171）。未再报 EPERM 或清理次错。tests/offline/workflow-widget.mjs:189 发送 `/widget-neighbours`，:140–143、216 未见 TodoNeighbour 和 WorkerNeighbour，尚未到 :217 写 Plan。仅证明相邻组件前置夹具未满足，不能归因于工作流或监督。修复相邻组件命令执行或显示后仅补 TUI，四类同屏、详情、恢复、异常保留和自动监督推进仍未证。3.4、4.1 缺口不变，RPC 不重跑，Pi Web 仍缺隔离客户端。
- 4.2 前置夹具修正：Pi interactive-mode.js:810–817、882–896 先绘制 UI 再启用提交和绑定扩展，模型名可见不能保证命令可用。tests/offline/widget-neighbours.mjs:9、33–40 改为仅 TUI 在 session_start 挂载原邻居；tests/offline/workflow-widget.mjs:124–131、195–196 等模型与两个真实组件文本同时可见后再继续，不再抢发启动命令。RPC 保留命令路径。
- 4.2 TUI 展示补验通过：`node tests/offline/workflow-widget.mjs tui` → 0，network:0，12 阶段通过（tests/offline/widget-neighbours.mjs:35、tests/offline/workflow-widget.mjs:124–129,148–156,223–258）。未再出现 empty 超时。TodoNeighbour、WorkerNeighbour 全程可见；Plan pending approval 0/2 → Goal paused 0/17 turns · 0/60 min 与 Plan dispatch paused、Crew 0/1、Swarm 0/1 同屏，Dashboard 断言通过；部分结束后 Swarm 1 blocked，最终撤下。另一会话为空，重开原会话恢复 retained 草稿，discard 后清空。
- 4.2 仍未全部通过：本轮未触发监督，待前项有效授权链可用后补 Goal 自动推进与异常保留，暂停不替代；未启动项目方案的排除仍缺直接证据。邻居为夹具，不替代 3.4 真实 Worker 隔离。4.1 主套件仍 14 败、3 errors，未重测；4.3 RPC 沿用已通过证据，Pi Web 仍缺隔离客户端。

增量核销（据交接，非重测；日志目录相对系统临时目录）：

- `tmp.6ac1H3X5Mq`：`npm_config_userconfig=NUL npm run build` → 0；`node ./node_modules/vitest/vitest.mjs run test/workflow-widget.test.ts -t 'retries failed RPC withdrawal|does not subscribe without a usable UI' --retry=0` → 2 过 16 跳。Worker 驱动原始换行导致解析失败，TUI 保存缺角色超时；以下为修正后结果（`tmp.e1qPJrSRFe`）。
- 3.4 `node tests/offline/workflow-widget-worker.mjs` → 0，off/no-ui/missing/throw 各 2 请求，仅 read，读取标记 false → true；Worker 未绑定监控，账本不变，无派工或 Goal 授权，仅回环。
- 4.2 `node tests/offline/workflow-widget.mjs tui-gaps` → 0，保存未派工，异会话可列而不显示；Goal 未批准 → 活动 → blocked: time budget，0/17 轮、0.05/0.05 分钟，空闲保留，撤下后为空，相邻两组件保留，网络 0。
- D6：4.1 共享主套件队列基准 10.9654ms 未达 <10ms，定位修复后补无重试回归。4.2 依赖前项可靠监督请求绑定，解除阻断后用隔离 Pi TUI 核对自动推进与实际轮次；时间耗尽不等于自动推进。Dynamic 可复用只读快照和会话生命周期，真实阶段接续须下游联验；4.4 Pi Web 缺口仍按上文保留。

- 4.2 D6 自动推进补核（静态，未运行 TUI）：src/extension-main.ts:422 注入启动服务，src/forge/workflows/launch-service.ts:278–292 对附加、恢复和新建监督均返回 blocked（无可靠的发送前否决）；src/forge/workflows/index.ts:299–310 在该服务存在时跳过通用轮次结算。未绕过授权或重跑耗时场景。待真实宿主支持发送前绑定校验和可信请求结算后，以隔离 Pi TUI 本地脚本模型核对同轮多工具计数不变、下一监督轮自动加一且与 Dashboard 一致。

最新核销（共享交接与日志 `/tmp/tmp.PRtpGcbrD2/`，未重测）：

- 4.1 修复后增量核销（交接 repairedProof，未重测）：拆出共享类型切断反向引用，命令改验六个名称的严格集合。`node --test --test-name-pattern=registers.the.complete.governance.tool.surface tests/workflow-commands.test.mjs` → 0，1/1；`npm run typecheck`、`npm run build` 各 → 0；`node ./node_modules/vitest/vitest.mjs run --retry=0 test/import-graph.test.ts` → 0，5/5。以下原全套失败均有对应复验，不代表修后全套重跑。
- 4.1 原全套结果。`npm run typecheck && npm run build` → 0；`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0` → 1，237 文件过/1 败，3536 过/1 败/8 跳；`test/import-graph.test.ts:70` 检出 9 条循环（main.log:148–229）。`node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0` → 0，21/21；同命令改用 `tests/workflows/vitest.config.ts` → 0，54/54。`node --test tests/*.test.mjs tests/workflows/*.test.mjs` → 1，223 过/1 败，`tests/workflow-commands.test.mjs:276` 期望 5 条命令，实际 6（mjs.log:241–265）。需消除循环、核对命令注册契约后复验失败项。`openspec validate --all --strict` → 0，11/11，非回归放行。
- 4.2 仍缺正向监督推进：`tests/offline/workflow-launch-tui.mjs:492–497` 验的是拒绝恢复后仍暂停。Dynamic 隔离 RPC 问答、失败及后继验收不证明 Goal TUI 轮次；当前阻断位置为 `src/forge/workflows/launch-service.ts:428–440,583`，恢复条件与补验步骤见上。4.3 沿用同键帧证据；4.4 仅完成缺口记录，Pi Web 仍未测。

本轮补验（监督恢复后，未重跑已过场景）：

- 4.2 正向自动推进与异常保留：`node tests/offline/workflow-widget.mjs tui-gaps` → 0，隔离 Pi/SDK 1.10.0，本地回环脚本模型共 2 次自动续跑请求；Goal 由 `unapproved 0/17` 自动推进至 `blocked: no progress 2/17 turns · 0/60 min · no progress 2`，等待 1.2s 后保留且无新增请求；`/goal dashboard` 显示 `Status: blocked: no progress`、`Turns: 2 / 17`、`No progress: 2`；未启动项目定义 `dormant` 在异会话可列而不进入 Widget，`/goal discard` 后撤下且目录仍排除；TodoNeighbour、WorkerNeighbour 全程保留，network 仅 loopback，隔离目录已清理。驱动同步改为本地回环脚本模型与 2 轮自动续跑断言，不再以暂停或“监督待核实”替代。
