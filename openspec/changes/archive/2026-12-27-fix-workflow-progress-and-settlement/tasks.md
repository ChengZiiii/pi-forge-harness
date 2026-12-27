## 1. 复现与基线

- [x] 1.1 先记录真实 Pi 等待与提问事件顺序、暂停回执、关闭操作、队首和冲突选择；每条保留触发条件与反例，已满足者只补回归证据。
  - 基线：`archive/2026-12-27-forge-review/fix-workflow-progress-and-settlement/` 下 `wait-pi.mjs` 对原 dist 实跑 Pi core 双 Agent：两种来源均停在 ask→steer→get 或 get→ask→steer，零交付。源码最小用例先复现单席返回空、关闭后仍 applied、旧活动 A 挡 B、实际在途误报 continue；纯引擎暂停能收回执。旧 dist 对照 `dist-baseline.config.mjs` 进一步复现普通和 Channel 均报 verify worker receipt or acceptance，取消、过期、非法三反例未通过验收（符合预期），关闭菜单新旧均可误操作。非完整插件 E2E。

## 2. 实现与针对性回归

- [x] 2.1 打通阻塞问题与结果等待；覆盖先问、先等、取消等待、终态竞争、无关通知和重送，核对问题可答、最终交付唯一、监听释放。
  - `test/workflow-progress-settlement.test.ts:45–82`：两种顺序均可按 ID 答复，重复提问不重复结清，普通消息和其他 Worker 不解锁；取消、终态竞争后监听为 0。`pi-progress.config.mjs` 源码内环 4/4，`pi-events.log` 四组均 answered、交付 1、通知 0。
- [x] 2.2 区分已派出结算和新增派发；对照普通、租约两阶段暂停，检查恢复只派第二项一次，撤销、过期和非法回执不复活。
  - 二轮复测：test/dynamic-progress-settlement.test.ts:128 普通/租约 × 有无正文 × 暂停对照，修前仅暂停 4 例失败；修后 8 例通过，错误不验收、暂停不派、恢复只重试一次，含末检合计扣 4 次。
  - `test/dynamic-progress-settlement.test.ts:89–125` 7/7：真实启动和 SQLite，脚本 Worker，普通及租约暂停收首项、无新增，恢复多次 wake 仅派第二项一次，两次 Worker 加固定检查共三次扣账并 closed；重送不重复入账，错误代次、撤销、非法、过期、来源或角色变化不放行。
- [x] 2.3 调整冲突候选与可用席位判定；单席 A 保留 x、B 等 x、C 可用 y 场景覆盖 reported、failed、Crew 波次与 Swarm 公平性。
  - `test/workflow-progress-settlement.test.ts:86–100`：两种保留态在 Crew、Swarm 单席均选 C，释放后选 B；Crew 后波不提前，独占排空不阻塞独立 y。
- [x] 2.4 统一监督资格选择；以两目标冷重启和真实在途对照，核对无离线计时、无重复请求、队首状态正确、迟报归原活动。
  - 二轮复测：test/workflow-progress-settlement.test.ts:211–265 冷启动新代次、未结 claim、在途、dashboard、单项、Widget、完成回执。修前 3 例失败；修后同轮请求仍阻塞，冷请求按原对象核验一次，B 接续，查看不写入。
  - `test/workflow-progress-settlement.test.ts:108–141`：SQLite 重开、换控制代次，A 保持待核实且未加离线时长，B 合格；真实 WakeCoordinator 未结 claim 跨时钟推进只提交 1 次，观察后释放；活跃 A 暂停仍阻止第二监督，迟报去重只扣 A。
