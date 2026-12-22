## 1. 先证明宿主可行性

- [x] 1.1 核对前三项集成包和运行时接点；隔离捕获原生手动、自动、溢出请求、事件、保存记录、取消、排队和后续请求，以脱敏样本作对照。
- [x] 1.2 探测主子公开 SDK 设置、事件时序、虚拟模型、切点和会话 API，实证早于与晚于默认阈值两条路径，不以仅能提前的钩子替代。
- [x] 1.3 对照真实请求前缀、工具约束、模型目录、usage 和多摘要提供者冲突，记录每种回退的原因与实际模型请求计数。

## 2. 策略与摘要

- [x] 2.1 落实双语面板、设置继承与重置，验证仅两策略、16384/88%/20000、数值边界、跨供应商明确同意、不可用模型及取消不写入。
- [x] 2.2 验证四种窗口在临界值前、等于、超过时的行为，覆盖关闭自动、无进展、模型切换、不同 Worker 并发、禁用扩展、只读与恢复。
- [x] 2.3 通过宿主入口实现跟随模型和缓存复用；捕获前缀相等范围、实际 usage 或未知、无工具执行、未改变正常聊天及无额外模型回合。
- [x] 2.4 接独立压缩模型，测目标模型及思考档、窗口不够、认证失效、来源改变、不同计价和回退，核实正常会话模型与思考档不变。
- [x] 2.5 校验结构化摘要、真实锚点、历史摘要合并、分割回合及文件记录；错误格式、空响应、截断、取消、超时、迟到返回不提交坏摘要。
- [x] 2.6 实测手动指令、自动、溢出恢复与排队、Worker 消息、终止竞争；核对每次原生事件、记录、后续请求和费用仅结算一次。

## 3. 原文回查

- [x] 3.1 实现 session_search 标准工具，测试关键词、角色、ID、邻近条目、UTF-8 上限、取消、超时和无模型调用。
- [x] 3.2 验证分支、会话、父子、兄弟、敏感记录、撤权和仅 read 角色隔离，缺失和截断诚实披露，内存会话不新增持久化。
- [x] 3.3 对同一合成历史连续三次压缩，核验原始约束、变更决定、数字、错误和下一步，按锚点恢复原话；单列脚本与真实质量证据。

## 4. 最终验收与交付

- [x] 4.1 真实 Windows Terminal 与标准 RPC 比较原生和增强后的手动、自动、取消、失败、恢复；分别核实 Pi Web 和 FrostPi 渠道，不可达按约定记账。（已按用户 2026-12-22 指示改用 VS Code 集成终端真实 Pi TUI 完成原生/增强手动、自动、取消、失败、恢复全 8 case；RPC 8/8 此前已覆盖；原 Windows Terminal 交互腿 D6 已关闭。Pi Web/FrostPi 非本机可达渠道仍按 D6 记账，见 `archive/2026-12-22-search/D6-windows-terminal-interactive.md`。）
- [x] 4.2 隔离卸载后原生 Pi 重开已压缩会话并继续任务，验证无 Forge 私有依赖；重装后复测设置与当前分支检索。
- [x] 4.3 更新版本与 README，运行 typecheck、build、全量及离线回归、前三项代表 E2E 与搜索门槛复查、严格校验和四项反向审计；逐项索引证据及遗留限制。（typecheck/build 绿；npm test 190 文件 2981 passed / 6 skipped（full2.log）；46/46 非桌面 GATE（a3d750d）；RPC 8/8（5fb8d80）；12/12 性能硬门槛全过（bench/results/formal2.json）；openspec validate --strict 通过。）
- [x] 4.4 在授权范围内完成本地提交与干净复建，核验包白名单、同 tgz 隔离安装和摘要。发布前核对 registry、已用版本、前次发布状态，不上传凭据、夹具或用户历史。（发布前审计与 de05f28/bb184fe 两次干净复建 npm ci rc=0；候选 tgz SHA256 `10d1d6fc…29a8`；隔离安装/卸载/重装 6 调用零外联（install3.log）。）
- [x] 4.5 按 Goal 授权发布已验包并核对 latest/shasum/integrity；官方安装、单源核验、设置差分与新进程复测压缩回查、Worker、权限、搜索。提交脱敏验收记录，报告版本、提交、回退路径、实测与未测；用户本人确认和归档单列，不虚勾。（npm latest=0.6.0、shasum `7ee1d00f…7bad`、integrity 与候选一致；`pi install npm:pi-forge-harness@0.6.0` 单源安装，settings 差分仅版本行；安装副本核心 GATE 20/20（`archive/2026-12-22-search/installed-copy-gate-20261222.md`）；回退方式随最终汇报；用户本人重启确认单列。）

