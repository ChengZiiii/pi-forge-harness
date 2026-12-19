## 1. 用户批准后先探针，固定基线

- [x] 1.1 确认收到本 change 的明确开工指令，再核对工作树、Pi/SDK 1.10.0、分支和构建标识，记录当前 main spec 的 Worker Pool 八个场景、`/agent` 与消息要求；保存 `add-todo-list` 文件清单和内容指纹供结束复核。未获准只停在提案。同批先共同冻结未提交及未跟踪文件、原命令/工具清单和探针结果；待办负责人正常勾选留证单列差异，不要求回滚。独立模块可并行，指定一人串行合并 `extension-main.ts`、README、`test/index.test.ts`、`surface.mjs`，先迁移菜单和去旧注册，再接待办，最终以同一构建复测两项。
- [x] 1.2 在隔离临时 HOME、USERPROFILE、Pi agent/session、Forge 数据目录和项目，用脚本 provider、`tests/offline/hardened-env.mjs` 与 `network-guard.cjs` 核对本机 `--help`、现有 TUI 与真实 Pi RPC。留存 `get_commands` 的来源和 12 个名称、原 `/agents` 的 select 与取消、原 Role Pool、仪表盘返回和 RPC custom 空返回证据；不加载真实配置、模型或凭据。
- [x] 1.3 对照 design D1–D3 在隔离夹具核实 `ctx.mode/hasUI`、FrostPi 固定提交、可用标准原语和各 custom 调用点；用当前会话与错会话、损坏定时缓存、只批准、运行与排队共存、超大工作流样本记录可读性及查询量，定下限行/字节预算和证据位置。若与设计相悖，先回报并修订约定，不猜测实现。

## 2. 状态来源与纯文本选择契约

- [x] 2.1 先补 `test/agents-overview.test.ts` 等失败用例：同一快照两端参数逐字相同、一次两参数 select、标题含四类且最多三行、六个非空单行唯一选项，60 列长中文名、控制符、空会话、超大计数仍可辨。用 spy 证明总览不调用 custom、widget、角色重载、完整健康/Forge 诊断、派发、外联或持久化；保留红→绿记录。
- [x] 2.2 给 `extension-main.ts` → `commands/agents.ts` → `AgentsMenuDeps` 接入窄只读接口，按 D2 核对当前会话、ready、epoch、run/代次，隔离各项异常。测试切会话、重载、读失败、缺依赖和返回重读，断言旧数据不泄露、只影响相关项、其他入口可用。
- [x] 2.3 一次读取 manager 记录，分开 running/queued，按 D2 的代理错误、调度异常、熔断器三类计健康注意项；对照 `test/health-report.test.ts` 和新增用例验多条同类错误不重复、共享信号标明作用域、缺失不报健康，打开详情前无完整诊断。
- [x] 2.4 沿现有 `ScheduleStore` 加载结果和 scheduler 绑定只读暴露可读性，不改文件格式、作业或生命周期；扩展 `test/schedule-store.test.ts`、`test/schedule.test.ts`，区分关闭、未就绪、来源缺失、损坏、非法值、真实空集、启用与停用混合。断言展示不读盘补查、不启动或取消作业、不把吞错的空缓存当 0。
- [x] 2.5 沿现有 workflowSnapshot 的控制权检查与 run/session 范围实现有界读取，验证上限内、临界、超限、锁忙、损坏、过时代次、错会话；断言不先全量加载、不写库、不重试、不触发调度。按 D2 对照当前任务与最新 attempt 的 callId 和 manager 状态，覆盖同对象多任务、仅排队、待审 draft、仅批准、暂停仍在途、独立 Goal、终态及无法核实停工；不能把多个席位报成多个工作流或部分结果报成精确值。
- [x] 2.6 完成共享标题与选项投影，移除 `showAgentsMenu` 首屏重载、空态前置弹窗和旧扁平标签依赖。用 2.1 夹具复验真实零、未知、关闭和可选项目名，检查无 ANSI/OSC、控制符或路径泄漏；非交互 print/json、无 UI 或无 select 不等待、不派发。

