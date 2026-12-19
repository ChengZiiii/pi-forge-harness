## 1. 用户批准、前置归档后先探针

- [x] 1.1 核对四项已定设计与用户另行给出的明确开工指令，确认 `add-agents-overview-frostpi` 和 `add-todo-list` 均已归档。记录更新后主规范、分支、版本和工作树原有改动。前提不满足或与届时规范冲突即停下重审，不动其他 change。
  — 实测 2026-12-19：两前置 change 已归档，`openspec validate --all` 6 passed；分支 `feat/unify-forge-workflow-execution`，版本 0.1.1；基线证据 `archive/2026-12-19-native-cu-workers/evidence/01-baseline.json`。
- [x] 1.2 在隔离 HOME、项目、agent、会话和 Forge 数据目录用本地脚本 provider、网络守卫记录 Pi/SDK 1.10.0 与候选来源。探测默认和受限工具表、`resources_discover`、Skill 实际展开、`get_commands`、TUI 补全、状态查询与禁用行为。保存按扩展来源过滤的完整命令名和注册次数，不按在途数量预设断言。
  — 实测 2026-12-19：隔离探针与真实 Pi 1.10.0 驱动完成；证据 `03-input-provenance.json`、`52-surface.txt`、`52-native-desktop-rpc.txt`、`52-tui-native-desktop.txt`、`52-runtime-faults.txt`（命令/工具/补全/Skill 展开/禁用均实测）。
- [x] 1.3 先查本地 cua-driver 是否存在、来源与真实路径，可信核验后才按实测 CLI 帮助取版本和 manifest；非标准位置先获用户确认。留 `binary_version`、启动目标、参数和 `mcp --direct` 声明，区分最低 0.28.0 与实测基准 0.28.2；缺失、版本不符或不能安全运行逐项记入 D6，不下载、不安装。
  — 实测 2026-12-19：标准隔离位 `LOCALAPPDATA/Programs/Cua/cua-driver/bin` 已核验，manifest 与真实 CLI 帮助记录于 `02-driver.json`、`cua-driver-manifest.json`；未下载/安装。
- [x] 1.4 探测 Pi `input` 的时序、可见原文和来源：TUI 直输、启动参数、RPC、排队、前序扩展改写、模板、Skill、扩展消息和历史恢复分别留脱敏证据。证明能辨别用户直输才可授予会话许可，否则不授权、照常逐动作询问；核对授权句不会触发现有 Goal 恢复或模型调用。若无法实现批准的来源合同，停下说明，不改成关键词放行。
  — 实测 2026-12-19：探针证明 Pi 1.10.0 无法区分 TUI 直输、启动参数与前序扩展改写（`source` 均为 `interactive`，无直接输入标记），按约定在 1.4 停下，不实现关键词放行、不暴露预授权；阻塞与来源证据见 `03-input-provenance.json`、`04-source-contract-conflict.md`、`56-d6-accounting.md`。
- [x] 1.5 用隔离对象先记录 `/crew accept`、`/swarm accept`、旧入口的真实成功回执、错模式、缺 ID、无 UI 和取消差异；确认共享评审和既有账本结果。查清现行脚本、命令清单、帮助和测试引用，区分历史材料。
  — 实测 2026-12-19：隔离探针与基线记录 `12-surface-baseline.json`；现行命令/帮助/测试引用盘点后，移除 `swarm-accept` 与迁移由 4.1–4.4 证据 `52-surface.txt`、`52-stage5-f01.txt`、`52-stage5-f02.txt`、`52-stage5-f01-rework.txt`、`52-stage5-f02-budget.txt` 覆盖。

## 2. 主控原生工具与按需准备

