## 1. 固定来源与宿主

- [x] 1.1 记录实际 Windows 启动路径、Pi、Paseo、Node 版本与 SQLite 并发探针结果；核对 CLI 帮助和隔离目录。
  - 2026-12-16 实测：`C:\Users\Soren\.pi\agent\bin\pi.cmd` 1.10.0；`C:\Users\Soren\AppData\Local\Programs\Paseo\resources\bin\paseo.cmd` 0.21.3（非设计预期 0.21.5）；`C:\Program Files\nodejs\node.exe` 24.14.0。Pi `--agent-dir .../pi --offline --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --help` 与 Paseo `--home .../paseo --help` 均退出 0；隔离根 `C:\Users\Soren\AppData\Local\Temp\pi-forge-host-isolated-20261216`，未连接 daemon。Node `node:sqlite` WAL、4 个独立进程各 100 次 `BEGIN IMMEDIATE` 事务，最终计数 400/400；实验性 API 警告。
- [x] 1.2 移植前记录源文件 SHA-256、版本、上游测试、许可及转依赖；列出各插件源码、测试、许可、复用方式及不得不新写的具体证据。
  - 进度：六个固定包 SHA-512 与 npm `dist.integrity` 一致；包内文件及旧项目源码、测试 SHA-256、依赖和候选复用见 `source-inventory.json`。GitHub API 固定标签完整文件树已补 Pi、messenger、subagents 测试路径及 Git blob SHA-1（分别 3382、48、633 条，含 fixtures/specs）；Pi 和 subagents 已获取标签 MIT LICENSE 并记 SHA-256。messenger 标签树及 npm 包均无 LICENSE 文件，虽元数据为 MIT，完整版权声明仍未核实，不得复制。逐模块迁移和新写必要性尚未充分核实，故未勾选。
  - 2026-12-17 收尾：`docs/migration-audit.md` 逐模块列出旧 Forge/Computer Use 文件及原始 SHA-256、保留/适配/未复制处置；`source-inventory.json` 记录六包 integrity/版本/许可、基座 88 文件未改/15 文件修改、四包未复制代码（pi-goal-x 仅部分适配并保留声明），以及 ledgers/reconcile/scoped-files/Pi 接线等新写理由。旧代码导入与保留文件核对一致。
- [x] 1.3 以 Orchestrator 0.19.1 源码及配套上游测试建立基线，保留声明并记录补丁差异；离线检查 runner、manager、dispatch 和 TUI 入口均来自基座。
  - 进度：npm 原版 103 个 src 文件和 LICENSE 与固定标签 `v0.19.1` commit `22f2990a567b83b219904edaf2c6ea1deaa16644` 的 128 个 test 文件已落地；移植时源文件与标签忽略 CRLF 后一致。离线核对 index、runner、manager、dispatch 及 dashboard、列表、swarm、向导来自基座；现在 runner 和 manager 已被其他工人改动，当前哈希与补丁概述见 `source-inventory.json`，不能再称当前源码零补丁。上游锁文件 `npm ci --ignore-scripts` 成功。六个核心测试文件在隔离凭据、Node 网络守卫下不筛选完整重跑 156 项通过，未记录被阻断的 Node 外发；守卫非操作系统级。先前排除回退测试所得失败发生时 runner 已由其他工人修改，不是原版测试顺序问题；原版 mock 回退不是真实回退，不应过滤。此项只确认原版来源与入口基线；全套测试和最终补丁核对留在交付验证，不据此宣称宿主验收。