## 3. 分类导航与降级

- [x] 3.1 按 D3 建立六个稳定 action id 和当次唯一标签到回调的精确映射；`test/commands-agents.test.ts` 与菜单测试逐项选择、返回、顶层取消、伪造值、标签碰撞、重复/迟到响应、切会话，确认无误选、无重复执行、最多一个待答请求，返回只刷新一次。
- [x] 3.2 接回运行列表、进度/对话、树的三种格式、仪表盘、权限、蜂群、干预和停止；保留 dashboard 接管重开与原 `legacySteer` 资格及回执。以 `test/agent-list-views.test.ts`、`test/agent-viewer.test.ts` 和菜单夹具核对空态、同描述不同 id、目标失效、RPC 列表与树、仅 TUI 操作有提示且可返回，不出现无提示重开或双菜单。
- [x] 3.3 角色与模板接回 `showAllAgentsList` → `runRolePool`、手动新建、显式生成和 `showTemplatesMenu`；角色刷新仅在需要时沿原可信环境运行。以 `test/role-pool.test.ts`、`test/agent-wizards.test.ts` 验空池、刷新失败、同名副本、手动取消零模型零写入、生成入口可见且未自动运行。
- [x] 3.4 在展示边界按宿主模式直达角色池标准选择，保留普通 input/editor/select；对自定义多选、完整预览、差异与提交按 D3 提示并返回，禁用不完整确认。用 `test/role-config-ui.test.ts`、`test/role-config-flows.test.ts`、`test/role-multiselect.test.ts`、`test/role-preview.test.ts` 覆盖 RPC custom 缺失/空返回/抛错/悬挂哨兵，验证 RPC 不调用、草稿不丢、无写入；原生 TUI 仍能预览、确认、恢复冲突和查看回执。
- [x] 3.5 接入 Plan、Crew、Goal、Swarm 的对象选择、空态、已有状态渲染和原命令指引；逐项对照 `/plan show`、`/crew show`、`/goal dashboard`、`/swarm show` 与账本。断言浏览不生成聊天、不调用审批、切模式、派发、tick、续跑或改预算；逐项保留四个完整命令、参数、工具与控制行为。
- [x] 3.6 接回原协作、并发、轮次、界面等设置及定时管理，接入 `showHealth` 与只读 `/forge status`，提供轻量健康口径说明。菜单测试覆盖可用、关闭、未激活、报错和取消，断言不自动启用调度、不调用恢复或修改配置。
- [x] 3.7 顶部统计栏明确展示原开关及 RPC 限制，显式切换一次才走原保存、刷新和反馈；以 `test/agent-top-widget.test.ts` 及菜单夹具验取消无写入、保存失败不伪报、TUI 显示条件不变、RPC 不宣称工厂已渲染、不干扰其他 widget。

## 4. 唯一角色池入口与文档

- [x] 4.1 移除 `src/forge/pool/index.ts` 的注册包装、`src/extension-main.ts` 的 import 和调用，无别名。将 `test/forge-pool.test.ts` 的正向注册断言改为真实扩展入口负断言，保留文件校验与并发保护用例；结合 `test/index.test.ts`、`test/slash-agent.test.ts` 验注册表不含旧 handler、只有 `/agents` 管理 Role Pool，`/agent`、原点名和消息通道不变，不用 mock 掩盖遗漏。
- [x] 4.2 迁移并运行 `node tests/offline/surface.mjs`：按实际 select 阶段及 id 回值或 `cancelled: true`，不再固定回 `Back` 或默认首项。核实 `/agents` → 角色与模板 → Role Pool 仍可见内置角色；逐层取消，等该 prompt `disposition=handled`、无挂起选择及 `extension_error` 后再发业务 prompt，保留桌面禁用、grep/find、非法正则与脚本流量断言（菜单 0、业务 5）。与 5.2 分别按 `source=extension` 和规范化 `sourceInfo.path` 比较完整名称及次数：原 12 去 `forge-pool` 为 D4 的 11；同批正常无冲突终态恰为 D4 加 `todos` 共 12，各一次，含 `agents templates`，无旧名或别名，不能只比总数。
- [x] 4.3 更新 README 的首屏、单数命令段与迁移路径，以及 `docs/forge-integration-design.md`、`docs/legacy-entry-mapping.md`、`docs/migration-audit.md` 的现行入口/实现指向，保留历史版本数字、文件哈希与归档事实。说明两端操作、三行口径、RPC 限制和未验 GUI；检索 `forge-pool`、`registerPool`、`forge/pool/index`、旧菜单锚点和计数，逐条解释仅剩负例、迁移说明、测试文件名或历史记录，不改既有 archive 和 main specs。