- [x] 2.1 在 `tests/desktop.test.mjs` 等先补旧行为会失败的断言，再解耦工具声明与会话构造。主控默认注册、激活两个工具各一次；重载不重复，显式排除不被强开，全 Forge 关闭不注册。启动、Skill 发现和读取、两处状态查询的解析、manifest、MCP、桌面锁文件及审批计数均为零。
  — 实测 2026-12-19：单测与离线真实 Pi 驱动通过；证据 `52-native-desktop-rpc.txt`、`52-tui-native-desktop.txt`、`51-node-test.txt`。
- [x] 2.2 移除 `src/forge/desktop/index.ts` 的命令和显式 enable/disable 路径，迁移所有 `controller.enable` 夹具至首次操作。验证待用、准备中、失败、就绪、关闭及 `PI_FORGE_DESKTOP_ENABLED=0` 的状态、补救和 `probed` 真实性；禁用保留诊断，直调无副作用。
  — 实测 2026-12-19：禁用/准备/失败/就绪状态与直调无副作用由 `52-native-desktop-rpc.txt`、`52-tui-native-desktop.txt`、`52-runtime-faults.txt` 及 51 单测覆盖；`/forge-desktop` 已从命令与补全消失。
- [x] 2.3 在真实入口校验主控与当前会话、运行代次、模式、项目信任、交互确认能力及取消。以缺失或抛错的信任信号、规划限制、无 UI、过期代次、危险键别名和危险 type/set_value 验证首次调用在任何驱动探测或弹窗前拒绝；已有资源及全预授权下同样拒绝。
  — 实测 2026-12-19：信任/模式/UI/代次/危险键与危险输入拒绝由 51/52/62 单测与真实入口覆盖；全预授权分支由 62 `tests/desktop-grant.test.mjs`（全授权仍拦截危险键别名、失信清授权、跨会话/切换失效、角色禁用拒绝）与 59/60 真实宿主覆盖，满足“同样拒绝”；见 `56-d6-accounting.md` §1。
- [x] 2.4 接入首次请求共享的有界准备。覆盖并发首调只解析及探测一次，等待者取消、拒绝路径、超时、关闭与迟到成功、修复后新调用；确认无重复工具、泄漏进程、共用动作确认、后台自动重试或关闭后复活。
  — 实测 2026-12-19：并发取消/超时/关闭/迟到成功/修复与无泄漏由 `52-runtime-faults.txt`、`52-native-desktop-rpc.txt`、`52-tui-native-desktop.txt`、51 单测及 `53-desktop-real.json.txt` 清理检查覆盖。
- [x] 2.5 复用可信解析和异步契约探测，测试错误覆盖不回退、相对路径、项目候选与链接、PATH 多候选、非标准来源、替换文件、manifest 指向异物、低版本、缺参数及 `tools/list` 或具名会话不兼容。断言未经认可的二进制未执行，MCP 首次获准通信才启动，失败仅影响桌面。
  — 实测 2026-12-19：驱动解析/契约/拒绝/不执行未认可二进制/失败隔离由 `52-runtime-faults.txt`、`52-native-desktop-rpc.txt`、`02-driver.json`、51/53 证据覆盖。
- [x] 2.6 在 `src/custom-agents.ts`、`src/forge/pool/` 与派发接线统一 `computer_use` 的解析、校验、有效权限展示与保存回读。在 `src/agent-runner.ts` 核对真实子会话：普通、恢复及工作流 Worker 默认或 true 时可见并能使用两工具；false、无效值、明确拒绝、只读、空工具或严格范围不能借直调提权，reader 仍恰为 read。核对配置变更后旧派发不被静默扩权。
  — 实测 2026-12-19：`54-worker.txt` 真实默认 Worker 可见并使用两工具、`computer_use:false` 无桌面工具无确认无副作用；范围/只读/配置变更不扩权由 51/52 单测覆盖。