- [x] 1.4 改造基座扩展入口与本地脚本 Provider，实测 Pi RPC 加载、预定工具调用、断流和延迟，全套测试禁用真实推理和回退，断言上游请求及真实模型 token 均为零。
  - 进度：2026-12-16 真 Pi 执行 `node tests/offline/run.mjs`，tool/disconnect/delay 三场景通过；`get_commands` 精确核对三个扩展命令及来源，自动化夹具核对入口；不加载基座和指定不存在入口均按预期失败，未进行用户验收。各场景报告 Node 守卫拦截外发尝试 0、脚本 assistant 报告 token 0；分别耗时 5659/5746/6609ms。六套 mock 测试保留回退模拟并在 Node 守卫下通过，不等于真实回退或真实推理。守卫非 OS 级且尚未对全套测试证明零真实上游请求与真实 token，故未勾选。

  - 2026-12-17 收尾：扩展 network-guard 支持显式 `OFFLINE_ALLOW_ANY_LOOPBACK=1`（仅放行并记录 loopback，外网 socket/DNS 仍拒绝并记录）。在该守卫下 `npm test` 118 文件 1932 通过/6 跳过、独立 `node --test tests/*.test.mjs tests/workflows/*.test.mjs` 159 通过，守卫日志均 0 字节；无真实模型 token/无上游请求。守卫仅覆盖 Node socket/DNS，不是 OS 级防火墙；日志存档 `archive/2026-12-17-pi-forge-final/vitest-guarded.log`、`standalone-guarded.log`。
## 2. 执行连续性

2026-12-17：`src/forge/ledger.ts` 已接入原 manager / runner。`tests/offline/dispatch.mjs` 先发现 Explore 暴露 bash，移除后仅 read、grep。增加 SQLite 断言后四组均暴露 consumed=0；改用父端 message_end / turn_end 匹配结构化工具结果后，自定义 reader 与 Explore × 前台与后台复跑均通过，每组两条回执 consumed=1，accepted 仍独立。相关 41 项单测及 tsc 通过。尚未证明进程崩溃恢复、写入终止、唯一续跑和独立任务验收。

- [x] 2.1 在原 runner、manager、dispatch 上补事务预留、控制代次、子会话绑定与受限 SDK 执行；测试创建期间取消、监听先于派发及无递归加载。
  - Pi 宿主、开发依赖和 V8 实际执行的 createAgentSession 均核对为 1.10.0。runner 测试覆盖创建中取消和订阅先于派发；ledger 6/6 含双进程竞争；dispatch.mjs 校验子会话工具及绑定。用户准许必要时仅用 group/flash 简短冒烟，自动化仍只用脚本响应。
  - 2.2–2.4 进度：restart.mjs 在真实持久 Session 强制中断后验证未知旧控制权阻塞、不重复派发、保留未消费结果，正常退出后重新进入成功。不是自动接管或验收通过证据。
- [x] 2.2 实现结果落盘、父端确认与验收；真 Pi 跑通主会话→Worker→结果→验收→下一项，断点重启不重放副作用。
  - 2026-12-17：真实 Pi `six-task-rpc.mjs` 两模式均完成主→Worker→回执父端确认→检查/验收→依赖解锁与下一项，显式失败确认停写后返工一次且旧失败证据留存；`dispatch.mjs` 四组验证 consumed=1/accepted 独立；`restart.mjs` 强制杀进程后重启阻断旧控制、不重复派发、保留未消费结果，正常重载后可继续且不重放副作用。
- [x] 2.3 实现结算唤醒和停止；注入两批各三名完成者、重复乱序旧报告、压缩、重试和排队，断言无假运行、无双续跑。
  - 2026-12-17 收尾：真实 Pi `compact-wake.mjs` 在手动 compaction 期间到达延迟 Worker 回执，发现 compaction 后不发 agent_settled 导致漏唤醒；在 `src/index.ts` 监听 `session_compact`/`session_compact_failed` 并于下一 tick reconcile/wake（重试/中止不抢先），修复后仅 1 次 forge-wake、receipt consumed=1、wake settled、0 真实推理。`retry-wake.mjs` 在真实 auto_retry 退避期间到达回执，重试结束后恰好一次唤醒；`wake-batches.mjs` 两批各 3 乱序 6 条 consumed=1/6 wake settled/2 次唤醒；`wake-race.mjs` 排队与 abort 迟到结果暂停/显式输入恢复；`wake-ledger.mjs`/单测覆盖重复旧回执与单 claim。
