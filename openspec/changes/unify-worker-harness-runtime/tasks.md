## 1. 启动与基线

- [x] 1.1 2026-12-21 用户明确批准四项顺序、测试、提交、最终 0.6.0 发布安装，不含归档推送。工作区 `archive/2026-12-21-worker-harness-git-baseline/` 记录 1003 路径摘要、原 4ef53cc 与索引未改，交付分支 feat/pi-forge-release-060 独立索引 c1550e8 + 9563c4c；不沿用临时分支包含的历史档案。registry latest 0.5.0，正式 tgz SHA256 507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef，原 dist/实装/包 384 文件一致。干净检出 typecheck/build 通过，171 文件 2749 过 6 跳过，严格校验 9/9；autocrlf=false/true 分别 4/10 文件因多行字面量换行存在字节差异，不能将去 CR 对照当原始字节一致。0dcfbff 固定源码换行后 `parity-060-attr.json` 两个全新检出均通过 typecheck/build，384/384 原始字节与正式包、实装、原 dist 完全相同，manifest SHA256 d506213be1916510ff757cac93fbcecc9a8fe874a47efb22f2ddaa73ff28156d。
- [x] 1.2 原工作树 `node archive/2026-12-21-runtime/sdk/run.mjs`，`sdk/evidence/results.json`：Pi 1.10.0 十一组通过（含同加载器重载与新加载器的模块初始化次数对照），网络记录空。禁发现时仅 read，显式来源和内联工厂仍可载入；工厂错误可能仅有诊断。首轮冲突来源、reload 工具投影、恢复消息结构与请求数预期不符，按实际事件分开核实。startup/new/resume 共三次初始化，旧 ctx 失效；裸 dispose 不发 session_shutdown，不能只靠事件清理。
- [x] 1.3 原工作树 `archive/2026-12-21-runtime/roles/{capture.mjs,evidence.json}`：实装 0.5.0，Explore 替换提示+只读警告，实际 grep/read；general-purpose 继承提示，五内置另有 computer_status、respond_to_coordinator；fixture-reader 自有提示，仅 read。预览声明不能代替派遣后工具集；保留旧字段与提示模式，不因继承或旧名单自动初始化第三方代码，预览分开说明。真实配置摘要不变。

## 2. 运行与权限

- [x] 2.1 真实 Pi 1.10.0 身份探针（原树 sdk/evidence/identity-results.json，5/5）证明每工厂 API 不同，不能只用 WeakMap。主入口以同步事件总线探测同加载器重复注册，保留同 API 去重。test/main-harness.test.ts 两个主工厂 + 观察工厂，首次绑定、session.reload 各一份 agents 命令、一个压缩 hook、scheduler_ready 累计 1→2，无加载错误。关闭总开关零注册。与 index.test.ts 合跑 29/29，typecheck 通过。
- [x] 2.2 `tests/offline/runtime-core-e2e.mjs` 真实 Pi RPC，实装基线无核心事件，源码首次主入口未连时 main 0 / worker 1，接线后 `pi-forge-delivery/archive/2026-12-21-runtime/e2e/strict-src-run2.json`：main 1 / worker 1，13 次回环请求（主5/reader2/普通4/摘要2），无真实推理；1s Bash 1.019s 超时、内搜命中、外搜拒绝、reader 仅 read 不落盘、普通持久化 1 文件。两个 Worker 均仅有核心工厂，无主控注册，主命令前后均 9 个。构建产物回归另见 3.3。补充（主入口定向）：`test/main-harness.test.ts` 进程内真实 Pi 1.10.0（createAgentSession + DefaultResourceLoader + SessionManager.inMemory + ModelRuntime.registerProvider 脚本 streamSimple，零网络零真实模型，PI_CODING_AGENT_DIR 隔离 tmp）主会话与 worker 会话各两次真实 `session.compact()`，attempt.compactionCount 1→2、metrics.compactionHooks 同步，钩内不发布任何 dashboard 事件（subagents:compacted 保持 0）；verifyHarnessExtensionLoaded(loader.getExtensions(),1) 实测 ok；有效角色视图 role/permissions 来自真实 getActiveTools、modelRef 来自 ctx.model、sessionBranchSummary 来自 getBranch()（初审修正：getEntries→getBranch；设置快照用 loadSettings 白名单，不用 pi.getSettings）。
- [x] 2.3 resume/controlled3.json：真实 SDK 同会话恢复及持久分叉，首次、恢复、分叉各 1 次 overflow，6 个工具会话请求、5 个摘要请求、零真实推理。旧信号取消不影响新代，失败和 dispose 后拒绝再恢复、请求不增长。早期巨大提示导致同轮两次压缩，改以最后响应的合成 usage 驱动。shell-execution-worker.test.ts 覆盖恢复预算。角色变化、工具漂移、裸恢复及失效加载器回调专项拒绝。
- [x] 2.4 真实 Pi RPC 候选构建 trust/strict6.json 9/9（继承与指定均真实调用），旧包 worker-ext-dispatch-old-050.json 六态全零。相同工具许可下无登记、仅项目登记、旧名单、角色不符、禁用均未加载；文件替换和嵌套 Forge 分别因 SHA256、import 拒绝，零 Worker 请求；授权正例一次加载，回环请求含 TRUST_ECHO 结果。专测 16/16，含批次阻断、静态目录、工厂状态隔离、迟到结果拒绝及只读上下文。
- [x] 2.5 精确核对 inline 来源、重复核心、异常 handler、部分加载错误及最终活跃工具所有权；harness-runtime + agent-runner 81/81，worker-extensions 16/16，trust/strict6.json 来源变化与嵌套入口在 Worker 请求前拒绝。移除缺 getExtensions 自动通过，六份替身实际运行工厂。
- [x] 2.6 中文终端取消、继承、差分保存及重开（frame-0c60e5a4）；英文候选 dist 真实 Windows Terminal ForgeRoleEN 指定 trusted-echo（frame-b4f6fa9a），预检显示核心仍生效，差分仅 extensions false → trusted-echo，保存 SHA256 61d8293254373131cdeb8ceaac0599cb2a5c3e2a73fdc68e9d57f8e051fa7e3d，Reload succeeded。tui/rpc.json 真实 RPC 取消零写、继承/指定/禁用逐次重启，旧 BOM、注释、CRLF、正文及自定义字段保留；扩展错误、模型、网络均 0。