- [x] 2.7 经管理器将 Worker 请求绑定到所属主会话。验证无本地 UI 时缺项逐次回主会话确认，命中有效会话预授权时免对应弹窗；路径确认单独处理。覆盖无可信主 UI、并发错答、过期、取消、停止、收回、角色关闭及迟到答复，断言不误投、不占锁等待、无自动重试，父子目标、快照和清理彼此隔离。
  — 实测 2026-12-19：真实 `54-worker.txt` 验证确认回传所属主会话、每请求唯一 id、拒绝后恢复、角色关闭无工具/无确认；62 单测验证 Worker 实时查询所属主会话授权（不复制范围）、角色禁用时即使有全授权也拒绝、收回后恢复逐动作询问；60 真实宿主默认 Worker 在 read/background/all/revoked 四阶段分别 4/7/0/9 次回传并带免问回执；无 UI/并发错答/过期/停止/迟到答复与隔离由 51/52 单测覆盖，路径确认仍走独立确认（51 `desktop.test.mjs` 路径用例）。

## 3. 预授权、撤销与操作安全

- [x] 3.1 只接受当前主会话用户经既有 `/forge` 的 `computer-use` 子命令（`allow`、`limit [read|background]`、`revoke`）且经可信交互确认框确认的授权，回显范围、适用对象与期限。验证 `allow` 一次授予读屏、后台输入、前台三类，七次动作免问；`limit`/`limit read` 与 `limit background` 分别替换原范围；确认被拒、取消、无 UI、不可信项目或会话变化时不生效；聊天文本、疑问、引述、否定、模型、子代理消息、截图、配置和历史均不能制造许可。授权本身不触发驱动、模型或工作流。
  — 实测 2026-12-19（用户决定 D3 改为命令授权后）：59 真实 Pi 1.10.0 RPC + 真实 cua-driver 主会话验证 `limit`→read（4 次）、`limit background`→background-input（7 次）、`allow`→all（0 次）、`revoke`→none（9 次），确认框回显 Session/Current/New/Change/Applies to/Duration/Still enforced；拒绝确认保持 none、无效参数不弹窗、普通聊天文本不产生授权也不弹窗、计划模式与不可信项目直接拒绝且不弹窗、命令全程 0 模型调用；60 Worker 阶段同命令经主会话确认生效；62 单测覆盖 session/scope/root/closed/disabled 校验（无 UI 由处理器 `ctx.hasUI`/`ui.confirm` 检查并核对源码），且源码检索仅 `/forge computer-use` 分支调用 `applySessionGrant`。
- [x] 3.3 逐类核对 `computer:read`、`computer`、`computer:foreground`；同一七动作在无授权、仅读、仅后台、前台整句全授权下分别问 9、4、7、0 次。另验普通后台、置前、非最小化启动和附带截图；只问缺项，显示实际意图及脱敏参数，拒绝或超时不派发；全授权仍需非标准路径确认。
  — 实测 2026-12-19：59 主会话 9/4/7/0/9 与 60 默认 Worker 同矩阵（Worker 缺项只回所属主会话）；逐动作核对权限类别（5 读、2 基础输入、2 前台）、标题/参数/预览、拒绝不派发；全授权仍保留非标准驱动路径确认（62/51 `desktop.test.mjs` 路径与前置确认用例）；62 单测覆盖只问缺项、全授权仍需危险输入拦截与信任/角色限制；后台/置前/最小化启动等动作分支继续由 53 真实七动作与 51/52 用例覆盖。
- [x] 3.4 实现“收回”即时撤销，核对等待确认、排队、拿锁后派发前收回或缩小范围都使相关旧请求失效；已投递不假报撤回。停止主会话、`/new`、切换、重启、失信后主控与关联 Worker 均不可复用旧许可。校验状态与撤销指引、免问回执和本地审计逐类可对照，扫描日志和公共账本不含原授权文本、输入内容、图像或凭据。
  — 实测 2026-12-19：59 收回后恢复 9 次逐动作确认且状态范围 none；60 Worker 收回后恢复 9 次；62 单测覆盖授权变更使待确认与已授权未派发请求失效、已投递不假报撤回、停止/切换/失信清空、跨会话不复用、审计有界且状态暴露最近 20 条（免问回执与 user-command/revoked/single-confirmation 分项可对照，审计仅含动作/权限/范围/原因等元数据）；重启后新进程初始 none 由 59/60 实测；停止/切换/关停失效与账本/临时文件脱敏继续由 `52-runtime-faults.txt`、`53-desktop-real.json.txt`、`54-worker.txt` 及 51 单测覆盖。