- [x] 2.4 实现跨进程路径协调；验证 Windows 别名、父子路径、独立 worktree、迟到写入、60 秒观察失败及重载隔离。

2.3 补测：真实 Pi 的 wake.mjs 在父会话结算后接收延迟完成并实际进入下一轮；wake-batches.mjs 两批各三名逆序完成，修复 ack 后四条残留后，6 份结果 consumed=1，6 条 wake 均 settled，恰好两次唤醒。测试主动按已知 ID 读取，不能证明父模型自行发现全部迟到结果。压缩、重试与用户排队竞争仍待覆盖。

2026-12-17 恢复复测：restart.mjs 真 Pi 取消切换后仍可派发；合法恢复枚举本 Run 的历史未决（夹具），保留原期限与资源；一次 Windows libuv 崩溃，串行复测通过。换代不重发未知 claimed，已消费结清。wake-race.mjs 曾复现 abort 后迟到结果重启父回合，修复后排队与中止场景通过，用户新输入后继续；wake-batches、goal-rpc 通过。scoped-rpc.mjs 真 Pi 双席同时写不同现存文件，越界写拒绝、无 Shell、每项一条写声明、停写后均验收。junction 已测，文件 symlink 权限不足显式跳过。独立 worktree、压缩/重试和未知投递跨代解除仍待验。

  - 2026-12-17 收尾：`tests/ledger.test.mjs` 11 项覆盖 Windows 大小写/尾分隔符/`.`/`..` 别名、父子冲突、兄弟并行、真实 `git worktree` 独立路径、迟到写入 60 秒后 blocked 仍持锁、确认停写后才释放；`restart.mjs`/TUI reload 与 scoped-rpc 覆盖重载隔离和双席并行写，越界/Shell/未观察工具拒绝或阻塞。
## 3. 用户工作流

真实 Pi 1.10.0：plan-rpc.mjs 验证 draft 下 Bash 写入被拒、一次 UI 批准、勾选和冻结检查；swarm-rpc.mjs 与 --crew 分别验证独立启动、一次批准、两个 Explore、首项停写并通过带文件哈希的 contains 检查后才派依赖项或下一波。未模拟真实推理；自动验收不等于父端消费。

- [x] 3.1 接入 Worker Pool 查看、编辑、校验与重载；从实际子会话验证角色、模型继承或固定、推理深度、派发深度和拒绝替代。
  - 2026-12-17 收尾：`test/forge-pool.test.ts` 验证角色校验/原子编辑/重载，`pool-worker.mjs` 真实 Pi 子会话验证继承、固定模型、替换拒绝零派发；新增 `--thinking` 场景确认 role `thinking: high` 映射为子请求 `reasoning_effort: "high"`，子工具仅 `read` 且无递归 Agent/结果工具；`tui-agents.mjs` 验证创建/编辑/重载落盘。
- [x] 3.2 接入可信交互、Plan 全生命周期和只读边界；A 草稿/B 批准/C 未绑定并行，实测 Shell 旁路、伪造批准、版本变更和显式移交。
  - 2026-12-17 收尾：真实 Pi `plan-rpc.mjs` draft 下 Bash 写入拒绝、一次可信批准、tick/冻结检查；`matrix-isolation.mjs` 三会话 A 草稿/B 不得改 A/A 伪造批准拒绝/C 独立写入，外部 Skill 共存、旧 `.opencode` 材料不变，并新增显式 `/plan handoff` 将对象原子移交目标 session：源 session 被 fence、目标 session 接管、0 外发 0 真实 token；`workflow-commands.test.mjs` 验证 trust confirm 与版本/摘要 CAS。
- [x] 3.3 接入有界检查和双引擎搜索；对照旧 search-* 夹具验证隐藏项、外链授权、去重、根目录、取消、失败和超时。
  - 2026-12-17 收尾：`tests/forge-tools-search.test.ts` 9 项通过（auto/内置双引擎、选中根、隐藏切换、去重、外链授权/拒绝、无 UI fail-closed、取消/超时，新增非法正则双引擎报错）；真实 Pi `search-matrix.mjs` 两引擎 × 外链批准/拒绝四组通过且 0 外发/0 真实推理，`surface.mjs` 验证 grep/find 同名覆盖与错误正则。旧 search-* 夹具逐项对照见 `docs/legacy-entry-mapping.md`。