## 3. 本项门禁

- [x] 3.1 pi-forge-delivery/archive/2026-12-21-runtime/gate/：first/core-gate-report.rerun.json 17/18（Plan 7 streams、Goal 5、Crew/Swarm 各 2 子任务，消息 10/18 请求），菜单遗漏已有后台项修正后 overview-fixed.log 通过。worker-permissions.json 验全局开、角色关、全局关三种桌面权限及状态，无桌面输入；截图 frame-b4f6fa9a、frame-cbb9c176。交付树 release-runtime-core-e2e.out 13 请求，主/子压缩各一次，reader 内存、普通持久；release-harness-resume.out 恢复与分叉 11 请求。
- [x] 3.2 实装 0.5.0 Windows Terminal ForgeStopCheck：粘贴因焦点校验未发出，改用绑定窗口逐键 /agents → Runs → Background commands → #bg-tui-BG_BUILD_ALL-c9dfc65a → Stop task。运行 4:45（夹具自然结束 300s），一次 finished(stopped (stopped by user), 4:45 / 600s, exit 1)，返回列表 stopped by user、槽 1/3→0/3（会话截图 frame-cbb9c176）。原工作树 archive/2026-12-21-shell/rpc/interactive-BG_BUILD_ALLOW-20261221-212056/{verified-stop.log,build-bg.log,provider-audit.jsonl}：START 1，tick 2612→2612→2612，随后 cmp 仍一致，停止前 issue-call/final-text 两请求，停止后仍为 2。另：约九分钟后手输 /exit 被此宿主当作新提示（时间戳 1797860120858），离线脚本新增两请求，旧调用 ID 被拒，21:36 再次 cmp 写入仍未变化。该手动输入不属通知触发。
- [x] 3.3 交付分支 7d78b34，41 个文件，白名单移交逐文件核对，排除旧树与归档。独立依赖 typecheck/build、严格校验 9/9、176 文件 2809 过 6 跳过；交付 dist 的 harness-resume、runtime-core-e2e、worker-extension-dispatch、role-extensions-rpc 均通过。追加大套件单独记账，不等归档。

### 追加回归复核（2026-12-21）

追加 46 项首轮 42 过、4 败。正式包对照及首败见 `archive/2026-12-21-permissions/{workflow-check/FINDINGS.md,write-check/official.err}`，以下为 `main/` 的候选 dist 复跑，未放宽产品约束：

- `write-dist.out`：普通派工无默认项目锁，两次 Bash 回执均已消费、未验收、停止未确认；真实冲突仍由 `tests/stage3-scope.test.mjs` 覆盖。
- `stage5-f02-budget-dist.out`：仅一个 Worker，未确认停止时拒绝接受和重做。SDK 覆盖率按主会话加实际尝试数校验，dist 实测 2 次，源码入口可为 3 次，不把覆盖率函数次数当作派工次数。
- `stage6-g03-zero-dist2.out`：首次 dist 因 200ms 强制结束缺失覆盖率，改为等待正常退出并校验退出码；区分主、子请求，四场景通过，无 Goal、禁用唤醒、暂停均无额外主请求，Plan 无主请求。
- `stage6-g04-exceptions-dist2.out`：先等 Worker 回执落定，再发起独立授权，不绕过过期确认拒绝；12/12 通过，零外联、零真实推理。