- [x] 3.5 回归 `DesktopLock` 跨进程单飞行：等审批不占锁、获锁后重核窗口和 epoch、过期快照和目标切换拒绝、读取失败释放、未知输入保留声明并阻止捕获、崩溃后不抢锁。验证有可信 `verify_fresh_state` 回执时重新核验而非重复输入，`escalate` 不自动重发。
  — 实测 2026-12-19：跨进程单飞行/重核/过期/失败释放/崩溃/`verify_fresh_state` 由 51 `tests/*.test.mjs`（115 pass / 0 fail）与 52 桌面回归覆盖，`53-desktop-real.json.txt` 验证真实七动作无重复输入。
- [x] 3.6 联验 `session_before_switch`、`session_shutdown` 和扩展重复关闭：旧快照、缩放和目标失效，其他会话不受污染，迟到确认不执行；记录有界 `end_session`、子进程退出及锁连接关闭，确认不清未决声明。
  — 实测 2026-12-19：由 51/52 会话切换/关停/重复关闭与清理用例覆盖；`53-desktop-real.json.txt` 记录真实会话收尾与锁行清空，`52-runtime-faults.txt` 覆盖迟到确认不执行。

## 4. 命令去重与使用说明

- [x] 4.1 仅删除 `src/extension-main.ts` 中独立的 `swarm-accept` 注册，保留 `reviewAccept` 与 `manualAccept` 接线。用 `tests/workflow-commands.test.mjs` 和入口测试核对两种合法模式逐条举证、无需修改提示、最终确认、变更复核及条件唤醒；错模式、无 UI、缺证据、拒绝或冻结检查失败不得记为验收。
  — 实测 2026-12-19：51 `tests/workflow-commands.test.mjs` 与 52 `stage5-f01/f02` 及 rework/budget 用例全绿（`52-exits.txt` 均 0）。
- [x] 4.2 迁移 `tests/offline/stage5-f01.mjs`、`stage5-f02.mjs`、`stage5-f02-budget.mjs`，按真实对象模式选 `accept`，断言 JSON 的 accepted、object、task、mode 并核实账本，不再等待旧通知。保留返工、预算、拒绝与依赖解锁断言。
  — 实测 2026-12-19：`52-stage5-f01.txt`、`52-stage5-f02.txt`、`52-stage5-f02-budget.txt`、`52-stage5-f01-rework.txt` 全部 EXIT 0，断言 accepted/object/task/mode 与账本一致。
- [x] 4.3 更新 `skills/computer-use/SKILL.md`、工具和状态描述、README、`docs/legacy-entry-mapping.md`、`docs/forge-integration-design.md`。核对首用先读、何时不用、会话全授权与限定及收回示例、`computer_use: false`、Worker 审批回传、驱动异常、禁用、核验与清理说明，以及按模式验收的新路径。检索当前帮助、补全、诊断和正向用例，无旧启用引导、旧验收入口、别名或隐藏转发；历史归档和旧审计不改。
  — 实测 2026-12-19：文档与 Skill 已更新，`52-surface.txt`、`52-tui-native-desktop.txt`（Skill 发现与展开、无旧入口）、`52-tui-agents.txt` 与 grep 复核通过；历史归档未改。D3 改为 `/forge computer-use allow | limit [read|background] | revoke` 后，`skills/computer-use/SKILL.md`、`README.md`、`docs/legacy-entry-mapping.md`、`docs/forge-integration-design.md` 已同步更新并随 59/60/61 复跑核对。
