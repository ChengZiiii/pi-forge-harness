## 1. 用户批准和前置归档后先做探针

- [x] 1.1 核实本 change 获用户明确批准且 `add-todo-list` 已归档，缺任一条件就停。记录当时的版本、在途工作、命令及工具清单、TUI 对照和待办回归入口；与 `native-computer-use` 同批时按届时基线核对，不写死命令总数。
  — 实测 2026-12-19：用户已批准；`add-todo-list` 已归档；版本 0.1.1、分支 `feat/unify-forge-workflow-execution`；基线记录 `archive/2026-12-19-native-cu-workers/evidence/01-baseline.json`、`12-surface-baseline.json`。
- [x] 1.2 在隔离环境用真实 Pi 1.10.0 与离线脚本提供者探明 `mode`、`hasUI`、项目及会话 ID、重复绑定、切换和关闭顺序。参照待办驱动录下 `setWidget` 文字帧及省略 `widgetLines` 的撤下帧，确认不回 UI 响应也能继续。
  — 实测 2026-12-19：隔离真实 Pi RPC 探针与 `52-workers-rpc.txt`、`52-todo-rpc.txt` 验证 mode/hasUI/会话归属、重复绑定、切换/关闭与 setWidget/撤下帧（无 widgetLines）；无响应继续运行由 `52-tui-todos.txt`、`52-workers-rpc.txt` 覆盖。
- [x] 1.3 用受控派发复现空闲后直派、容量排队、转运行和终态，确认哪些没有现成刷新事件，记录 `listAgents()`、`ownsAgent`、时间字段及 `/agent` 描述来自原文的脱敏样例。若必须改 D2 禁改区才能满足要求，停下交用户复核。
  — 实测 2026-12-19：真实 RPC 驱动覆盖空闲直派、排队、转运行、终态（`52-workers-rpc.txt`）；记录字段与脱敏描述由 51 单测与 `52-workers-rpc.txt` 覆盖；未改 D2 禁改区。

## 2. 只读投影与隐私

- [x] 2.1 在 `src/ui/` 接入只读快照及项目、会话归属校验。用冻结记录和混合归属样例验证仅本会话 `running`、`queued` 入选，不漏直派或后台记录；无 ID、归属不明、其他项目、其他会话及终态不计入总数，不写回记录。
  — 实测 2026-12-19：51 主 Vitest 与 `node --test tests/*.test.mjs` 中投影/归属/冻结/不写回用例通过；证据 `51-vitest-main.txt`、`51-node-test.txt`。
- [x] 2.2 实现快照与指定时间到文字行或空态的纯函数。固定时钟单测覆盖 D3 示例、空表、同名、同时间稳定排序、超过三名、全排队、缺失时间、负时长及跨一小时；核对首行总数、余量、最多五行和排队无秒表。
  — 实测 2026-12-19：固定时钟纯函数单测通过（`51-vitest-main.txt`、`51-node-test.txt`）；真实 RPC 帧 `52-workers-rpc.txt` 验证首行总数/余量/最多五行/排队无秒表。
- [x] 2.3 用中文长名、组合字符、路径、换行、ANSI 和含原文的描述做负例，验证角色 24 列内完整截断或回退，帧中无敏感字段、控制序列或专属协议内容，不访问终端宽度。
  — 实测 2026-12-19：隐私/截断/ANSI/无终端宽度访问由 51 单测和 `52-workers-rpc.txt` 帧断言覆盖。

## 3. 展示接线与会话隔离

- [x] 3.1 仅在 `src/extension-main.ts` 的 UI 绑定区及 `src/ui/` 接入 `LiveWidgets` 分发。测试仅 RPC 主会话且有可用 UI 时设置 `pi-forge-workers`、`aboveEditor` 和文字数组；TUI、print、json、未知模式、子会话、无 UI 与方法缺失均无本键调用或新计时器。保留原面板调用行为。
  — 实测 2026-12-19：51 单测与 `52-workers-rpc.txt`、`52-todo-rpc.txt`、`52-agents-overview-rpc.txt`（含 print/json 双模式）验证仅 RPC 主会话设置键、其他模式零调用；TUI 实机无额外面板见 `44-wt-summary.md`。
- [x] 3.2 实现首次采样、事件合并、1000 毫秒空闲及活动补查、按成功内容去重和空态撤下。模拟时钟验证事件风暴及重复绑定不加速、不推迟、不叠加计时器，静止排队不重发，无事件变化能被发现，有到空只清一次，恢复同文可重显。
  — 实测 2026-12-19：模拟时钟单测通过（`51-vitest-main.txt`、`51-node-test.txt`）；真实 Pi RPC 帧验证首帧、去重、空态撤下与活动补查（`52-workers-rpc.txt`）。
- [x] 3.3 实现会话代次、失效检查和幂等释放。覆盖相同 UI 换会话、失效 getter、旧工具事件、迟到计时、重复关闭及发送与撤下抛错；核对旧键在新首帧前尽力清除，无跨会话覆盖、残留计时器或紧密重试。
  — 实测 2026-12-19：代次/失效/幂等/抛错/旧键清理用例由 51 单测与 `52-workers-rpc.txt` 切换/关闭帧覆盖。
- [x] 3.4 对照同一业务脚本有无本展示、反复刷新和 UI 出错的调用记录。断言仅刷新时模型请求、账本写入、派发均为零；完整脚本无额外调用，历史、排队、结果及结算一致。不得用禁改文件无 diff 代替行为断言。
  — 实测 2026-12-19：51 单测与 `52-workers-rpc.txt`、`52-todo-rpc.txt`、`52-agents-overview-rpc.txt` 核对 requests/ledger/dispatch 差异为零，完整脚本结果一致；真实模型调用与外联为零。