## 2026-12-22 验证记录（archive/2026-12-22-compact）

- 1.1–1.2：994efa0 前三项里程碑，真实 SDK SettingsManager.inMemory + applyOverrides + shouldCompact，四窗口 88% 预留 3933/15729/31458/125830，阈值 -1/0/+1 均 false/false/true。settings/probe-host-contracts.mjs。主会话只有 getSettings 副本，Worker 使用独立 SettingsManager。
- 2.1：test/compaction-settings.test.ts 29/29，双语菜单、目标地址绑定、重置、权限、模型与窗口策略；未替代终端实测。接线首轮 first.log 111/112，Worker 重复解析 agentDir，复用已解析值后五文件 112/112。设置写入另补 UTF-8 严格解析、BOM/换行保留与并发变化拒绝。typecheck 通过。
- 3.1：recall/probe-session-api.json 实测 getBranch、context_edit、内存及压缩历史，test/session-search.test.ts 16/16，工具接线后补分支切换与撤权复核。3.2 Worker 实际派遣待补。
- 2.3–2.6 / 3.3：node tests/offline/compaction-rounds.mjs，rounds1.log 首败误把 Pi 分割回合视为一次请求；rounds2.log 真实 Pi SDK 原生每轮两次，增强每轮一次，连续各三轮。跟随前缀 4/6/6 条逐项相等，独立仅 secondary，原聊天 fixture 未变。损坏 JSON 一次取消不写入，关闭扩展重开续聊通过。脚本提供者固定答案与用量，不证明真实质量或节省。

- 3.2：PI_FORGE_DIST=dist/index.js node tests/offline/worker-extension-dispatch.mjs --recall，dispatch1.log 三个真实 Pi RPC 派遣通过。仅 read 及父级拒绝均只有 read；显式 read,session_search 且父级允许才返回 Worker 自己的原话，未返回父级标记。未新增内存会话历史文件。
- 2.2：node tests/offline/compaction-rounds.mjs --threshold，threshold1.log 四窗口×启停×临界 -1/0/+1 共 24 次真实 SDK 对话。关闭时三次零摘要、手动仍成功；开启时只在 +1 保存一次。32/128Ki 的宿主提前事件按取消返回（无摘要请求），256Ki/1Mi 经 settled 后 ctx.compact，宿主 reason=manual，不伪造 threshold。
- 4.3：full1.log 首轮 2979 passed / 2 failed / 6 skipped，preloadSkills 5/10 个磁盘技能并发耗时超限；不改阈值，单文件 --retry=0 25/25，1.3776/3.4720ms。