- [x] 2.5 按操作核实终态；测试新开已关闭记录、旧菜单、直接控制及挂载 Goal，核对历史不变且有效监督控制仍可用。
  - 二轮复测：test/workflow-progress-settlement.test.ts:202 旧 /crew stop、/swarm pause、plan_stop 修前 3 例未拒绝；修后确认仍拒绝且原记录不变。含以上增量的定向 Vitest --retry=0 16 文件 193 通过，工作流 2 文件 47 通过；Pi Agent 内环 4 通过，不代替 3.1。
  - `test/workflow-progress-settlement.test.ts:142–157,172–187`：RPC 选择夹具新开无控制，旧菜单关闭后不执行；旧引用 stale，新引用三项 blocked，历史不变，独立 Goal 仍可暂停/恢复。

## 3. 真实链路与收尾

- [x] 3.1 在真实 Pi 用隔离的确定性响应驱动普通 Worker、Crew、Swarm、Dynamic 问答与结算，实测暂停恢复、重启和控制，核对实际派发数、事件顺序、预算及最终账本。
  - 2026-12-27，唯一仓库根 `pi-forge/`，`docs/reconcile-historical-design` 68b8b05 + 并行未提交构建，Forge 0.9.1；`dist/index.js`、`dist/extension-main.js`、`dist/forge/workflows/dynamic/runtime.js` SHA-256 前缀分别为 f6587e3070d78da3、96e6df16a0e8d866、19d4e26c03191f5c。Node 24.14.0，`export PI_CMD="$(pwd -W)/node_modules/.bin/pi.cmd"`，Pi/SDK 1.10.0。真实 Pi 装载 dist，本地脚本响应，仅隔离回环，未请求外部模型。下文 `D=archive/2026-12-27-forge-review/fix-workflow-progress-and-settlement`。
  - `for s in crew-question swarm-question restart-question cancel-question goal-gap attach-resume; do node tests/offline/workflow-launch-rpc.mjs --scenario=$s; done` 全部退出 0。Crew/Swarm 各 1/2 个原尝试，4/6 次 Worker 模型请求，协调者 0 次；撤销、重启后旧问题不可答。`for s in questions channels restart cancel; do node tests/offline/dynamic-rpc.mjs --scenario=$s; done` 全部退出 0，Worker 答复不消费 Dynamic ask/hole，channels 验收 13。`node "$D/wait-pi.mjs"` 内环另计 4/4。
  - `for s in ask-first wait-first solo lease solo-retry lease-retry solo-cancel lease-cancel solo-invalid lease-invalid crew swarm crew-failed swarm-failed goal goal-cold orphan legacy sync; do node "$D/progress-host.mjs" "$s"; done` 各退出 0，前 17 项见 `host-matrix.jsonl`。普通 Agent 两种顺序均答原问题、唯一最终结果、1 回执。单席 A reported/failed 后派 C 而 B 等待。普通/租约暂停时各 1 次，恢复后第二项仅 1 次，含末检共 3 回执/3 扣账；错误重试各 4，非法回执不验收。撤销后仅 1 扣账，执行 stopped，Worker 未证实停止按 `src/agent-manager.ts:1270–1288` 留观，不计已停止。自然关闭后三项直接控制 blocked；legacy 的 `/plan stop|pause|resume` 确认后也拒绝，历史未变。sync 用原 sessionFile 重开，仅一次 Agent，SDK 3 次。
  - Goal 在途 dashboard/show/Widget 均显示 supervision-in-flight，A/B 正常各 2 轮；仅终止本夹具 Pi 树，按 `tests/offline/restart.mjs:100–108` 显式恢复控制权后重开同一会话（无未结 claim），待检 A 完成计 1 轮，旧活动 A 待核实计 0 轮/0 分，B 均接续 2 轮。`node tests/offline/workflow-widget.mjs rpc` 及 `node "$D/progress-tui.mjs"` 退出 0：真实 Pi 交互模式管道 + xterm，非真实窗口/PTY；2 次本地请求后无进展，Dashboard 2/17，保留已有用量目标，清除未使用草稿，邻居仍在。
  - 联调返修：仓库 PI_CMD 下 `node tests/offline/workflow-widget.mjs tui`、`node tests/offline/workflow-widget.mjs tui-gaps`、`node tests/offline/tui-dynamic.mjs --scenario=goal` 均退出 0。粘贴命令及 /quit、已用目标拒绝丢弃保持 2/17、无用量草稿删除、范围确认明确选中后暂停重开恢复。`node tests/offline/workflow-launch-rpc.mjs --scenario=sync` 对两次退出新增 0 断言，原 12000ms 未变，实得 sdkCalls=3、主/Worker 各 2；此前覆盖不足未复现，不推定原因。