## 5. 沙箱 GATE 与证据交接

- [x] 5.1 到验证阶段再读工作区 `docs/sandbox-verification.md`。运行 `npm run typecheck`、`npm run build`、`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0`、`node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0`、`node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0`、`node --test tests/*.test.mjs`，记录各自退出码、通过/跳过数和重跑原因。单测全绿不能代替下列宿主验证。
- [x] 5.2 新增并运行 `node tests/offline/agents-overview-rpc.mjs`，以隔离真实 Pi 1.10.0 `--mode rpc` 显式加载本次 `dist/index.js`，对照 `node tests/offline/surface.mjs` 的源码入口。按 id 录制并断言首个及每次返回总览的 `extension_ui_request` 只有标准信封和 `title/options`，≤3 行、四类、六个唯一纯文本标签、无颜色码或自定义载荷；模拟按钮原值、关闭、未知值、重复回复，核对下一页、命令结束与超时，非仅检查 prompt 成功。核对菜单阶段 provider 请求、usage tokens、外联尝试、意外状态写入均为 0。
- [x] 5.3 在 5.2 驱动覆盖六入口、角色池标准列表、运行列表/树、工作流实际状态、设置、健康、统计栏提示和 custom 降级后的返回重开。用脚本夹具预置有数据状态，单列准备阶段流量；保留脱敏请求/响应、命令来源、前后状态和假 UI 的 custom 零调用证据。旧命令用注册表和原生命令补全缺席核实，不把未知斜杠文本发给模型。
- [x] 5.4 更新并逐一运行 `node tests/offline/tui-agents.mjs`、`node tests/offline/tui-u02.mjs`、`node tests/offline/tui-u-edge.mjs`、`node tests/offline/tui-agents-dashboard.mjs`。替换旧直达、首项下标和 `Create new agent` 等锚点；在常规和 60×24 窄屏核对四类摘要、六项键盘导航、Esc/返回、空态、角色搜索/新建/编辑/预览/冲突/回执、运行与排队、蜂群、对话、干预、停止、重载清理与无菜单争抢，保留屏幕和按键序列。
- [x] 5.5 逐一运行 `node tests/offline/u03-panel-consistency.mjs`、`node tests/offline/plan-rpc.mjs`、`node tests/offline/goal-rpc.mjs`、`node tests/offline/swarm-rpc.mjs --crew`、`node tests/offline/swarm-rpc.mjs`、`node tests/offline/messaging-e2e.mjs`、`node tests/offline/messaging-lifecycle-e2e.mjs`。核对面板与执行一致、仅批准不启动、原四命令完整控制、消息投递与回执未回归；失败先修复再从受影响关口补跑。
- [x] 5.6 依 `docs/forge-integration-design.md` §20 补跑 `node tests/offline/<名称>.mjs`：`stage3-integration`、`stage4-p02`、`stage4-p03`、`stage5-controls`，核 A06、受限 Worker、P03、F04；补齐 Crew 自有对象 pause/resume/stop 正例（拒操作 Swarm 不算），U01–U03 见 5.2–5.5、5.8。若动账本/恢复/身份，加 `stage2-recovery`、`restart`、`stage5-f02`、`stage5-f02-budget`、`stage6-g03-zero` 和 R04 库测试，按 §20 取并集。对照 `stage3-queue-role`、`role-target`、`role-store`、`role-operations`、`role-receipt` 单测留无匹配、排队漂移、信任变化、冲突与重载失败证据；核上轮 T03/T13 注入缺口，不拿单测冒充实机回补。
- [x] 5.7 用 5.2 同一 Pi 和候选另跑 print、json 下 `/agents`，限时正常退出，无交互、协议污染或推理；与待办同批时在有未完成项的 RPC 会话开关总览及 `/todos`，分离既有 widget 流与 select，应答不串 id、不误清键、不新增任务。重跑 4.2；记录源码与 dist 的真实加载路径及完整命令差集。
- [x] 5.8 **必过：主代理用 Computer Use 实操真实 Windows Terminal + Pi 1.10.0 全屏 TUI**，逐行完成下表 A1–A5。脚本只做隔离启动、供数和旁证，不能用 `@xterm/headless`、`tui-pipe`、RPC、旧图或桌面 smoke 顶替操作和截图。不可用即阻塞，失败返工重验，不转 D6 放行。
  实测 2026-12-19（Windows Terminal pid 22916 / window 3020998 / CUFIX-A2，隔离 HOME 与会话，offline-script provider 供数，零真实请求；最终 dist SHA-256 f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d 全程同一构建）：A1 `agents/evidence/A1-{overview-empty,overview-cjk,narrow-60x24,navigation,agent-cancel,forge-p-completion}.json` PASS（含真 60×24 腿与长中文项目）；A2 `agents/evidence/A2-runs.json` PASS；A3 `agents/evidence/A3-roles.json` PASS；A4 `agents/evidence/A4-workflows-settings-diagnostics.json` PASS；A5 `agents/evidence/A5-topwidget-todos.json` PASS。截图 `agents/screenshots/A1-*/A2-*/A3-*/A4-*/A5-*.jpg|png`。
