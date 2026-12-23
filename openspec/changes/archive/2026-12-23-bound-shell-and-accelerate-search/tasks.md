## 1. 先固定复现条件与宿主能力

- [x] 1.1 核对当前 Git 差异、Pi 与实装 Forge 版本、已有同名工具和并行 change；记录文件归属，确认不覆盖别人改动。证据：`archive/2026-12-21-shell/baseline/summary.md` 和 `files.sha256`，918 文件基线，Pi 1.10.0、Forge 0.4.0，358 个 dist 文件与实装一致。
- [x] 1.2 在隔离 Pi 主会话和 extensions 关闭的 Worker 探测参数修改、同名工具、原生渲染、取消、工具禁用和手动 Shell；以实际执行参数和工具表确定入口，不以声明代替执行。证据：`archive/2026-12-21-shell/probes/sessions.json`，事件 4 秒但实际 0.35 秒超时；Worker 白名单过滤，手动 Shell 独立。
- [x] 1.3 固定 179 TS 清单/摘要、两个查询及原版和宿主结果；记录环境、预热与计时方式、读取和进程计数，确认基准可重复。`archive/2026-12-21-shell/bench/results/{snapshot,small-baseline,small-baseline-repeat,repeatability-small}.json`：两轮各预热 1 + 10 次，原版两查询均 179 读取、179 rg，结果稳定；原生 Pi 限 5 文本哈希不固定，两轮正确性检查均通过。
- [x] 1.4 生成万文件、十万文件和权限异常夹具；用预知结果、授权记录与文件访问计数证明能测到漏读、越权、全扫和重复启动。同目录 `fixtures-attempt1-failure.json` 密集路径排序修正后 `fixtures.json` 三组通过；`selftest.json` 负例与 `permission-baseline.json` 实测，原版暴露 6 进程及二进制内容问题。
- [x] 1.5 用短命令探测 Windows 进程树、父先退子留管道、取消及后台持有能力；核对后代写入标记和前台返回时间。后台实跑另需当次授权，未获授权仅做模拟。本次 Goal 明确授权后台验证。`archive/2026-12-21-shell/probes/{tree,pipe}.json`：原生父先退后各 28 次写入，管道关闭后仍 24 次；后台句柄 39–55ms 返回。此项是基线复现，不是修复验收。

## 2. Bash 时限、跨角色与真实停止

- [x] 2.1 建立共享分类和秒制策略；表驱动测试覆盖 30/60、120/600、600/3600，显式小数、120000、非法值、剩余预算、纯查询管道与混合命令。首轮 74 项后复核纠正混合链分类，`test/shell-policy.test.ts:127–170` 混合搜索/构建、部署及未知操作均走普通时限，纯构建与测试组合仍属构建。定向 144/144 零重试通过。
- [x] 2.2 接通主会话 AI Bash；真实 Pi 验证 cwd、引号、Shell 配置、退出码、输出截断、短时限和用户手动入口不变，超限提示可见。`test/shell-execution-tool.test.ts:22–96`、`archive/2026-12-21-shell/gate/npmtest-round2run.20261221-182118.log`：120000→600 秒、退出 7、8 万字符完整文件、手动入口及 reload；隔离 Pi SDK 本地 provider 0.7 秒限时主/子分别 0.709/0.712 秒并保留 partial-prefix。
- [x] 2.3 接通最终获准的 Worker 与独立时长定时器；验证无事件也会到期，扩展开关、拒绝列表、Plan Mode、严格范围、reader 和只读探索不新增工具。`test/shell-execution-worker.test.ts:32–58`、`test/messaging-runner.test.ts`、`archive/2026-12-21-shell/offline/results.json` 的 stage4-p02、scoped-rpc 与 workers-rpc 及 stage4-search 源码双引擎；无扩展 Worker 实调 0.7s 限时。
- [x] 2.4 实现取消、超时、退出竞争的幂等清理；测静默、刷屏、启动失败、父先退、并发隔离与迟到事件，截止后 2 秒内结束等待，未知停写保留保护。`test/shell-execution.test.ts:19–76`、`test/shell-execution-uncertain.test.ts`。第三轮全套暴露固定 950ms 取消早于父退出；改以父退出、输出及已写入为触发条件，保留硬截止，连续三轮零重试 5/5。

