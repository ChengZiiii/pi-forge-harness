## 1. 设置迁移与安全保存（design D1）

- [x] 1.1 用户批准后先记录当前工作树、Pi/Node 版本和 `pi --help`，用 `tests/offline/hardened-env.mjs` 与 `rpc-harness.mjs` 探明隔离目录、项目实际信任、标准选择响应、宿主可用模型与思考等级；留存基线及拟复现的失败分支，不改用户配置，不覆盖已有工作。
- [x] 1.2 `src/settings.ts` 分开全局/项目来源选择和字段校验，区分缺失、合法对象、损坏与读失败。`test/settings.test.ts` 覆盖两域独立新优先、不拼接、可信项目只读回退、不可信/未知不访问项目、新损坏不退旧、单个非法键不废弃其余字段。
- [x] 1.3 实现仅全局加载时的原字节无覆盖迁移。临时目录测试对比新旧字节、重复加载幂等、并发赢家生效、复制失败仍读合法旧值、坏旧文件/符号链接/非普通文件不复制；总览只读测试不新增写操作。
- [x] 1.4 `saveSettings`、`saveGlobalSetting`、`saveAndEmitChanged` 共用同域安全读改写。注入写入/关闭/发布失败、并发首次创建、规范或回退来源损坏（含数组、标量、null），断言告警和失败结果、原字节不变、无半文件或临时残留；正常保存保留 `subagentModel`、`footerStatus`、`dashboardKeybindings` 等，弃用限额别名不复活。
- [x] 1.5 按明确编辑项分流 `settings-schema.ts`、`settings-menu.ts::notifyApplied`、`settings-snapshot.ts` 和顶部开关，传会话 `ctx.cwd` 并复核项目身份与信任。以不同 cwd、失信和旧项目含危险键的夹具验证：全局操作不写项目；项目操作不写全局，剔除 `computerUse`、`language`、个人路径，保留项目路径；不可信时全局开关仍能单独保存。更新 `test/settings-snapshot.test.ts`、`test/commands-agents.test.ts`、`tests/desktop-grant.test.mjs` 验证全局桌面授权无回归。
- [x] 1.6 `extension-main.ts` 将轮次差分基线与会话实际应用值同步，事件带有效值和持久化结果。用全局/项目轮次不同、缺字段、重载、切会话、无关编辑和正数→0 验证：前五种不误报，真实变化通知一次且只影响后续派发，失败不报持久化成功。

## 2. 双语渲染与操作绑定（design D2）

- [x] 2.1 新增 `src/i18n.ts`，贯通语言校验、加载/重置、getters/setters、`commands/agents.ts`、`extension-main.ts`、设置页和全局单键保存。测试默认英文、仅旧全局 `zh`、项目伪造、新旧优先、非法值、取消/重选、保存失败仅会话生效及重启恢复；确认语言切换没有模型、角色写入、派发或轮次通知。
- [x] 2.2 `agents-overview.ts`、`output-handler.ts` 每轮按当前语言构建六项总览、分类、只读工作流指引、诊断说明和顶部开关。`test/agents-overview*.test.ts` 双语核对三行/每行 60 显示列、四项状态、六项顺序、单等待、无效响应、返回刷新、非交互降级，特别验证设置切换后同一次 `/agents` 上级菜单不残留旧语言。
- [x] 2.3 本地化 `ui/settings-*`、`schedule-menu`、`health-view`、`health-report.ts`、`host-capability`、运行列表/详情/操作、仪表盘、权限、对话和树等可达文案。两种语言测试空态、正常、拒绝、返回、RPC 限制与只读报告；原始 JSON、标识、外部内容不改，检查 `test/health-report.test.ts` 和相关 UI 测试。
- [x] 2.4 本地化 `ui/role-*`、`agent-wizards.ts` 及相关预览、诊断、冲突、确认与回执；替换依赖英文前缀、切片或默认首项的动作判断。双语测试角色/作用域/模型/生成位置选择、无效及旧响应、取消、冲突恢复和保存；核对同一输入的机器值、摘要、原文、角色与文件目标不因语言改变。
- [x] 2.5 本地化 `ui/agent-top-renderer.ts`、`agent-top-widget.ts` 和 `workers-widget.ts`，处理语言变化时的渲染缓存。`test/agent-top-*.test.ts`、`test/workers-widget.test.ts` 覆盖无任务变化时切换、双语精确行文、长名/不安全名称、计数顺序、五行上限、1000 ms 限频、去重、撤下、会话隔离及不泄漏任务内容。

