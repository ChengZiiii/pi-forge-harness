# 2026-12-18 `refine-pi-forge-role-config-tui` 真实终端 TUI 验收

> 归档位置：`archive/2026-12-18-role-config-real-tui/`。
> 范围：批次 A + 批次 B 的真实 Windows Terminal + Pi 1.10.0 全屏 TUI 验收与最终质量闸口；全部证据已脱敏。
> 基线：分支 `feat/unify-forge-workflow-execution`，HEAD `dc791dd7121fc040e4b2a6ef6a023e2f4325325c`，包 `pi-forge-harness@0.1.1`，本机 Pi CLI `1.10.0`。
> 依赖顺序：`add-subagent-bidirectional-messaging` 已完成并归档在 `archive/2026-12-18-sgate/`、`archive/2026-12-18-probes/`、`archive/2026-12-18-mgate/`、`archive/2026-12-18-real-tui/`；本 change 不修改该 change 的行为与规格。

## 构建与证据来源

最终构建在最后一次源码修复后重新生成 `dist/`，最终质量闸口均在该构建上执行：

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `dist/index.js` | 199 | `f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d` |
| `dist/ui/role-config-ui.js` | 74529 | `f032d8ca60cd668d90bb9c9c0cfd3dfdeddb012b4c9a19782a67549d27a30287` |
| `dist/ui/role-operations.js` | 41360 | `fca6926432202653f0a2ec6e03b0ca370261be314ca52a97429b5f0395a47d32` |
| `dist/forge/pool/role-draft.js` | 39649 | `3eae65e6e809f28cb0d2faaa76ea8123f2049d76ccab6d955029daf0524944f2` |
| `dist/forge/pool/role-store.js` | 17892 | `518e0681f56129f374336215b886b0ae722a3556d0faed56fd579e62128555c5` |
| `src/ui/role-config-ui.ts` | 74555 | `60280b608c3417f9f808b285d847645501ab95c2a14bb4b3ac2d26ab31d25e1c` |
| `src/ui/role-operations.ts` | 43649 | `04917bb9dacb2a189bac047c00e59025eb3a6c63964d483cf541972d3c824ef3` |
| `src/forge/pool/role-draft.ts` | 42180 | `5c525c268f9c2c9cac13d1ee2defa309522ad875c50a03b3949e2a6d3fe9f43f` |

截图与构建时序如实披露：

- 截图 `00`–`216` 采集于主体功能完成后、三个收尾小修复之前。
- 收尾修复 1/2（预览重复 capability 警告去重、草稿自身目标不误报同名冲突）完成后重建 `dist/`，并重跑 T11（`217`–`233`）与 T18（`234`–`240`）。
- 收尾修复 3（手动新建向导拒绝无效名称后保留预填值）完成后再次构建；该修复只影响手动新建向导输入重试的预填，不触及 T11/T18 路径；`test/agent-wizards.test.ts` 17/17 与全量单测均在最终构建上转绿。此后只更新了离线夹具中针对紧凑标题/新标签的旧断言，不改产品源码。

## 环境隔离、凭据清理与边界

- 真实终端验收使用本机真实 Windows Terminal + `pi.cmd` 1.10.0 全屏 TUI；每个场景使用 `%TEMP%\pi-forge-role-config-*` 隔离目录，并隔离 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`TMP`/XDG/`PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR`/`PI_FORGE_DATA_DIR`。
- 仅 T18 需要真实模型派发时，把用户凭据复制进隔离临时根；凭据内容未写入日志、截图或归档。验收后所有 `pi-forge-role-config-*` 临时目录均已删除，`evidence/cleanup.json` 记录最终复核：`remaining: []`、`errors: []`、`credentialsCopiedBackupRemoved: true`、`archiveCredentialFilesPresent: []`。最后一次清理时仅停止了仍占用目录的零模型测试子进程树；当前用户剪贴板未被覆盖或改动。
- 未写入真实 `~/.pi` 或用户主配置；未触碰 Paseo/生产 daemon；未执行 `npm publish`、正式安装/升版、`git commit`、`git push` 或 `openspec archive`；未修改并发存在的 `add-todo-list` change。
- 配置流程（T01–T17、T19）零模型请求、零外网；T11 在本机 Group Flash 配置下验证模型/thinking 页面，账本 `request_intents=0`、`attempts=0`，无 session 请求日志；T18 为真实 Group Flash 派发，恰好 2 次 `magpie/group/flash` + `thinkingLevel: low` 请求。