- [x] 5.9 **FrostPi 实显或 D6**：先核实有无获准的独立客户端/profile、隔离工作区、可指定 Pi 1.10.0、脚本 provider 和候选扩展的 RPC 启动环境。具备时主代理用 Computer Use 按 design D6 跑空/非空 × 宽/窄，展开折行标题、鼠标逐点六按钮、核对 A2–A4 对应标准子页；仪表盘、对话、多选、预览须有 TUI 指引，草稿可返回且不误写；统计栏不虚报渲染。逐层返回、关闭、重开验焦点和单卡，对照请求 id、原值/取消、版本与脱敏截图。未具备只记“GUI 未验”，不自行安装；源码和示意图不作实显。Paseo 的 Worker 卡、重连与审批由用户另验（Pi provider 对照运行/排队、回执和重连状态），不接生产 daemon。
  **D6（2026-12-19）**：本机未安装 FrostPi（已查 APPDATA/LOCALAPPDATA/Program Files 均无），design D6 早已认定本阶段不安装；Pi GUI/Paseo 由用户域另验。缺口=FrostPi 实显未测；已有覆盖=RPC 协议录制（agents-overview-rpc.mjs 5.2/5.3：标准信封、≤3 行、六唯一标签、custom 零调用）+ 原生 TUI A1–A5 全 PASS + GUI 策略降级路径单测。责任人=用户；补跑条件=用户授权提供 FrostPi 隔离 profile 后按 D6 清单逐点跑；时点=客户端环境就绪时。上一闭环核查：0.1.1 闭环无 FrostPi GUI 实显挂账（首次），不连续挂同账。