## 3. 同名 grep / find 的性能和正确性

- [x] 3.1 分离授权遍历和匹配，比较受控批量与复用 Worker；用进程跟踪确认不逐文件或逐目录启动，拒绝目标零正文读取。`archive/2026-12-21-shell/bench/results/permission-newdist.json`：安全、允许、拒绝各 1 个搜索进程，正文读操作 7/2/0，外部允许与拒绝各询问 1 次；`stage4-search` 源码双引擎通过。
- [x] 3.2 补全批次边界、精确行号、上下文、Unicode、巨行、字面量及正则；与已知答案及原版完整结果对照，无 rg 和不支持表达式不能伪报无命中。`test/search-bounded.test.ts:25–79`，`tests/forge-tools-search.test.ts`、导入图合计 38/38；`stress-missing-rg*-candidate2.json` 验证 JS 回退。共享流不能保证未转义正则 `\A`/`\z` 的逐文件语义，显式拒绝并已写入 README。
- [x] 3.3 统一主子搜索预算及停止信号，覆盖排队和授权等待；超时或取消后不新增读、授权、进程、遗留定时器或积压槽位。`src/agent-runner.ts:956–976` 取剩余预算与 30s 的较小值，`src/forge/tools/index.ts:107–130` 停止与释放；`test/search-bounded.test.ts:110–137` 排队超时、迟到批准、后续请求及 `tests/forge-tools-search.test.ts:131` 授权中取消。
- [x] 3.4 按唯一命中/文件数量与字节停止，输出部分标记和原因；测恰好 N、N+1、重复别名、默认 100、上限 5000、256 KiB 及无命中，不以全扫后截断过关。`test/search-bounded.test.ts:43–82` 与 `tests/forge-tools-search.test.ts` 两组合计 32 项通过；密集取 5 读取 ≤16，find 枚举 ≤32、正文 0，双正文分别核算字节。
- [x] 3.5 回归隐藏、链接环、联接、授权撤销、路径替换、嵌套与全局忽略文件；复跑 `tests/offline/stage4-search.mjs` 对应真实安装链路并核对权限记录。`archive/2026-12-21-shell/offline/stage4-search-candidate.pass.stdout.log`：隔离 pi install 候选 4，唯一入口 candidate/dist/index.js；两引擎各确认 2 次、拒绝不泄漏、去重 1、外联 0。配置前后摘要一致。首轮驱动误将 builtin:llama.cpp 算作文件入口，改为只核对真实扩展路径。

## 4. Bash 搜索增强与反馈

- [x] 4.1 按实际工具表提供区分内容/文件名的描述及窄范围指引；捕获主子会话的工具声明，确认未推荐禁用工具、未干扰角色目录或改写网络请求。`archive/2026-12-21-shell/rpc/{rpc,worker}-result.json` 候选 4 的 declarations 核对主子 bash、grep、find 全文；按角色分开采集，Plan Mode blocked=true/ran=false，两份 realInference/outboundAttempts 均 0。
- [x] 4.2 为兼容递归查找实现实际加速，记录命中后端；在同机万文件样本预热后 10 次对比原 grep，受支持类别至少一类中位耗时降低 30%，语义对照通过。`archive/2026-12-21-shell/accel/speed-probe-tenk-final-design.json`：仅 grep -raFqsU 字节存在性查询，含规划成本，无命中 5748.1→1837.2ms，靠后 5148.7→374.4ms，首文件 76.1→186.7ms（变慢）；三组退出码、stdout、stderr 相同。
- [x] 4.3 对引号、目录空格、中文、隐藏、忽略、二进制、错误码、别名、管道、脚本、重定向、后端缺失及独立开关逐项差分验证；不兼容原样执行且仅一次。`tests/offline/bash-accel-diff.mjs` 复跑 92/92，`test/shell-accelerate.test.ts` 120 项。候选 5 同内容根 dist 的 boundedBash 实调 `grep -raFqsU -- shellPolicy src`：PI_FORGE_SEARCH_ENABLED=1/0 分别 accelerated/shell，均 exit 0、30s 期限。
- [x] 4.4 统一超时、取消、未确认停止和已完成的文本与结构化结果；断言已有输出不丢、范围和建议准确，无自动延时、重试、推理或后台化。`test/shell-execution-tool.test.ts:38–77` 定向 13/13，真实 grep 超时/取消均保留首条输出、启动计数 1。`src/forge/shell/tool.ts:152–164` 只声明启动目录，搜索中断 complete=false，正常结束 complete=null，不推断遍历完整。