- [x] 3.4 接入 Goal 队列、预算和监督；虚拟时钟验证 72/96 小时、旧预算、无进展、轮次、暂停和停止。
  - 工作流 25 项及统一 wake 2 项通过。goal-rpc.mjs：真实 Pi RPC 一次批准后触发脚本写入、完成信号、冻结检查、已完成状态；预算按队首计时。多目标与并行 Worker 混合唤醒和异常重启仍归 2.2–2.3 回归，不代表完整恢复已验证。
- [x] 3.5 接入 Crew、Swarm；六任务两席快慢对照，注入失败返工，断言补位、跨波、依赖解锁和资源释放时点。
  - 2026-12-17 收尾：真实 Pi `six-task-rpc.mjs` 两模式各 6 任务、只读尝试、显式失败检查确认停写后返工一次、旧证据留存、验收解锁下一项与资源释放时点；`swarm-rpc.mjs`（含 `--crew`）两模式验证席位、声明、波次/依赖解锁与检查后才进入下一波，0 真实推理。
- [x] 3.6 跑全 12 组合、外部 Skill 共存及无 CLI；核对 19 个旧入口映射、旧材料不接管、监督变更保留进度及完工零弹窗。

  - 2026-12-17 收尾：真实 Pi `completion-matrix.mjs` 12/12 组合终态、冻结检查与普通完工 0 次确认通过；`matrix-isolation.mjs` 验证外部 Skill 与 `/plan` 共存、无旧材料接管；`workflow-commands.test.mjs` 覆盖 supervision attach/detach 保留 accepted 证据/已消费回执；19 个旧入口逐项映射见 `docs/legacy-entry-mapping.md`。
- [x] 3.7 合并原 /agents 面板、列表、蜂群区与创建向导；真 Pi TUI 验证手动创建、排队、席位、干预、停止和重载一致性。
  - 2026-12-17 真 Pi 1.10.0 管道 TUI：`tests/offline/tui-agents.mjs` 验证 `/agents` 手动创建项目角色、落盘、重开列表、编辑器修改与 "Updated and reloaded"；`tests/offline/tui-agents-dashboard.mjs` 验证菜单 Running agents(3)/Interactive dashboard、1 running/2 queued 列表、多选 g/j/space、`w` 建蜂群及 SWARMS 分组/详情、Enter 查看对话、`s` steer 注入真实运行中子会话、`K` 取消排队与运行中任务并自动启动下一排队、`/reload` 停止 Gamma 且清除旧菜单项。脚本 loopback Provider 仅本地使用（5 次本地请求、0 外发、0 真实推理）、退出码 0。顺带修复 dashboard 建群记录未写 swarmId/joinMode，以及 showAgentsMenu 递归重开与 dashboard/编辑器重开抢焦点的竞态。
- [x] 3.8 对照其余四包逐项合并适用模块及测试，核验 Goal 面板、回执重放与单一执行者；未合并项列明原因。

  - 2026-12-17 收尾：`docs/migration-audit.md` 逐包记录 pi-dag-workflow/pi-messenger/pi-subagents 未复制原因（耦合/in-memory/许可不完整/避免第二执行器），pi-goal-x 仅部分适配 formatting/Box/两测试并保留通知；Goal 面板 4 项与 dashboard 测试通过，回执重放/单一执行者证据汇总为 ledger/reconcile-wake/wake-batches/restart/compact-wake/retry-wake。
3.x 进度：移植规则测试 97 项、含组合和持久绑定的 16 项测试已过；不等同于 12 组合宿主验收。搜索/检查 9 项定向测试含 rg、JS、外链授权、取消和超时。真实 Pi 1.10.0 的 tests/offline/surface.mjs 验证 /forge-pool 菜单及返回、grep/find 同名覆盖、隐藏项和错误正则。完整 TUI、工作流联动仍待验。