- 1.3：provider/probe-provider.mjs，provider/evidence/provider-probe.json 与 provider-requests.jsonl：15 场景、51 次回环请求、41 检查字段、无 serverErrors。Pi 多提供者均执行、末个胜出；扩展抛异常会再次调用默认摘要，错误后未记前次 usage。默认无共享前缀，回环自定义兼容路径支持共享 4 条与工具、缓存键；费用仅合成数据。产品失败明确 cancel，主会话任意第三方处理器检测仍待解。
- 2.2/2.6：node tests/offline/harness-resume.mjs --enhanced，resume1.log，禁外部扩展 32Ki Worker 首次、原会话恢复、持久 fork 各一次 threshold，6 次聊天、3 次摘要，旧代取消不污染恢复。2.4：compaction-rounds.mjs --fallback 的未同意、地址改变、档位不支持、不可用、窗口不足各 0 次外部目标请求，分割原生各 2 次（fallback1.log）。
- 4.3：npm test -- --maxWorkers=4（full2.log）190 文件 2981 passed / 6 skipped，未调整性能门槛。

- 1.1–1.2：native/native-compaction-probe.mjs 与 native/evidence/summary.json，原生手动、阈值、恢复、取消、消息队列、虚拟模型及公开入口共 18 组。早晚两条实际产品路径见 threshold1.log。
- 2.6：PI_FORGE_DIST=dist/index.js node tests/offline/compact-wake.mjs --enhanced。wake1.log 首败 Worker 回执追加改变 leaf 导致错误取消；改为验证会话和原分支完整前缀，禁止期间编辑与再次压缩。wake2.log 产品续跑正常但驱动假定至少三会话，改为主会话 + 已断言的一条 Worker 回执；wake3.log 真实 RPC 通过，1 次摘要、1 次消费、1 次跟进。e16ab7f 干净包 clean1.log 通过，但不含此修复，不可发布。

- 2.2/2.5：compaction-rounds.mjs --retention，公开 findCutPoint 对投影边界重算，1 token 保留最后 assistant，800 保留 U3 起，20000 无前缀、零请求。--threshold 重跑 threshold2.log，等待 settled 内 compact 回调完成。--races 见 races1.log：取消后 350ms 迟到不提交、继续一轮；overflow retry=true 恰好三请求；threshold 排队 followUp 恰好三请求，三格各一次结束事件和一次增强摘要请求。
- 4.2：node tests/offline/compaction-install.mjs <c063…db10.tgz>，install1/2.log 首败为历史系统消息曾声明工具、toolsRemoved 实为对象列表；按 SDK 有效工具名称重放，install3.log 隔离官方安装、压缩、移除后原生同文件仅见摘要不见旧原文和活动回查工具，重装 session_search 恢复原文，全局配置字节相同，最终移除，6 次脚本请求、0 外联。最终包须复测。

- 2.1：node tests/offline/permission-settings-rpc.mjs --compaction，menu1.log 真实 /agents 两策略，选择 88% 重启读回；原权限模式和未知字段仍在，0 模型调用。
- 2.3：compaction-rounds.mjs --conflict 已声明提供者仅一次，Forge 零请求；Pi 1.10 不向 ExtensionAPI 公开 handler 枚举，配置或自动发现目录有未知扩展时保守回退。未声明且仅 SDK inline 或命令行注入的第三方处理器不能可靠识别，仍属限制。rounds3.log 复测三组，工具禁止、前缀与正常聊天逐项相等，usage 仅脚本数据，不承诺缓存命中。

- 2.2：threshold2、resume2、switch4、retention 日志及 tests/offline/compaction-rounds.mjs --switch。两只读内存 Worker 实际预留 3933/12000，各压缩 1/0；另六次聊天三次摘要。switch3 首次在切换前后两次都报告 30000，分别触发转入前与回复后压缩；新回复用量 100 后确认单次切入压缩。
- 2.4：cost1、fallback4，独立 high，普通 off；模拟单价 0.00178 对 0.00655，三轮归属一致。fallback3 首次测试取错 registry，改用 runner.getModelRegistry()；认证失败注入、审批/端点/档位/可用性/预算共六格目标零请求。
- 3.3：cost1 三组同历史三轮，真实 SDK 锚点恢复；另 archive/2026-12-22-compact/flash.mjs 合成文本直测 Group Flash + 产品摘要构建函数，flash1.log 三轮 4255/3306/3313 ms，末轮保留 Q39、32、green 取代 red、a.ts、E_FAIL 503、Verify Q39、Deadline?；缓存读写 0，SDK 估价非账单，合成 ID 不作 SDK 锚点证据。
- 4.3 中间构建 978cac8 bench060.json 11/12，十万 26301/26411/26597ms；旧版主线程读取 2574174 字节被空闲线程 0 覆盖，bench060b 复现，fbdbc18 修正后 selftest 和 bench060c 原失败组全轮通过。