## 5. 经当次批准的后台构建与测试

- [x] 5.1 区分后台意图与真实用户确认，提供启动前私有预览和到期处理；模拟拒绝、无 UI、伪造、迟到、环境改变、跨角色与跨会话重放，启动数均为零。`test/shell-background.test.ts:213–392`、`test/shell-execution-admission.test.ts`：独立启动准入复核完整命令，混合命令不弹窗。
- [x] 5.2 复核权限、容量、预算与冲突，原子消费单次批准并持有实际进程；竞态测试断言同一调用至多一次启动、无隐式回落、真实任务 ID 可查询且未冒充完成。`test/shell-background-admission.test.ts:129–350` 真实 manager/ledger 7 项，`test/shell-background.test.ts:393–514` 启动回执及失败测试。真实终端验证另列 6.6。
- [x] 5.3 接入运行管理的查看、输出摘要、停止和一次性通知；模拟正常退出、撤权、父取消、超时、断线、重连和重载，核对无盲杀、重复通知、自动唤醒和过早释放。`test/shell-background.test.ts:463–697`、`test/shell-background-ui.test.ts:177,265`；后台三套共 31 项通过。

## 6. 进度、真实宿主与整版验收

- [x] 6.1 增加中英文慢调用状态与撤下，按项目/会话/尝试/调用隔离；假时钟验证静默刷新、快调用不闪烁、并发不串账、无泄密、无额外历史或模型请求。`src/forge/shell/progress.ts`、`test/shell-progress.test.ts` 首轮定向 19/19，补双 Pi 同调用 ID 隔离、关闭搜索不显示虚假期限及明确取消操作后 21/21。真实 RPC/TUI 分列 6.2、6.5。
- [x] 6.2 `archive/2026-12-21-shell/` 下 `progress-rpc-silence/no-ui-results.json` 四腿 exit 0，`rpc/rpc-result.json` 运行 3 帧、清除 2 帧，`rpc/bg-runs-result.json` 实际导航，Worker TUI 顶栏和树同时显示，斜杠回归见候选 5 全套。 在真实 RPC 与无 UI 模式验证独立文字状态、无响应降级及终态；原 Worker 组件、顶栏、斜杠点名和 `/agents` 导航保持可用。
- [x] 6.3 最终 `archive/2026-12-21-shell/candidate5/{full,worker,package}.log`：typecheck/build 成功，根 dist 与候选 5 diff 无差异；171 文件 2749 通过、6 跳过；Worker 实调与根 dist 打包安装双腿通过，父退出后超时 3046ms、写入 22→22。dry-run 630 文件，无探针或凭据文件。运行 `npm run typecheck`、`npm run build`、`npm test` 和相关离线执行/权限/工作流回归；记录首次失败、重试与修复，确认打包内容无探针或敏感数据。`archive/2026-12-21-shell/gate/` 前三轮失败数 20/15/6；`npmtest-round4.20261221-183323.log` 使用 `--maxWorkers=2`，171 文件 2614 通过、0 失败、6 项 Windows 文件符号链接 EPERM 条件跳过，未改阈值。Node 119/119、工作流 53/53；`offline/results.json` 九条最终通过，stage3 两次失败另存。候选 4 构建独立于根 dist，已由候选 5 复验。
- [x] 6.4 按设计第 6 节实测两组小样本、万文件完整/早停、十万文件压力、无 rg、并发和慢盘；保留逐次耗时、P95、进程数、读取数和返回正确性，不以平均值掩盖超时。`archive/2026-12-21-shell/bench/results/`：small-candidate2 中位/P95 为 248/252、95.5/99ms；large-candidate2 有效树完整 6486/6773/6969ms 各检查 10000、跳过 0，密集取 5 读 52，find 枚举 79、正文 0。混合异常样本首次 partial 另存。`stress-*-candidate2.json` 十万文件无命中工具 30005ms 明示超时（含宿主启动退出 38855ms），密集 169ms，无 rg 走 JS 0 搜索进程，慢盘 2354ms，并发 172/174ms；`permission-candidate2.json` 拒绝目标正文读取 0。压力驱动原外层 35s 判定失败已保留，修订后分别检查工具与宿主总耗时；产品 30s 期限不变。非正式发布包结果。
- [x] 6.5 真实终端截图见会话。`archive/2026-12-21-shell/rpc/interactive-*`：候选 5 WORKER_BUILD 192148 实产 build-ok.txt，PROGRESS_ZH 192215 静默中文、Esc 后 30.212s cancelled，写入 276→276，状态撤下；192518 SHORT_TIMEOUT 1.019s、GREP 0.187s 命中中文路径（-I 排除二进制，脚本末句“四处”不作断言）；192317 英文后台进度。首轮启动失败为测试网络防护误拦本机监听，限定交互模式 IPv4 回环字面量后重跑。使用隔离 HOME、真实 Windows Terminal + Pi 主子会话和本地确定性 provider 验证 Bash 限时、搜索、用户取消、后代停写、双语进度与正常构建；提供截图和进程证据，区分脚本与人工体验。
- [ ] 6.6 在获得用户当次授权的隔离终端实测后台启动、查询、停止、自然完成及拒绝；计数文件确认通过仅一次、拒绝零次，前台可继续操作，通知不触发额外模型调用。候选 4 实机 `archive/2026-12-21-shell/rpc/interactive-BG_BUILD_*`：190108 选择 No 后零文件，190158 选择 Yes 后 START/DONE 各一次，运行中前台已恢复；190245 正常完成并显示完成通知，三场每场 provider 记录 2 次。190420 长任务尝试进入 /agents 时桌面工具无法核实焦点，回车未发送，当轮查询与手动停止未验收。候选 5 `rpc/bg-runs-result.json` 真实 Pi RPC 菜单查看、停止、重查 stopped，TICK 10→10→10，无自然 DONE，完成通知 1，模型请求 2→2。D6：Windows Terminal 的按键导航仍缺实测（焦点核验失败），官方安装重启后从 /agents → Runs → Background commands → Stop task 补测；RPC 不冒充 TUI。
- [x] 6.7 七项证据见 2.1–2.4、3.1–3.5、4.1–4.4、5.1–5.3、6.1–6.6。README 0.5.0 已核对，严格校验 7/7，并行 add-contextual-slash-menu 保留。 更新 README 与版本说明，列明各秒数、早停、兼容降级、后台确认、回退与未确认停止处理；按七项逐一对账，运行 `openspec validate --all --strict`，核查在途变更。未通过的核心项阻塞交付，缺证据按 D6 记录。
- [ ] 6.8 本次 Goal 已授权发布及安装。0.5.0 发布包 SHA-256 507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef 与候选 5 验证物一致；npm latest=0.5.0，shasum 52b95fce7aa30253859df352ec607aafe0e6a273。0.4.0 已改名隔离至 ~/.pi/agent/forge-backup-1797852891862/；pi install 后单源、384 个 dist 文件一致，settings 仅版本变化。`archive/2026-12-21-shell/release/installed-{rpc,bg}.log` 安装副本隔离重启通过，取消 30ms，停写 3→3→3、后台停止 9→9→9，完成通知 1 次。待用户重启实测含 6.6 的终端导航。仅在另获发版授权后核对 npm 包、发布凭据回执与官方安装版本，重启复测代表场景并由用户确认；归档、提交、推送分别等明示，不把本次计划当成授权。