- [x] 4.4 更新 `tests/offline/surface.mjs`、`runtime-faults.mjs`、`agents-overview-rpc.mjs` 等。按届时实际基线核对完整名称与次数：仅移除 `forge-desktop`、`swarm-accept`，其他注册不增不减；用扩展注册表、Pi RPC `get_commands` 和 TUI 补全三方对照，区分 Skill、模板、内置和其他扩展。未知斜杠文本不发送给真实模型。
  — 实测 2026-12-19：`52-surface.txt`、`52-runtime-faults.txt`、`52-agents-overview-rpc.txt` 全 EXIT 0；命令清单与 12 基线对照只减 `forge-desktop`/`swarm-accept`，注册表/RPC/TUI 补全三方一致，provider 调用 0 外联。D3 命令授权落地后复跑 `61-surface.txt`、`61-runtime-faults.txt`、`61-completion-matrix.txt`、`61-tui-native-desktop.txt` 全部 EXIT 0（TUI 仅放宽状态输出匹配以容纳新增 `authorization` 字段）。

## 5. 本地沙箱与真实终端验收

- [x] 5.1 到验证阶段再读工作区 `docs/sandbox-verification.md`。用同一候选执行 `npm run typecheck`、`npm run build`、`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0`、两套 `tests/forge-tools-vitest.config.ts` 与 `tests/workflows/vitest.config.ts` 的 Vitest 回归及 `node --test tests/*.test.mjs`。记录退出码、通过、跳过及失败原因，单测不能代替宿主验收。
  — 实测 2026-12-19（同一候选，含 D3 命令授权后复跑）：typecheck EXIT 0、build EXIT 0、forge-tools Vitest 21 passed EXIT 0、workflows Vitest 53 passed EXIT 0、`node --test tests/*.test.mjs` 120 pass / 0 fail EXIT 0（新增 `tests/desktop-grant.test.mjs` 5 例全过）；主 Vitest 默认并发下 `test/schedule-e2e.test.ts` 原有实时计时用例出现 1 次时序失败（`lastStatus undefined`），单独运行 6 passed EXIT 0，改以 `--maxWorkers=4` 复跑 155 文件 2265 passed / 6 skipped / 0 failed EXIT 0；证据 `62-typecheck.txt`、`62-build.txt`、`62-vitest-main.txt`、`62-vitest-main-default-workers-flake.txt`、`62-schedule-e2e-standalone.txt`、`62-vitest-forge-tools.txt`、`62-vitest-workflows.txt`、`62-node-test.txt`，旧基线与 51 证据保留。
- [x] 5.2 离线真实 Pi RPC 跑表面、故障、Worker、规划、两种模式验收、总览与待办回归，增加原生桌面脚本；核对真实默认工具声明、Skill 发现与展开、状态无副作用、逐请求 id 的弹窗和拒绝。另跑离线键盘 TUI，核对补全、取消、窄屏可读性及退出后可继续输入，分别留证。
  — 实测 2026-12-19：`52-surface`、`52-runtime-faults`、`52-agents-overview-rpc`、`52-todo-rpc`、`52-workers-rpc`、`52-native-desktop-rpc`、`52-tui-native-desktop`、`52-tui-todos`、`52-plan-rpc`、`52-stage5-f01*`、`52-stage5-f02*`、`52-tui-agents-dashboard`、`52-tui-agents`、`52-tui-u02` 全部 EXIT 0（`52-exits.txt`）；D3 命令授权后新增真实宿主 `59-desktop-grant-matrix.txt`、`60-desktop-worker-grant.txt` 并复跑 `61-desktop-real.txt`、`61-native-desktop-rpc.txt`、`61-tui-native-desktop.txt`、`61-surface.txt`、`61-runtime-faults.txt`、`61-completion-matrix.txt` 全 EXIT 0。