- [x] 5.10 运行 `npx --no-install openspec validate add-agents-overview-frostpi --strict` 与 `npx --no-install openspec validate --all`，复核工作树和待办文件差异。21 个 delta 场景逐项关联测试、动作、预期/实测、退出码、证据和复验；D6 逐项写缺口、原因、影响、已有覆盖、负责人、补跑条件/步骤/时点和上轮核对，重复欠账停下协调。未过 GATE 不前进，分列已验、D6 和未授权项；不安装、不发布、不 commit/push、不归档 OpenSpec change。
  实测 2026-12-19（GATE 终验，全绿后才勾选）：`npm run typecheck` EXIT 0；`npm test`（vitest 150 文件）2222 passed / 6 skipped / 0 failed；`node --test tests/*.test.mjs` 106 passed / 0 failed；`node tests/offline/todo-rpc.mjs` EXIT 0；`node tests/offline/tui-todos.mjs` EXIT 0（readOnlyChecks 全 true）；`node tests/offline/surface.mjs` EXIT 0（commands=12 含 todos 去 forge-pool，菜单 0 业务 5 流量，blockedOutbound 0，tokens 0）；`openspec validate add-agents-overview-frostpi --strict` valid；`openspec validate add-todo-list --strict` valid；`openspec validate --all` 7 passed / 0 failed。备注：裸 `--retry=0` 复跑时 `test/spawn-latency-bench.test.ts` 一项磁盘延迟基准瞬时超阈（11.04ms vs 10ms，负载敏感），单独复跑 25/25 通过，判基准抖动非回归；`npm test` 默认重试全绿。未安装、未发布、未 commit/push、未归档。

## 6. 第 5 节执行矩阵与同批留证

先按 1.2 及 `hardened-env.mjs` 白名单隔离每个进程的 HOME/USERPROFILE、APPDATA/LOCALAPPDATA、TEMP/TMP、四个 XDG、Pi agent/session、Forge 数据和测试项目；仅加载候选 `dist/index.js` 与必要测试扩展，核实窗口、CLI、加载来源及实际行列。仅放行夹具指定 loopback；不读写真实配置、不带凭据、不接真实模型。分记供数、后台活动和操作增量，先用脚本正例证明计数有效；真实请求、usage tokens、外联尝试为 0。`tui-u-edge.mjs` 写共享窄屏 shim，串跑或改用独立临时路径。

| 编号 | Computer Use 操作 | 必须观测 |
|---|---|---|
| A1 | 空会话、长中文项目和有数据会话分别在常规与 60×24 打开 `/agents`，上下、Enter、Esc、resize、重开；查看 `/forge-p` 补全但不提交 | 四类可辨、六项顺序唯一且窄屏逐项可选；普通叶子回分类，分类回单个刷新总览，顶层退出恢复输入；无旧命令，`/agent` 发现后取消不派发 |
| A2 | 运行管理：脚本挂起运行与排队，查看列表、树、仪表盘、蜂群、对话及权限，选测试目标干预、停止，退出再开 | 与任务/席位、消息回执、变化后计数一致；只作用目标，接管退出不叠菜单 |
| A3 | 角色与模板：搜索 Role Pool、手动新建取消再建、编辑预览确认、查回执和模板，生成仅查看入口；同一夹具交 5.2 复查 | 两端目标副本/生效来源一致；取消摘要不变，确认仅预期文件变化，手动零请求，无自动生成 |
| A4 | 工作流逐看 Plan/Crew/Goal/Swarm 空态和实例；设置与定时任务看关闭与启用；健康检查与诊断看报告及 Forge 状态 | 同原命令、作业和账本；仅批准不算执行，查看不改审批、模式、预算、配置或触发恢复 |
| A5 | 有活动代理时进顶部统计栏，取消再明确切换；同批保留未完成待办并打开 `/todos`，退出再回 `/agents` | 取消零写、确认只切换一次并反馈，`agents`、`agent-top`、`pi-forge-todos` 按各自条件更新，未误清、输入仍可用 |

同批使用 `archive/<日期>-agents-todo-<批次>/`，按 `agents/`、`todo/`、`shared/` 分存 `screenshots/`、`evidence/` 与一次性探针。逐行留前后截图、按键、配置 SHA-256/账本差值和请求计数；共享记录 HEAD、工作树、Pi/SDK、最终 dist 文件哈希清单（不能只验入口）、命令与失败复验。最后源码变更后统一重建、核包入口和陈旧产物、重跑受影响关口；`package.mjs` 会安装/移除，不在本次运行。截图、日志和事件片段先脱敏，不收原始会话、私有路径或密钥；核验本批进程/端口、临时目录和凭据残留为零。