## 4. 真实宿主与收尾条件

- [x] 4.1 到验证阶段再读工作区 `docs/sandbox-verification.md`。同一候选执行 `npm run typecheck`、`npm run build`、主 Vitest、Forge 工具和工作流两套 Vitest、`node --test tests/*.test.mjs`，记录退出码、通过、跳过与失败原因；核对命令与工具面没有本 change 引入的变化。
  — 实测 2026-12-19（同一候选）：typecheck EXIT 0、build EXIT 0、主 Vitest 155 文件 2265 passed / 6 skipped / 0 failed EXIT 0、forge-tools 21 passed EXIT 0、workflows 53 passed EXIT 0、`node --test tests/*.test.mjs` 115 pass / 0 fail EXIT 0；证据 `51-*.txt`；命令/工具面无本 change 新增或删除。
- [x] 4.2 参照 `tests/offline/todo-rpc.mjs` 增加真实 Pi `--mode rpc` 离线驱动。逐帧验证 `extension_ui_request` 的 `method`、`widgetKey`、`widgetPlacement`、`widgetLines`、帧间隔与隐私；覆盖初始空闲、直派、排队、运行、超限、结束、取消、切换和关闭。撤下帧无 `widgetLines`，不接受 `[]` 或 `null`，标准输出无协议外文本。
  — 实测 2026-12-19：`52-workers-rpc.txt` EXIT 0，真实 Pi 1.10.0 RPC `pi-forge-workers` 全帧断言通过（method/keys/aboveEditor/文字数组/撤下无 widgetLines/无 []/null/无协议外输出/隐私/间隔），覆盖空闲、直派、排队、运行、超限、结束、取消、切换、关闭。
- [x] 4.3 在同一 RPC 会话同时显示待办和 worker，按键重建客户端状态，分别让待办先清、worker 先清，核对另一键仍独立更新；重跑待办与总览回归，实跑 print/json，确认不新增输出。记录脚本请求及外联情况，真实模型调用和外联均为零。
  — 实测 2026-12-19：`52-workers-rpc.txt`、`52-todo-rpc.txt`、`52-agents-overview-rpc.txt`（含 print/json 双模式）、`52-tui-todos.txt`、`52-tui-u02.txt`、`52-tui-agents*.txt` 全部 EXIT 0；共存/独立清除/重建、总览与待办回归、print/json 无新增输出均验证；脚本请求计数明确、外联 0、真实模型调用 0。
- [x] 4.4 主代理用 Computer Use 操作真实 Windows Terminal 中的 Pi 1.10.0 TUI，对照 1.1 基线逐项核对空闲、运行与排队、待办共存、树和 AGENT TOP 原有开关、缩窄、结束、换会话和继续输入。记录窗口尺寸、步骤与脱敏证据，确认无额外文字面板、布局变化或焦点干扰；缺失或失败不交接。
  — 实测 2026-12-19：真实 Windows Terminal + Pi 1.10.0 核对空闲、运行与排队（3 active/1 queued/4 行）、待办共存、AGENT TOP 原开关关闭/重开、仪表盘打开、Worker 结束、`/new` 后继续输入、缩窄（约 960×1208 可读折行）、`/quit` 退出，截图 `44-wt-*.png`；首次 `y` 树浮层被活动 Windows IME 合成拦截（留痕 `44-wt-dashboard-y-attempt.png`），同日切英文输入模式重跑成功：`y` 显示 Execution Tree 浮层（4 个 agent 含 id/[status] 与导出页脚）、再按 `y` 还原卡片列表（`44-wt-y-rerun-idle.png` 至 `44-wt-y-rerun-back.png`）；TUI 无额外 `Forge 子代理` 文字面板、无布局或焦点干扰。
- [x] 4.5 按 D6 对账 FrostPi 实显：本机未安装，不自行安装，标记未验并记录原因、已有证据边界、负责人、补跑条件及步骤。若已有用户提供的可用环境则实测并留证，不用假客户端或协议帧代替 GUI；核对上次闭环，不连续挂同一笔账。
  — 实测 2026-12-19：FrostPi 未安装且未获授权安装，GUI 未验，已记 D6（缺口/原因/已证范围/负责人/补跑步骤/证据位置见 `56-d6-accounting.md` §3）；已核对上一闭环同样挂 FrostPi GUI 未验，本次为连续同一欠账，已在 D6 明示并交用户决定，不用协议帧代 GUI，不自行安装。用户 2026-12-19 在真实选择中明确选择“这次不看了，直接算过，记一笔‘经你同意豁免’”，按用户豁免关闭本轮 GUI 检查欠账（不声称 GUI 已实测）；D6 §3 已记录豁免。
- [x] 4.6 必验通过、实际失败返工复跑后，复核禁改边界和原工作树，按工作区要求归置探针。运行 `npx --no-install openspec validate rpc-workers-widget --strict` 和 `npx --no-install openspec validate --all`，各项附实测事实再勾选，交用户验收。不运行 `package.mjs`，不安装、发布、提交、推送或自行归档。
  — 实测 2026-12-19：探针收纳于 `archive/2026-12-19-native-cu-workers/probes/`，临时 `.wt44-*`/`wt44-state.json` 已清理，无残留 WindowsTerminal/探针进程；`rpc-workers-widget --strict` valid exit 0、`native-computer-use --strict` valid exit 0、`validate --all` 6 passed / 0 failed exit 0（`57-openspec-validate.txt`；D3 命令授权与 FrostPi 豁免后复跑 `63-openspec-validate.txt` 同 6 passed）；未运行 `package.mjs`，未安装/发布/提交/推送/归档；4.4 已同日实机复跑解决，4.5 经用户明示豁免，交用户验收。