2026-12-17 补测：search-matrix.mjs 真 Pi 两引擎 × 外链批准/拒绝四组通过，检查 grep/find 结果、外部目标提示及拒绝无泄露，脚本零真实推理；定向 14 项含取消、解释器缺失和输出上限。tui-agents.mjs 通过管道驱动 Pi 手动创建项目角色、查落盘并重开列表，未调用 Provider。Goal X 格式化和 Box 布局适配至 /goal dashboard；面板及命令 11 项通过。matrix-rpc.mjs 首跑 12 组合建立阶段有 5 项暴露 goal_attach 未冻结授权，须复测，不计通过。

2026-12-17 后续：Goal 查询改为纯读；工作流集成 33 通过，goal-rpc 通过。修复挂载后 matrix-rpc 建立阶段 12/12，matrix-isolation 三会话外部 Skill 与 /plan 共存，A 伪造批准拦截、B 不得改 A、C 独立写入；补充临时项目预置旧 `.opencode/forge.json`、`state.json`，运行后内容与目录项不变（仍不覆盖 19 旧入口逐项映射）。supervision 测试补充带 accepted 任务、attempt 证据和已消费回执的进度在 attach/pause/detach 前后逐字段一致。TUI 已实测编辑落盘与重载提示；pool-worker 实测继承、固定模型和强行替换零派发。six-task-rpc 两模式各 6 项验收、7 次只读尝试，显式检查失败且确认停写后返工一次，旧失败证据留存。swarm-rpc 修正双路径声明断言后两模式均通过。

## 4. 桌面能力

24 项桌面测试含注入式假 MCP、目标切换、审批、取消、跨进程争用及图片；真实 Pi 无驱动场景已验。4.3 缺隔离交互桌面，不能在工作中桌面试验；需在独立 Windows 登录会话用无敏感测试窗和实际驱动补跑。

- [x] 4.1 同包注册 Skill 和工具；用旧 unit/wiring 夹具验证 17 动作、缺驱动、协议漂移、危险输入和前后台权限。
- [x] 4.2 实现桌面跨进程独占、目标复核和清理；验证等待不占锁、拒绝、过期、跨会话误投、取消、未知结果与崩溃。
  - 2026-12-17 重新构建后 `node --test tests/desktop.test.mjs tests/desktop-unit.test.mjs` 31 通过；移植 unit 与 Pi 适配后的假驱动接线测试（非全套旧宿主 wiring）。动作集合逐项相等；子进程在 INPUT_DISPATCHED 后退出 23，重启拒绝重放并保留未决锁。未证明人工对账解锁或真实桌面输入。
  - 2026-12-17 真驱动修正：真实 cua-driver 对 foreground SendInput 返回结构完整的 `effect:unverifiable`（`verify_fresh_state`），原先把所有非 done 回执都永久保留锁会阻止规范要求的重新捕获核验。现仅对可识别且 `ok:true` 的 done/verify_fresh_state 回执释放锁；空、畸形、未知 effect、失败/noop 与异常退出仍保留锁。定向假驱动 34 项通过。