## 3. 宿主模型、推理与实际派发（design D3–D4）

- [x] 3.1 `forge/pool/model-capability.ts`、`ui/role-config-ui.ts` 统一当前 `getAvailable()` 候选、提供商分组、去重和能力摘要。`test/model-capability.test.ts`、`test/role-config-ui.test.ts` 覆盖全目录多于可用集合、同提供商旧引用、空集合、缺方法/异常、全目录异常、精确手输及独立修复项，确认全目录不能证明可用。
- [x] 3.2 以宿主 `getSupportedThinkingLevels` 统一思考选择与校验。`test/role-config-flows.test.ts` 等验证非推理仅 `inherit` + `off`、映射子集含 `null`/缺省/扩展档、继承与未验证确认、明确不支持不可保存；切模型保留冲突等级与草稿，高级 Markdown 不能绕过，取消零写入。
- [x] 3.3 去掉 `default-agents.ts` 中 Explore、Analysis 的两处固定模型。更新 `test/backward-compat.test.ts`、`test/agent-types.test.ts`、`test/default-agents.test.ts`、`test/role-draft.test.ts` 等，验证含 Plan 在内的内置定义和默认 Eject 不固化模型、用户副本原字节不变、可用 Anthropic 仍可选。
- [x] 3.4 `model-resolver.ts`、`invocation-config.ts` 与 runner 建立统一有效选择及来源规则，限定引用只在最新可用集合精确解析。`test/model-resolver.test.ts`、`test/agent-runner-settings.test.ts` 等验证首斜杠、大小写、同名不同提供商、无可用证明、同实例撤销与旧模型对象；非限定显式查询保留搜索、解析后锁定，无静默回退。检查 `cross-extension-rpc.ts`、`schedule.ts` 等调用方不丢弃失败的固定引用，以针对性回归验证。
- [x] 3.5 在 `tools/agent.ts` 与 `commands/agent.ts` 去掉继承时预填父模型和吞掉角色解析错误的路径，`role-targets.ts` 展示实际确认值，确认后及 `preStartCheck` 重新比对。`test/slash-agent.test.ts`、`test/orchestration-dispatch-integration.test.ts` 等覆盖两入口、角色固定与参数冲突、显式优先于设置、设置固定/`inherit`/缺省、父推理与 `off`、确认期间仅设置变化失效，预览和实际一致。
- [x] 3.6 `agent-manager.ts::roleSnapshotFor` 按 `forge/role-resolution.ts` 的 parent/host/task 来源传有效值，保持原权限限制。`test/agent-manager*.test.ts`、`tests/role-resolution.test.mjs` 核对 `pinned/task/host/inherit` 四种来源、完整模型及 provider/id、推理、digest 和运行记录；入队至出队间移除模型、切模式或变更推理均阻塞并释放队列，不改投、不覆盖原快照。
- [x] 3.7 `agent-runner.ts` 启动前复核最新模型与能力，创建会话后首个 prompt 前核实实际值。注入过期对象、能力变化、宿主换模/降档及 free-only 拒绝，测试明确报错、无错误模型请求、已建会话被释放，正常运行与快照一致。

## 4. 清理入口且保留有效能力（design D5）

- [x] 4.1 **先补 RPC 手动入口**：`ui/role-pool.ts` 在非空及空列表都提供 `New role` / `新建角色` 标准选择，映射到既有 `runNewRoleFlow`。`test/role-pool.test.ts`、`test/role-rpc-fallback.test.ts` 验证两种列表、新建/取消、原角色选择、搜索/切源/刷新/返回和 TUI `n`，不依赖 `custom()`。
- [x] 4.2 `output-handler.ts`、`ui/agent-wizards.ts` 将角色分类收敛为角色池、独立生成与返回；选择合法位置直达描述输入，删除重复手动分支。`test/agent-wizards.test.ts`、`test/agents-overview-menu.test.ts` 验证取消位置/描述零生成，可信位置检查、手动配置、生成蓝图修复、预览与覆盖确认仍可用，不删通用向导测试。
- [x] 4.3 删除 `src/commands/templates.ts`、`src/agent-templates.ts`、`test/agent-templates.test.ts` 及 `extension-main.ts` 注册、菜单依赖与测试 mock。检索现行代码确认没有模板处理器、别名或可操作入口；夹具中已有角色与 `.pi/agent-templates.json` 字节不变，角色仍可打开，Pi 提示词模板和蓝图生成不受影响。
- [x] 4.4 `ui/settings-menu.ts`、`settings-schema.ts` 和 `settings-snapshot.ts` 去掉 ORCH 选项、setter、标题和自动回写。`test/settings-menu-coordination.test.ts`、`test/settings-snapshot.test.ts`、`test/health-report.test.ts` 验证两种语言仅四个 JOIN 值，伪造 ORCH 或 JOIN 前缀无效，旧值同域保留但不新增/不跨域，健康报告显示兼容值与实际 single，蜂群汇合及工作流仍可用。
- [x] 4.5 更新 README、`docs/forge-integration-design.md`、`docs/legacy-entry-mapping.md`、`docs/migration-audit.md`、活动测试与离线夹具。列明双域迁移与回退、语言入口、六项总览、模型和思考规则、手动/生成分工及 JOIN；检索 `subagents.json`、`agents templates`、旧角色分类及旧命令计数，除迁移兼容、反向断言和历史说明外无现行旧用法，不改历史归档或直接改基线。