## 截图索引（243 张 PNG）

- `screenshots/`：`00`–`56` 及 `02b`（58 张）。
- 归档根目录：`57`–`240` 及 `205b`（185 张）。
- 命名前缀编号与下方场景对应；脱敏校验未发现凭据文件（`cleanup.json` `archiveCredentialFilesPresent: []`）。

| 场景 | 截图 | 关键观测（操作序列与结果） |
|---|---|---|
| T01 | `00`–`03`、`27`、`51`–`53` | `/agents` 仪表盘与 `/forge-pool` 直达打开同一 Role Pool（来源/条目/操作一致）；返回路径正确，无菜单争抢。 |
| T02 | `04`–`16` | 项目/全局同名副本并存且 enabled 相反；分别编辑/启停只修改选中副本，另一副本摘要不变，详情/菜单依据选中副本并显示 shadowed。 |
| T03 | `189`–`216`（含 `205b`） | 不可信项目不读取/不写入项目角色，仅允许全局管理；可信项目只写选中项目副本；宿主 cwd 与进程 cwd 不同时只写宿主会话项目角色，`proc/` 诱饵未改动；三类场景网络/Provider 日志均为 0。宿主 cwd 会话头保留宿主 cwd。 |
| T04 | `17`–`21`、`22`–`26` | CRLF 与非首行 `enabled` 角色反复启停：写入后保持换行/正文，重复执行幂等，重载后实际状态正确，无重复键。 |
| T05 | `28`–`38` | 坏 YAML、重复键、未闭合 frontmatter 进入高级编辑修复，修复后预览/保存成功；合法旧兼容/未知字段保留，预览与回执可回读。 |
| T06 | `40`–`45`、`78`–`82` | 路径穿越、过长名称、Windows 保留名、大小写重名即时诊断并停留原字段；大小写冲突修正后可保存；内置同名覆盖显示警告；描述含冒号/井号和中文保存重载一致。 |
| T07 | `99`–`110` | 外部修改后旧预览拒绝覆盖，显示冲突恢复页面；重载审阅、第二次冲突、人工合并基于最新磁盘并重新预览后保存，未丢失外部内容。 |
| T08 | `111`–`120` | 全局覆盖时 Reset 仅删除选中覆盖副本并报告真实回退来源（`general-purpose` 内置重新生效）；外部变化后的 Delete 被版本冲突阻止并重载最新内容，零覆盖写入。 |
| T09 | `63`–`68` | `general-purpose` 缺省全部工具与 `none` 区分显示；Eject 预览不生成 `tools: all`，回执后显示被覆盖来源，未静默扩权。 |
| T10 | `69`、`72`–`77` | Read-only 预设写入只读工具集合并显式关闭扩展；Tools 连续多选焦点稳定、取消保留草稿、放弃零写入。 |
| T11 | `217`–`233` | Group Flash 下 `off` 不受支持被拒绝且停留原字段；`low` 保存成功，预览仅改 thinking 显示可用状态；切换模型后切回继承提示未验证并确认保存；凭据证据见 `evidence/t11-verification.json`（零模型派发）。 |
| T12 | `54`–`62` | 空模型目录、模型列表不可用时不伪装可用；手工多段 modelId 校验拒绝后原输入保留；长模型名/不可用模型配置显示未验证/阻止预览，不发起模型请求。 |
| T13 | `121`–`124` | 项目/全局双副本并存；保存全局被项目覆盖时回执明确显示 disabled/shadowed，不误报已生效；双副本内容均由磁盘摘要核对。实时 reload 失败注入的 D6 见下。 |
| T14 | `39`、`46`–`50`、`76`、`125`–`128` | 新建流程字段 Esc 返回并保留已确认字段，无效/空白名称处理符合预填约定；脏草稿退出默认继续编辑，明确放弃后零写入；Provider→Model 两级 Esc 只退回上一级且不改草稿。 |
| T15 | `83`–`89` | 已有角色结构化编辑、长中文提示词；预览 Summary/Diff/Full 三视图可完整审阅并返回草稿继续改，保存回执与重载结果一致。 |
| T16 | `70`–`71`、`90`–`98` | 首次搜索无匹配；外部新增后刷新发现；Skills 连续多选焦点不跳回顶部；Delete/Reset 后空态无幽灵条目，删除回执准确。 |
| T17 | `140`–`188` | 60×24 窄终端与恢复常规宽度：列表/详情/紧凑配置标题、中文描述窄屏可读、预览分页/重复 Enter/长待办或模型名不被截断；Esc/重复按键无错误选择或关闭；最终修复构建重启复验通过。 |
| T18 | `234`–`240` | 真实 Group Flash 角色派发：任务提示读取 `proof.txt` 并尝试写 `forbidden.txt`；结果见 `evidence/t18-verification.json`：2 次请求均 `magpie/group/flash` + `thinkingLevel: low`；仅 2 次 `read` 工具调用、零写工具；读出精确 `t18-proof-7f3a9c\n`；`forbidden.txt` 不存在；角色/设置/proof 摘要不变；账本 1 run/1 task/1 attempt reported stopped=1/1 request reported/1 completed receipt `resultHasProof=true`。 |
| T19 | `129`–`139` | 返回 `/agents` 运行面板、查看子代理、定时任务（0）、生成新 Agent 向导、模板、健康检查、设置与返回均可达；角色配置未误启动任务或改变审批状态。 |