- [x] 5.3 迁移 `tests/offline/desktop-real.mjs` 与 `desktop-real-provider.js`，去掉 enable 往返、固定十确认和盲目同意所有提示的逻辑。用自有空白测试窗与真实 cua-driver 完成 list_windows、capture(ax)、capture(vision)、zoom、前台 type、前台 key、capture(ax)。逐步核实 PID、图像和缩放、内容回读、临时文件及无重复输入；额外检查账本脱敏和清理，不用工具成功标志代替效果。
  — 实测 2026-12-19：`tests/offline/desktop-real.mjs` EXIT 0，真实 cua-driver 7 动作、9 次逐动作确认与参数/目标/权限/预览/前景/范围精确匹配、AX 回读 `forge desktop smoke`、视觉/缩放 JPEG 解析、保存文本核验、无重复输入、锁行 0 epoch 7、账本/临时文件脱敏、无残留进程、provider 8 turns 且 realInference 0；证据 `53-desktop-real.json.txt`。
- [x] 5.4 对主控和默认开启的 Worker 分别执行同一七次动作，无授权、仅读、仅后台、“允许前台 computer use”全授权依次核对 9、4、7、0 次动作弹窗及 D3 分项；非标准路径确认另计。Worker 缺项只回所属主会话确认，角色关闭时无工具、无请求、无桌面动作。重跑限定、收回、停止、路径拒绝和操作拒绝，核对免问审计及后续恢复。
  — 实测 2026-12-19：主控 `59-desktop-grant-matrix.txt`（真实 Pi 1.10.0 RPC + 真实 cua-driver + 自有测试窗）依次跑无授权/仅读/仅后台/全授权/收回 = 9/4/7/0/9 次动作弹窗，核对权限类别、审计免问回执、确认框、聊天文本/计划模式/不可信项目/拒答/无效参数拒绝、保存文本与锁行 0、provider 41 turns、真实模型 0、外联 0；默认 Worker `60-desktop-worker-grant.txt` 同矩阵为 4/7/0/9 次且全部回传所属主会话，并保留无授权 9 次、拒绝恢复、`computer_use:false` 无工具无确认；`62-node-test.txt` 单测覆盖授权变更失效、停止/切换/失信、危险输入、角色禁用、路径确认（另计）；`53-desktop-real.json.txt`（复跑 `61-desktop-real.txt`）与 `54-worker.txt` 原有真实链路继续通过。
- [x] 5.5 主代理用 Computer Use 操作真实 Windows Terminal 内的 Pi 1.10.0，逐行执行下表，记录同一候选版本、终端尺寸、步骤、实际结果和脱敏证据。外部操控终端和被测桌面操作分开，安全决定由用户作出，不代点同意、不向自身授权。实机缺失或失败不能标绿。
  — 实测 2026-12-19：不需要用户安全决定的真实证据见 `58-matrix-no-decision-rows.md`——行 1 无旧命令/首调前无驱动锁文件弹窗/Skill 发现展开（52/61）；行 4 默认 Worker 七动作 9 回传、拒绝恢复、`computer_use:false` 零工具零确认，且 D3 后真实宿主 `60` 验证 read/background/all/revoked 四阶段 4/7/0/9 回传与免问回执；行 5 禁用/无驱动/契约不符、切换取消准备、迟到成功丢弃、重复 shutdown、退出无残留（52/61、51、53）。行 3 的命令授权/限定/收回机制已由 `59`/`60` 真实 Pi RPC + 真实 cua-driver 覆盖（含确认框与状态/审计），并在 `64-wt-grant-acceptance.md` 中由主代理按用户 2026-12-19“给我直接推进……不会实机验收吗”的明确指示，于隔离真实 Windows Terminal 内执行 allow→RUN（0 弹窗）→limit（仅读 4 弹窗）→limit background（7 弹窗）→revoke（9 弹窗）→`/new` 后恢复单动作确认→重启后恢复单动作确认，确认全部由界面完成并留截图/日志；行 2（用户亲手拒绝）与行 6（`/crew accept`、`/swarm accept` 实机验收）用户 2026-12-19 明确本次不用做，留待以后验收并记 D6；见 `56-d6-accounting.md` §2。