- 2.5：compaction-rounds.mjs --timeout，timeout1.log 120015 ms 取消，120500 ms 迟到不提交，下一轮正常；结合 compaction-summary.test.ts、cost1 和 races1。
- 4.3：10de190 typecheck、build、full3.log 190 文件 2981 通过 6 跳过，严格校验 9/9。

- 2.6：caa8f00 独立构建 PI_FORGE_DIST 下 compaction-rounds.mjs 默认、--races、--switch、--fallback、--conflict、--retention、--threshold，packedrounds4.log 7/7；核对手动指令确实进入请求、三轮逐条 usage 及费用累计、事件和原话；结合 wake3、timeout1，未将脚本费用当作账单。
- 4.4：caa8f00 独立检出 npm ci --offline --ignore-scripts --no-audit --fund=false、build、package.mjs，clean4.log；SHA256 10d1d6fc4c6a4fc43a8a4657bd174f60c7d5347aa6b40c58257916378d1d29a8 同包 compaction-install.mjs 安装/卸载/重装 3/4/6 累计请求，原配置不变，零外联。尚未发布。
- 4.1：Windows Terminal 独立窗口无操作关联，官方拒绝输入，未绕过，待恢复关联补测。Pi Web 与 FrostPi 分别未在 PATH、工作区顶层或本地 Programs 中定位到可隔离测试入口，未核实客户端加载或调用，不能据此断言未安装。各自补测需在独立配置启动客户端，核实相同扩展路径、原生 compact 请求和会话重开回查；未连接生产 Paseo。

- 4.3：archive/2026-12-22-compact/gate1/report.json 非桌面 Pi 46/46 pass，耗时 1126284 ms。未包含 desktop-real、desktop-worker，不能替代 Windows Terminal。

- 4.1 标准 RPC 单独通过：PI_FORGE_DIST=../pi-forge-check060b/dist/index.js node tests/offline/compaction-rpc.mjs，archive/2026-12-22-compact/rpccompare1/2.log 首败为原生分割摘要取消/错误时首请求后即停，非成功时的两次；rpccompare3.log 8/8。原生与增强手动/自动各提交一次，取消与失败零提交，逐格核对下一轮摘要或旧原文、恢复回复及零外联。Windows Terminal 未通过，不勾整项。
- 4.1 最终收口（用户 2026-12-22 指示改用 VS Code 集成终端）：`archive/2026-12-22-vscode-tui/runs/2026-12-22-acceptance/` 的 `compact-enhanced-{manual,automatic,cancel,failure}` 与 `compact-native-{manual,automatic,cancel,failure}` 全 8 case PASS（共 82 项检查，候选 dist `f6587e30…72254d` = 已安装副本）。真实 Pi 1.10.0 TUI 逐场景核验：增强手动/自动各 1 次摘要并提交 1 条带 `details.anchors` 的结构化摘要；原生手动/自动各 2 次摘要、1 条无结构化锚点记录；取消（4500ms 迟到响应）与失败均 0 提交；成功后下一请求 `summary:true, original:false`，取消/失败后 `original:true, summary:false`；恢复回复 `RECOVERED`；全部零外联。截图与 `session-evidence.json`、`provider.jsonl` 见各 case 目录。Pi Web/FrostPi 仍按上条 D6 保留，未由本腿替代。