- [x] 4.3 在隔离测试窗口走真实驱动捕获、授权输入、重新捕获，检查模型图像、缩放坐标、Paseo 审批往返及账本脱敏。
  - 2026-12-17 部分实测：`tests/offline/desktop-real.mjs` 在隔离 HOME + 真 Pi 1.10.0 RPC + 本机 cua-driver 0.28.2 下操作自己创建的 WinForms 测试窗（pid/窗口来自 list_windows），真实链路 list_windows → capture(ax) → type → key ctrl+s → 重新 capture 通过；cua-driver 汇报的 `verify_fresh_state` 后重新捕获可见 `forge desktop smoke`，测试窗 Ctrl+S 写出临时文件内容一致，4 次 Pi 可信确认（后台/前台与输入/前台审批）均经 RPC 往返，Node 网络守卫 0 事件，脚本 Provider 无真实推理。仅覆盖 ax 文本捕获（无模型图像、无缩放坐标）、Pi RPC confirm（非 Paseo 审批）、未专门核对账本脱敏，仍需真正隔离交互桌面补跑其余腿。

  - 2026-12-17 收尾补测：`desktop-real.mjs` 真 Pi+cua-driver 在自建临时测试窗完成 7 调用，含捕获(ax)/输入/热键/重新捕获、模型图像字节 9412、zoom 图像字节 3076、`ledgerRedacted:true`、8 次脚本 Provider 调用、网络守卫事件 0；Paseo 审批往返由用户自测，故本项保留未勾选。
  - 2026-12-17 发布前：用户明确“Paseo 验收由我自行承担”；本项真实驱动/图像/缩放/脱敏部分已实测通过，Paseo 审批往返由用户自行验收并承担。
## 5. 验证与交接

2026-12-17 中间基线：活动 Vitest 117 文件、1915 通过、5 项 Windows 文件 symlink 因权限跳过；上游专用测试另存，不计通过。write-dispatch.mjs 实测普通文件写完释放，Shell 留占用，超过 60 秒 blocked 仍不放锁。首次裸包缺 croner，修复后 tests/offline/package.mjs 直接解包安装、重启、卸载、再重启通过；Node 守卫未记录外发，脚本模型零真实推理。实物 SHA-256 d191dc8bb9389a3ea46bb8080f20739234766b047dd6e19367fe219fa64b9ab6，已核对归档含 croner、入口和 Skill，TypeBox 由宿主供应。非最终版，源码变动后须重新构建并同版回归。

- [x] 5.1 类型检查、单测、构建及 npm pack --dry-run 核对扩展、Skill 和声明；记录同一候选的内容哈希。
  - 2026-12-17 修复缺文件派发夹具和 Windows 锁目录 EPERM 后，同源 147 文件清单首尾 SHA-256 d6f68e2500cde4c969424a42e1b98924a29edc7697dcfc48e40285c70d77012b。typecheck/build 通过，npm test 118 文件 1932 通过、Windows 文件链接权限跳过 6；独立 node:test 152 + wake-ledger 2 通过。dry-run 与实物 integrity 一致，裸装生命周期通过，实物 SHA-256 c547ce346c0a5d033789c58e4030b7346d6d91a2b2b0d545e9a497f40334ef6a；日志 %TEMP%/pi-forge-candidate-MaHI5vKn，网络守卫日志 0 字节。仅此候选，不替代宿主验收。
  - 更新：completion-matrix.mjs 首跑 9/12，Plan 已 done 却被 Goal 判为未批准。统一面板与执行的计划证据规则后，真 Pi 全 12 组合终态、冻结检查和普通完工零确认均通过；无 Goal 的 Solo 用脚本显式发完工输入。独立工作流集成 34、面板 4 通过。修复后重新完成上述同源构建、相同数量测试及裸装；当前候选 SHA-256 0427870da5da89268cfe0a2896cbf1c2a3d1338a711590f606cc2ec6c58b2312，首尾指纹 f42334554c8c6aff7fb9126f620180b2a0ec125bdf7ebd5c2c6f581b3faa0b41，日志 %TEMP%/pi-forge-candidate-lUsFXBPI。矩阵为打包前源码独立运行，不是 tgz 内执行。
  - 2026-12-17 最终收尾候选：桌面回执释放修正与 TUI 面板修复后，typecheck/build 通过；`npm test` 118 文件 1932 通过、6 跳过；独立 `node --test tests/*.test.mjs tests/workflows/*.test.mjs` 154 通过；`tests/offline/package.mjs` 真 Pi 1.10.0 打包、隔离安装、重启、卸载、再重启通过（guard 外发 0、真实推理 0）。实物 SHA-256 07b902e05105a98a6bfc4bce9e3ba51ed7cea40e94febe142c98697856206ec1，src/skills/package*/README* 147 文件清单哈希 9d999e1157da6688be9ba4b89bed683b0bb2253f0fe8f30cba98621387785525（path NUL content），artifacts 同名 tgz。