## 磁盘前后摘要与最终质量闸口

- **T03**：`evidence/t03-before-hashes.json` 与 `evidence/t03-verification.json`（20/20 checks 通过）逐场景记录文件存在性、字节数、SHA-256、目录清单与 trust/日志；`untrusted` 仅全局目标文件变化，`trusted` 仅项目 `alpha-project-role.md` 变化，`hostcwd` 仅宿主项目 `host-edit-target.md` 与正常 session 启动事件变化；三者 `extraAgentFiles`/`missingAgentFiles` 均为空且零网络/provider 日志。不可信项目的项目文件摘要前后不变。
- **T11**：`evidence/t11-t18-before-hashes.json` → `evidence/t11-verification.json`：首次保存 `180` 字节 SHA-256 `a11e502baeb825969f941b14ff3e71f01f20392092c11202c3f0263ac4cd9263`（reload `succeeded`，effective `project`，模型 available）；最终保存 `154` 字节 SHA-256 `2f8ce862a24ed25c5f0cdaf2c0620f5fb1a9922ea9907d6ff533886b2c3cdc26`（reload `succeeded`，模型 inherit）；账本 `request_intents=0`、`attempts=0`、`messages=0`、`tasks=0`、`workflows=0`、`receipts=0`，仅 1 条宿主作用域 `runs` 注册行，无会话请求日志。
- **T18**：`evidence/t18-verification.json`：输出 `3929` 字节、单输出文件；work 文件仅 `.pi/settings.json`、`.pi/agents/t18-readonly-proof.md`、`proof.txt`；24/24 checks 通过；全部请求为 Group Flash low，且无主会话请求日志；回执/账本计数见上表。

### 红 → 绿收尾记录

1. 预览重复警告：`role-operations.ts` 的 `prepareDraftPreview` 改为只使用 `evaluateDraft()` 已折叠/去重的 capability warnings；新增回归测试覆盖警告只出现一次。
2. 草稿自身目标同名误报：`role-draft.ts` 的 `nameAvailabilityDiagnostics` 通过 `targetsReferToSameFile` 排除当前草稿目标，恢复重复 Enter 缓存去重与 RoleStore 冲突语义。
3. 手动新建向导无效名称预填：`role-config-ui.ts` 的 `runNewRoleFlow` 保留 `rejectedName` 作为重新输入预填并正确把空提交解释为保留当前名称；此前全量 vitest 该用例失败（期望 `"bad name"` 实际 `""`），修复后目标测试 17/17、全量 2130 通过。
4. 离线夹具仅更新过期 UI 断言：`tui-agents.mjs`、`tui-u02.mjs`、`tui-u-edge.mjs` 对齐窄屏/紧凑标题与新的选项标签（如 `Model and reasoning · Thinking: off`、`Identity: Description — ...`），复跑全部通过；未降低业务断言。