## 5. 真实宿主验证与交付

- [x] 5.1 更新 `tests/offline/rpc-harness.mjs`、`agents-overview-rpc.mjs`、`workers-rpc.mjs`、`surface.mjs`、`run.mjs`、`package.mjs` 以及受影响的 TUI/桌面/设置路径夹具。核查来源过滤、固定数目及负向断言：正常独立加载的 Forge 命令恰为 `plan goal crew swarm agents agent hooks forge todos` 九个；共享总览断言支持两种语言，未放宽协议检查。
  实测：三个新 RPC 驱动与 `surface.log`、`run.log` 均断言命令恰为 9 个（`agent agents crew forge goal hooks plan swarm todos`）且无 `forge-pool`/`forge-desktop`/`swarm-accept`/`templates`；总览双语六项由共享 `assertOverviewPayload` 保证。
- [x] 5.2 运行 `npm run typecheck`、`npm run build`、`npm test`、`node --test tests/*.test.mjs`，记录实际通过/失败/跳过。用干净构建结果和 `npm pack --dry-run --json --ignore-scripts` 核对 `dist/index.js` 在包内，`dist/agent-templates.*`、`dist/commands/templates.*` 及模板资源不在清单；不因旧 `dist` 残留误交付，不删除用户文件，不发布。
  实测（2026-12-19）：typecheck 0 错；build 成功；vitest 156 文件 2294 通过/6 跳过/0 失败；node --test 119 通过/0 失败；pack 清单 596 个文件、含 `dist/index.js`、无任何 `agent-templates`/`commands/templates` 残留（删除了 4 个旧 dist 陈旧产物后复验，见 `evidence/pack-dry-run.json`）。
- [x] 5.3 新增或扩展真实 Pi 离线 RPC 驱动，加载本轮 `dist/index.js`，隔离 HOME、`PI_CODING_AGENT_DIR`、会话、工作目录和 Forge 数据，禁用外联、剔除真实凭据。通过 `get_commands` 与 `/agents` 的真实 `extension_ui_request` 按请求 id 和选项原值应答。启动前置两份旧文件，证明全局首次复制字节一致、项目启动未复制；切中文和 Computer use 仅改各自全局键，真实可信项目改 JOIN 后才生成过滤后的项目文件，旧文件均不变、无误报轮次；重启仍中文，再切回英文。记录信任来源、前后文件摘要和退出码，不以缺失项目文件冒充已过滤。
  实测：`tests/offline/settings-migration-rpc.mjs` 退出 0；全局旧文件首载字节级复制，项目旧文件启动不复制；语言/Computer use 仅写全局对应键；可信项目 JOIN→group 后生成过滤后的项目文件；重启保持中文、再切回英文；provider 0 轮、外联 0、误报轮次通知 0（期间发现并修复“重载后误报 默认轮次 unlimited→30”产品缺陷，补 `test/index.test.ts` 回归）。
- [x] 5.4 同一真实 RPC 路径覆盖双语总览和返回、非空角色池手动新建、生成选位置后直达描述并取消、JOIN 四项、无旧入口。隔离 `models.json` 配可用推理子集和非推理模型、仅全目录的不可用对照，预置旧固定引用的用户角色；从可编辑角色进入配置，逐项对照宿主可用集合与思考等级，验证当前引用修复、切换和取消。菜单阶段 provider 请求增量为 0、无角色写入、无派发、无扩展错误、无外联，RPC 进程正常退出。
  实测：`tests/offline/role-config-rpc.mjs` 退出 0；`fixture-host`（reasoner=off/low/high、plain=off）可用，`catalog-only/ghost` 不进选择器；`legacy/provider-missing` 角色头部不可用+thinking unverified（1 警告）、Preview 阻塞；修复 Esc 保持草稿、`fixture-host/reasoner` 修复成功；切 plain 出 unsupported 警告且 thinking 仅 inherit/off；弃稿零写入（`roleWrites: 0`）、provider 0 轮、外联 0、退出 0。