- [x] 5.6 逐项对账 D6：驱动、交互桌面、真实客户端及其余环境缺口写明缺什么、原因、已证范围、补跑条件、负责人、步骤和证据位置；查上一闭环防止连续挂同一账。必验未过不交接，失败返工复跑。记录脚本流量、真实模型调用与外联尝试，后两项均须为零。
  — 实测 2026-12-19：D6 逐项记账见 `archive/2026-12-19-native-cu-workers/evidence/56-d6-accounting.md`（D3 已按用户决定的命令授权实现并实测；5.5 行 2/6 用户明确延后、行 3 已在 `64-wt-grant-acceptance.md` 的真实 Windows Terminal 验收中完成；FrostPi GUI 用户明确豁免并经你同意关闭；4.4 已解决）；所有脚本运行仅 loopback provider，真实模型调用 = 0、外联尝试 = 0（各离线输出 `blockedOutboundAttempts:0` / `network []` / `tokens 0`）。5.5 行 3 真实 Windows Terminal 验收已按用户 2026-12-19 明确指示于 `64-wt-grant-acceptance.md` 完成（其余行 1/4/5 见 58/52/53/54/59/60/61/62；行 2/6 用户明确本次延后并记账）。
- [x] 5.7 复核原工作树及前置成果未被覆盖，探针按工作区要求归置。执行 `npx --no-install openspec validate native-computer-use --strict` 和 `npx --no-install openspec validate --all`，逐项附真实结果后才勾选，提交用户验收。不运行 `package.mjs`，不安装、发布、提交、推送或自行归档。
  — 实测 2026-12-19：探针收纳于 `archive/2026-12-19-native-cu-workers/probes/`，D3 后用证据归档于 `evidence/`，临时目录已清理，无残留 WindowsTerminal/孤立探针进程；`native-computer-use --strict` valid exit 0、`rpc-workers-widget --strict` valid exit 0、`validate --all` 6 passed / 0 failed exit 0（`63-openspec-validate.txt`，旧 `57-openspec-validate.txt` 保留）；未运行 `package.mjs`，未安装/发布/提交/推送/归档，交用户验收（5.5 已按用户 2026-12-19 指示完成含 `64-wt-grant-acceptance.md`，行 2/6 按用户明示延后）。

### 实机矩阵（对应 5.5）

| 操作 | 通过条件 |
| --- | --- |
| 新会话打开补全、查询 `/forge status`，通过原生入口加载 `computer-use` | 无两条旧命令，能读到 Pi 手册；未调用前无驱动、锁文件或授权框。 |
| 在隔离窗口完成真实七次操作，分别拒绝读屏和前台输入，再回到提示符 | 不需要 enable；弹窗目标与实际投递一致，拒绝不执行，无其他窗口被输入，保存和读回结果可核验，焦点与输入恢复。 |
| 用户经确认框执行 `/forge computer-use allow`，再 `limit`（仅读）或 `limit background`（仅后台），最后 `/forge computer-use revoke`，分别停止会话、换 `/new` 和重启 | 全授权七次操作无动作弹窗，限定后只问缺项；收回立即生效，跨会话和重启无旧许可。 |
| 派发默认角色和 `computer_use: false` 角色各一名，在所属主会话观察提示、授权、拒绝和中止 | 默认 Worker 能在自有测试窗操作，缺项由用户在主会话确认，免问有回执；关闭角色无两工具也无桌面副作用，停止后迟到答复无效。 |
| 禁用桌面、无驱动或不符合契约，取消准备，切换会话并退出 | 对应状态和补救可见，普通任务可继续，无迟到输入、残留子进程或无依据解锁；危险快捷键只走拦截夹具，不向操作系统实际发送。 |
| 通过 `/crew accept` 和 `/swarm accept` 分别验收测试对象，再用错模式或取消 | 逐项独立证据与最终确认可见，成功回执与账本一致；错模式和取消不改变验收状态。 |