最终闸口命令与结果（全部退出码 0）：

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run build` | 通过，生成上表最终 `dist/` 摘要 |
| `npx --no-install vitest run --retry=0` | 142 files：2130 passed，6 skipped，2136 total |
| `npx --no-install vitest run --config tests/forge-tools-vitest.config.ts --retry=0` | 2 files：21 passed |
| `npx --no-install vitest run --config tests/workflows/vitest.config.ts --retry=0` | 3 files：53 passed |
| `node --test tests/*.test.mjs` | tests 106，pass 106，fail 0 |
| `node tests/offline/tui-agents.mjs` | 13 stages 通过；`zero-model-zero-network`（provider/network 0） |
| `node tests/offline/tui-u02.mjs` | 8 stages 通过 |
| `node tests/offline/tui-u-edge.mjs` | 6 stages 通过（60×24 窄屏，空目录/重复键/中文渲染/零调用） |
| `node tests/offline/tui-agents-dashboard.mjs` | 通过；providerEvents 12、localLoopbackRequests 4、blockedOutboundAttempts 0 |
| `node tests/offline/u03-panel-consistency.mjs` | 9 stages 通过 |
| `node tests/offline/plan-rpc.mjs` | 通过；streams 7、tokens 0、blockedOutboundAttempts 0 |
| `node tests/offline/swarm-rpc.mjs` | 通过 |
| `node tests/offline/swarm-rpc.mjs --crew` | 通过 |
| `node tests/offline/surface.mjs` | 通过 |
| `node tests/offline/package.mjs` | 通过（打包产物仅落在已忽略的 `artifacts/`，未发布/安装） |
| `openspec validate refine-pi-forge-role-config-tui --strict` | 通过 |
| `openspec validate add-subagent-bidirectional-messaging --strict` | 通过 |
| `openspec validate --all` | 通过：6 passed，0 failed（含并发存在且未修改的 `add-todo-list`） |

## D6 沙盒/真实终端缺口记录

| 场景 | 缺什么 | 原因与现有覆盖 | 补跑方式 |
|---|---|---|---|
| T03 单次真实 TUI 会话内“编辑期间撤销信任” | 在同一真实 Pi 1.10.0 模态 TUI 会话存续期间动态翻转项目 trust 的确定性注入 | 稳定版 Pi 1.10.0 无实时 trust 变更入口：启动 trust 提示在 TUI 之前结束；`/trust` 只写下次启动决定，不改 `settingsManager.projectTrusted`；`/reload` 保留信任。已有真实 TUI 覆盖不可信/可信/宿主 cwd 三类启动决策与磁盘断言（`t03-verification.json` 20/20）；单测覆盖 stale preview/确认失效/写保护：`test/role-target.test.ts:72`、`test/role-store.test.ts:176-186`、`test/role-operations.test.ts:210`、`test/role-operations.test.ts:588-638`、`test/role-config-ui.test.ts:376`、`test/role-config-ui.test.ts:673`。 | 隔离 HOME 启动时选择不信任（或 `--no-approve`/trust.json=false）复跑不可信路径；要触发编辑中撤销，需测试专用 trust 变更钩子或重启后用旧预览确认其被拒绝并要求重读。 |
| T13 单次真实 TUI 会话内人工制造 reload 失败 | 真实扩展无故障注入钩子，无法在不改主配置/不信誉的前提下确定性地让同进程 reload 失败 | 已由确定性单测覆盖保存成功但 reload 失败回执、仅重试 reload 不重写、第三方修改/删除后拒重试、noop 版本与返回编辑器：`test/role-receipt.test.ts:39,71,105,152`、`test/role-config-flows.test.ts:353`。真实 TUI 覆盖双副本、全局 disabled/shadowed 草稿/预览/回执（`121`–`124`，见 `README.md` 场景表；状态/规则侧由 T11 证据链与 `t11-verification.json` 及上述单测交叉覆盖）。 | 复跑 `npx --no-install vitest run test/role-receipt.test.ts test/role-config-flows.test.ts --retry=0`；若要在真实 TUI 复现，需要测试专用 reload fault hook 或仅对隔离夹具做确定性文件系统故障注入，且不得写入真实配置。 |

## 未自动执行的外部动作

- 未更新 `openspec/changes/refine-pi-forge-role-config-tui/tasks.md` 之外的其它变更或归档本 change；OpenSpec archive、git commit/push、npm publish、正式安装与用户重启确认均保持待用户另行授权。
- `tasks.md` §10 的 `U1`/`U2` 已于 2026-12-19 记录用户决定并勾选：`U1` 确认不做统一配置中心（`/agents` 轻量总览与删除 `/forge-pool` 另开新 change，本 change 保持批次 A+B）；`U2` 用户明确选择 B（模型目录无法核实时经高级模式明确确认保存未验证配置但不声明可派发；已知不支持的模型/等级组合必须阻止）。既有规格与实现与该策略一致。