- [x] 5.2 真 Pi + 隔离 Paseo 验证自动唤醒、停止、审批、断线重连、恢复及关闭 A 不伤 B；分别留执行、父通知、Worker 显示证据，覆盖 #3847、#11814、#5837、#9914。
  - tests/paseo/adapter-e2e.cjs：本机 0.21.3 Electron Node 加载实际适配模块，真 Pi confirm 捕获后独立转换 Yes→confirmed:true、No→confirmed:false、deny→cancelled:true；仅 No 实回 Pi。实际 Agent 结果映射 sub_agent，按 callId 断言 completed 和 timeline，普通未知工具回退 unknown。未启动 daemon、未验 GUI、断线或重连；守卫非 OS 级，不触生产环境。
  - 2026-12-17：用户明确“Paseo 验收由我自行承担”，故该 Paseo daemon/GUI/Worker 卡/重连/审批验收由用户自行执行；agent 不连接生产 daemon，不将适配器/假驱动当作用户验收。
- [x] 5.3 汇报版本、日志、外发计数和回滚步骤；未达项按 D6 列缺口、原因及补跑方法，不以 mock 或单测代替真宿主，不连续结转同一笔账。
  - 2026-12-17 预览交付：从 042787 候选解包，增加启动器及中文说明，ZIP SHA-256 ce57d5130345b856f39817f8ecb389efaf7a526f2c1fd8d5a0013e48ef221c70。唯一一次隔离 HOME 真 Pi RPC 因 Python 使用系统 GBK 解码输出失败，命令及 Skill 未能核验；未重跑（用户限定一次）。隔离根 %TEMP%/pi-forge-preview-rpc-y4jkdvyi；Node 网络守卫未记录事件，但不是 OS 级证明。补跑方式：获准后以 UTF-8 或字节捕获 RPC 输出并核对显式命令及 Skill。未请求模型或操作桌面；完整宿主、Paseo 和桌面验收仍未完成。回滚删除预览目录和 ZIP，不涉及全局安装。
  - 补跑：用户授权后以 UTF-8 捕获一次隔离 HOME 真 Pi 1.10.0 RPC，`get_commands` 成功；逐一核对 9 个扩展命令及其预览包入口路径，以及 `skill:computer-use` 和其预览包 SKILL.md 路径。日志 %TEMP%/pi-forge-preview-rpc-g6q9fuh1；Node 网络守卫 0 事件，非操作系统级外联证明；无模型请求或真实桌面操作。启动器目录检测改用 `%target%\.`，ZIP 完整性检查通过，新 SHA-256 36fe859da828b90bc4d820c73525f3fe1db1316d88f24b9da74de1fbcbdc2307。未运行全套或完成其余宿主验收，5.3 保持未完成。
  - 2026-12-17 更新预览：由最终候选 07b902 解包替换 `artifacts/Pi-Forge-Preview/package`，同步最终 README 后重打 ZIP（含 297 项）SHA-256 3387b2666ee43d83d96dda4c659dc2ce304c4f15f45082f6f59b2b495cdba058；隔离 HOME 真 Pi 1.10.0 RPC `get_commands` 核对 9 个扩展命令（agents/agents templates/crew/forge-pool/goal/hooks/plan/swarm/swarm-accept）与 `skill:computer-use` 预览包路径通过，网络守卫 0 事件、无真实模型请求。README 补充预览回滚、版本与已知缺口；完整宿主、Paseo GUI/daemon、隔离桌面其余腿仍未完成，5.3 保持未完成。
  - 2026-12-17 收尾：最终候选由同一构建打包并隔离安装/重启/移除/再重启通过（0 外发、0 真实推理、脚本 token 0），候选 `pi-forge-local-0.0.0-422fdaca098ed524085828a9ae7ade854ea9dfc7b3cd9fc9a623889b881a73cf.tgz` SHA-256 `422fdaca...a73cf`，integrity `sha512-wI4AlfXpBvRQ7Ra+qv+KcgbuQW0Fa1g/tY1NXu8yPDM2nomsx58XnKJMRiobsc5tNzkN/Mtm/FfZktQAJZaAWg==`。预览目录/ZIP 由该 tgz 刷新（297 项）ZIP SHA-256 `7f6e481e610cece60a7931d90bb0f3af3efe5e0bc1d09e8b60399a8361fb79d4`；解包 295 文件（path NUL content）清单哈希 `cd28bbc0d11c95a451017dec8f0fa1d1436eee90577e60e01596840a374150d0`；启动器/说明仍不修改主配置。验证日志与旧探针存档 `archive/2026-12-17-pi-forge-final/`。回滚：停止新工作、确认在途写入停止，删除预览目录/ZIP（隔离目录则 `pi remove <目录>`）并重启核对命令/Skill 消失，保留 ledger/session 供恢复。D6 缺口：Paseo daemon/GUI 重连/Worker 卡/审批往返由用户自测；主桌面仅自建窗口烟测；npm publish、生产配置、Git push、OpenSpec archive 未授权，仍按用户明示办理。
  - 2026-12-17 正式发布 `pi-forge-harness@0.1.0`：仅从已验证 tgz 发布 `artifacts/pi-forge-harness-0.1.0-39a6a88ab274629f069f23fab6df1ddaa722ed505c0893a88cab52c4ffc0c1b8.tgz`（SHA-256 `39a6a88ab274629f069f23fab6df1ddaa722ed505c0893a88cab52c4ffc0c1b8`，npm shasum `3112d4365fa487e4e00289e67871ccde285e45e9`，integrity `sha512-vGXZGUyzseKGA97ZLPp+2Dm150NPqReYtWZC2YSpeaNnIuw7+4AdMaIf5dDWhHMXggAbGXNrPM9FyuWucuHFpg==`）；轮询 `dist-tags.latest=0.1.0` 生效。隔离 HOME 下官方安装 `pi install npm:pi-forge-harness@0.1.0`、重启 RPC、移除、再重启 RPC 均通过：9 个扩展命令及 `skill:computer-use` 来自安装包 `dist/index.js`/`skills/computer-use/SKILL.md`，dist 含 `session_compact_failed` 修复标记，脚本模型 0 token、0 真实推理；结果存档 `archive/2026-12-17-pi-forge-release/release-install-result.json`。预览包同步刷新为 0.1.0 候选（297 项），ZIP SHA-256 `abe6c585442069baca9e199d64219b917a26da32f77cf97b5b08e37849f47938`，解包 295 文件清单哈希 `27f5d384790604e2d2817114ba449177803674b5ccff107c077bbf20e6853a41`；正式包 `pi-forge-harness@0.1.0` 已是最新 dist-tag。
- [ ] 5.4 沙箱通过并获单独发布授权后，核对发布哈希与标签，按 Pi 官方方式安装同版本、重启、卸载验证工具恢复；用户重启实测确认后才闭环，归档与推送另等明示。
  - 2026-12-17 用户授权安装到真实环境：真实 `~/.pi/agent` 执行 `pi install npm:pi-forge-harness@0.1.0` 成功，`pi list` 仅显示 `npm:pi-forge-harness@0.1.0`（无旧安装源），路径 `C:/Users/Soren/.pi/agent/npm/node_modules/pi-forge-harness`；真实用户环境 RPC `get_commands` 核对 9 个扩展命令与 `skill:computer-use` 路径均就绪。等待用户重启 Pi 实测确认后勾选。

  - 2026-12-17 发布与官方安装终验已完成（见 5.3），registry dist-tag latest=0.1.0、本地 tgz 与 registry shasum/integrity 对账一致，隔离安装/重启/卸载恢复通过；仍需用户在真实 Pi 重启实测确认后才关闭本项，归档已获用户明示。