- [x] 3.2 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。
  - 本轮 `npm run typecheck`、`openspec validate fix-workflow-progress-and-settlement --strict` 通过，Vitest `--retry=0` 定向主套 15 文件 155 例、工作流 2 文件 47 例通过。隔离夹具清理自身目录；统一构建与完整真实宿主证据待补。
  - 宿主验收另跑 `npm run typecheck`、严格校验通过；`node node_modules/vitest/vitest.mjs run --retry=0 --maxWorkers=1 test/{workflow-progress-settlement,dynamic-progress-settlement,workflow-question-matrix,workflow-question-revoke,workflow-control-matrix,tools-get-result}.test.ts` 6 文件 87 通过（初跑默认并发 13 失败，含 5 秒超时，串行未放宽门槛）。未自行构建或跑全量，交集成人核对统一构建和全套。未测真实模型、GUI；释放 x 后 B、迟报去重、旧菜单竞争、过期及角色变化仅定向回归，非本轮宿主实测。
  - 附加旧驱动未过，勿计全绿：默认 Pi 1.12.0 不符固定 1.10.0，改用仓库 Pi；该版本 `node tests/offline/workflow-launch-rpc.mjs --scenario=sync` 两次卡在 SDK 调用数不足 3；`node tests/offline/workflow-widget.mjs tui` 退出等待超时、`tui-gaps` 等 dashboard 超时，后者还假定已用 Goal 可丢弃，与 `src/forge/workflows/commands.ts:1252–1256` 冲突；`node tests/offline/tui-dynamic.mjs --scenario=goal` 等 source approved only 超时。独立验证见 3.1，不改原测试；Dynamic TUI 原场景需按现行交互取证后重跑，不由 RPC 推断通过。

## 收尾核查（2026-12-27）

宿主 1-1 复跑 `archive/2026-12-27-forge-review/host-1-1/{sync,tui,tui-gaps,goal}.log`（首行命令，末行退出码）：沿用已修驱动和已有 dist，仓库 Pi/SDK 1.10.0，四项一次通过。sync SDK 3 次、主与 Worker 各 2 次；Widget tui、Dynamic goal 零网络，tui-gaps 仅回环 2 次，已用目标保留 2/17、未用草稿撤回。未测 GUI 或真实模型。

独立复跑见 `archive/2026-12-27-forge-review/host-0-1/{sync,tui,tui-gaps,goal}.log`（首行命令，末行退出码）：仓库 Pi/SDK 1.10.0，四项均退出 0。sync SDK 3 次、主与 Worker 各 2 次请求；Widget tui 零网络，tui-gaps 仅回环 2 次、撤回无用量草稿后保留 2/17；Dynamic goal 零网络。使用已有 dist，不代表构建、GUI 或真实模型验证。

交接中的旧驱动失败以本文件“联调返修”实测为准；原 sync 历史覆盖不足原因仍未确定，不把撤销视作确认停止。重跑：设仓库 PI_CMD 后 `node tests/offline/workflow-launch-rpc.mjs --scenario=sync`、`node tests/offline/workflow-widget.mjs tui-gaps`、`node tests/offline/tui-dynamic.mjs --scenario=goal`。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- host-1-1/{sync,tui,tui-gaps,goal}.log 所列四条原命令均退出 0，取代早期失败状态；sync 历史调用数不足的原因不明，不外推 GUI。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