- [x] 5.5 独立离线脚本 provider 场景在真实 Pi RPC 用父 A、设置 B、无固定角色分别验证 Agent 与 `/agent` 的子请求实际为 B，设置 `inherit` 为 A；对照预览、运行记录/角色快照、子会话实际推理，覆盖一次固定模型不可用或出队前撤销的阻塞，失败项无子请求。区分本地脚本请求与真实模型，真实 token 和外联均为 0；只用脚本 fixture，不访问用户服务。
  实测：`tests/offline/dispatch-resolution-rpc.mjs` 退出 0；父 `offline-script/parent-a` thinking=high；设置 B 时 Agent 工具与 `/agent` 的子 HTTP 请求实测 `model=setting-b`、`reasoning_effort=high`、工具恰 `read`；账本 role 快照 `modelMode=host` 与预览（`Model: offline-script/setting-b (host)`、`Reasoning: high`）一致；`/agent` 全程父模型 0 调用；`inherit` 后子请求与快照均为 `parent-a`；固定 `offline-script/missing-model` 被 Agent 工具拒绝（`Model not found`），子请求 0、账本 0 任务；usage.totalTokens=0、外联仅本地回环。
- [x] 5.6 运行 `node tests/offline/agents-overview-rpc.mjs`、`node tests/offline/workers-rpc.mjs`、`node tests/offline/tui-agents.mjs` 及新增驱动，核对六项导航、TUI `n`、双语组件、其它有效管理路径、取消/降级与无意外写入。分别留存宿主、实际命令、版本、退出码、脱敏交互和请求/外联统计；TUI 不代替 RPC，RPC 不冒充特定 GUI 验收。
  实测（全部退出 0，见 `evidence/`）：`agents-overview-rpc`、`workers-rpc`、`tui-agents`、`tui-u02`、`tui-u-edge`、`tui-todos`、`tui-native-desktop`、`tui-agents-dashboard`、`desktop-real`、`desktop-worker`、`u03-panel-consistency`、`run.mjs`（tool/disconnect/delay）、`package.mjs`（pack→install→restart→remove 全链路，removed-restarted 命令清零）。夹具随英文默认微调三处旧中文断言（dashboard 两处、desktop 设置导航），未放宽任何协议检查。无 D6 欠账。
- [x] 5.7 重跑 `openspec validate rename-settings-localize-ui-host-models --strict`、`openspec validate --all` 并核对变更范围。每项勾选附本轮实测事实；证据及一次性探针收至 `archive/<日期-主题>/evidence/` 等当轮目录，禁止记录密钥、完整提示或环境转储。真实 RPC 为必过门槛，失败返工，不以单测代替；其它不可达项按工作区 D6 记录缺什么、原因、补跑方式和上轮欠账，不虚报通过。发布、安装、提交、推送、OpenSpec 归档另等用户明示。
  实测：strict validate → valid；validate --all → 6 passed, 0 failed。证据收至 `../archive/2026-12-19-rename-settings-localize/evidence/`（17 个日志/清单，无密钥/完整提示/环境转储）。用户 goal 已明示发布流程，④ GATE 继续执行；OpenSpec 归档与 push 仍留待用户明示。
  补充（发布后回填）：0.3.0 已发布（npm shasum `d86c1a3a…78cc6a2`，`dist-tags.latest=0.3.0` 已确认），隔离官方安装链 `registry-install-0.3.0.json` 通过（350 个 dist 文件与本地构建字节一致、锁文件 integrity/resolved 与注册表一致、零外联），真实 Pi 已按红线升级（字节级备份 `-20261219-2154`、旧副本改名 `pi-forge-harness-0.2.1-stale-isolated` 未删除、`pi list` 仅一条 0.3.0、安装副本 `dist/index.js` 与本地构建一致），真实安装副本 RPC 复检通过（恰 9 条 Forge 命令、无 templates、`computer_status` 默认关、零外联）。发布回执 `evidence/npm-publish-0.3.0.json`。用户重启实测确认仍是最后一道验收。
