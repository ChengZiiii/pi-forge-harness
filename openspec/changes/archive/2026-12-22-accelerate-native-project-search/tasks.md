## 1. 真实基准与选择

- [x] 1.1 核实前两项与已发布 0.5.0 基线，冻结 179 TS、427/8643 替代样本、500/万/十万树，记录生成器、已知答案、机器及工具版本。
  - 2026-12-22：openspec instructions apply 核实 pi-forge-release、ready。第一项 7d78b34、第二项到 638b4bd；cafab03 记录用户批准仅终端实机后移至发布前。sha256sum ../pi-forge/archive/2026-12-21-shell/release/pi-forge-harness-0.5.0.tgz = 507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef。第二项 dist 快照只用于回归定位，不作正式性能基线。
- [x] 1.2 先比较直接递归、受控批量、授权流和 find 原生候选；验证实际开文件行为、取消成本和同语义差分，记录采用和拒绝理由。
- [x] 1.3 固定无 glob、全匹配、窄 glob、显式链接根和返回文案首败，对照权限请求与真实文件访问。
  - archive/2026-12-22-search/semantics/{evidence.json,first-failure-candidate-638b4bd.log}：冻结候选 dist 运行 vitest run test/native-project-semantics.test.ts --retry=0，7 败 2 过。全匹配与窄 glob 均打开本应忽略的文件且漏元数据询问；grep/find 显式根及父段 junction 未拒绝；二进制无命中文案不清。无 glob 与部分结果对照通过。提交的测试已恢复默认源码入口。

## 2. 搜索与执行

- [x] 2.1 实现同名受控快速路径与可撤销降级，真实主子会话捕获后端、有效工具、缺失后端和接管关闭时行为。
- [x] 2.2 统一忽略与 glob 交集，测嵌套仓库、隐藏、否定、外部配置及四种权限模式，无重复同用途元数据审批。
  - walk/probe-before.json、probe-after.json、tests.log：vitest run test/{search-walk-semantics,native-project-semantics,search-bounded,permission-policy}.test.ts 60/60，含原 7 项首败；grep 的 include 不再绕开本地和全局忽略，find 不新增 Git 读取。
- [x] 2.3 处理链接根、父路径、junction、硬链接、环和读前替换，跟踪进程与文件访问证明拒绝目标零正文读取，不能只监控 JS。
  - 显式根在授权前检查原始段（含 missing/../link/sub、link/../local）及真实路径；walk/tests.log 覆盖读前替换、环和两种硬链接创建顺序。进程与实际访问另验。
- [x] 2.4 验证两引擎的 Unicode、正则、上下文、行号、巨行、二进制、字节和数量上限；完整结果与已知答案一致，部分状态在文本、结构化与 Worker 一致。
  - 8e29082：二进制排除后改为合格文本无命中，保留旧前缀。coverage/test-search-coverage.log 双引擎覆盖与 bounded 26/26；独立 forge-tools-check 首轮 durationMs < 5000 失败，首轮 6080ms，coverage/check-retry.log 未改断言独立/整文件/整配置复跑分别 1035/1197/1064ms，整配置 21/21。实际 Pi Worker 另验。
- [x] 2.5 复测队列、授权等待、慢盘、无输出、取消、并发及下游背压，证明早停、无迟到读取、无遗留槽位与隐式重跑。
  - c09293f：framing/bench-session.json 实际 SearchSession 每批单回执耗时减 13.8%，分帧测试 8/8，含 >4MiB 背压及取消，非端到端倍率。
  - framing/probe-framing.json：每批16×1KiB，80批×8轮。按文件回执与按批回执中位 0.540/0.470ms，仅分帧局部探针；不是三方完整性能结果。
- [x] 2.6 对照 Windows 原生及 Forge 并发 1/2/4，落实可逆串行兼容与失败诊断，核对排队预算、启动标记、后台审批及已知错误复现状态。
  - bash/baseline-concurrency.json：Pi 原生与 Forge 分别并发1/2/4，各20轮，每侧20+40+80次调用均成功且启动标记唯一。未重现 add_item，不能据此判断原机根因。

## 3. 0.5.1 集成交付

- [x] 3.1 按 design 实跑三方基准，提交逐轮数据摘要、完整性、读数、中位/P95、原生倍率及硬门槛判定，异常首次失败单列。
- [x] 3.2 更新版本、锁文件、README 与迁移提示。完成 typecheck、build、全套回归、OpenSpec 严格校验、TUI/RPC 主子实测及权限回归，首败附修复。（typecheck/build 绿；npm test 190 文件 2981 passed（full2.log）；搜索基准 12/12 硬门槛 pass、0.5.0→0.6.0 中位耗时降 22.5%–60.3%（bench/results/formal2.json）；RPC 主子/权限回归并入 46/46 GATE（a3d750d）。）
- [x] 3.3 从干净检出打包检查内容，Pi 隔离安装重启、卸载并核实三项共同生效，保存 tgz 摘要及可回退提交；依执行总约定进入第四项，不停在进度汇报。

- 1.2：archive/2026-12-22-search/backends/evidence/results.json：拒绝外部目录时，直接递归探针仍读 42 字节，授权批量和句柄流均为 0。fd/rg 列举硬链接多报一项，故保留受控 find；grep 采用先授权再有限批量读句柄、仅 stdin 送 rg。密集取 5 批量开 24 文件，取消须等待在途 I/O；独占锁对照不能证明未尝试打开。
- 2.6：同归档 bash/probe-concurrency.mjs 和四份 concurrency JSON，正式 0.5.0、默认、startup、host 各含 Pi 原生与 Forge 并发 1/2/4 各 20 组。排除热身复核 1120 个唯一标记、退出均 0、未观察到 stderr。原机 add_item errno 1 未复现，注入验证不重放；vitest run test/shell-windows-serial.test.ts --retry=0 15/15，tsc --noEmit 复核通过。

- 1.1：archive/2026-12-22-search/bench/{environment.json,results/baseline.json,samples/*.manifest.json}；正式 0.5.0 校验通过，Pi 1.10.0、Node 24.14.0，Get-Partition C → Disk 1，Get-PhysicalDisk 1 = WD Blue SN580 1TB SSD。种子 20261222，179 TS 快照及合成 427/8643（739/258 命中）、500/10000/100000 × 1024 字节，清单含已知答案摘要。
- 首次隔离预演：4087236 干净检出 npm ci --offline --ignore-scripts、build、tests/offline/package.mjs 安装/重启/移除通过；尚不含加速实现，不作为最终包。线程异步读预览 10000 文件 8562ms vs 回退 8794ms，未达标；同步线程 6545ms，定位路径重复打开。单独探测 CRT fd 转换进程退出 127，弃用；3311728 使用 CreateFileW 同句柄前后校验，test/search-win-read.test.ts 通过，原生独立探针 500 暖 172ms、万 2674ms、十万 23859ms，均扫描完整，非正式 Pi 基准。

- 2.1/2.4：9087ee5，tests/offline/stage4-search.mjs --scope-matrix，rpc/with-worker-details.json：按回环 provider 调用编号核对主子实际 metadata，100 文件主子均 2490 字节；默认和无 rg 均 windows-native，后者 builtin-js；关闭加速为 disabled；关闭接管为宿主工具。首次发现回退路径误计 0 字节已修正。二进制、无命中、部分结果、glob、junction 主子同义。main/{standard,session,readOnly,yolo,disconnect}.json 两引擎批准 23 字节、拒绝和断线 0、无外联。
- 首轮全量 full-first.log：2929 过/3 失败/6 跳过；新增 fast 测试夹具目录、结果字段、超大文件 partial 预期与错误消息修正后，主控 fast-main.log 15/15；node --test tests/*.test.mjs 119/119，openspec validate --all --strict 9/9。正式全量另记。

- 9087ee5：独立 pi-forge-check051 从干净检出构建，clean-regression.log 187 文件 2933 passed / 6 skipped（--retry=0），Pi install → 重启 → remove → 重启可见入口数 3/3/0，零外联。tgz SHA256 860de47ca14fbab24d937a7ccac4baad347adf6cb16956709b84ee36356e75de，648 项中 402 个 dist 与构建逐字节相同。独立树快照测试重写 LF，git diff 无内容变化且与正式树逐字节一致，固定快照 LF。

- 2.3/2.5：guard/verify.mjs 指向 packed-oU1ga9/package/dist/forge/tools/index.js，guard/results-packed.json 138/138，默认与关闭加速均过；含独占锁正反对照、junction、硬链接、rg 参数和 stdin、无输出、排队、取消、迟到授权、密集早停、故障不重放、工作线程读取探针自检。配合 search-session-batch 大流背压与 search-win-read 真实文件替换。非系统全盘审计，不推断从未尝试打开。
- 3.3 包复验：packed-{resume,dispatch,settings}.out，受管恢复/可信扩展派遣/四模式切换和清除，零真实推理。stage4-search.mjs --scope-matrix --scope-install 从官方安装源加载并移除四次，installed2.json 四格主子均过，外部拒绝目标访问 0。首次 installed-matrix.err 为 Pi 存相对路径而夹具误要求绝对路径，改为从 agent 设置目录解析并精确对照。

- 2f5a8d8 干净检出 tests/offline/package.mjs 指定 PI_FORGE_ROLLBACK_TGZ、PI_FORGE_ROLLBACK_VERSION=0.5.0、PI_FORGE_ROLLBACK_SHA256=507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef；rollback.json 复包 SHA256 与 9087ee5 一致，安装/重启/移除重启/回装正式 0.5.0/再次移除全过。
- 同一 tgz 在仓库外无 koffi 依赖时，--scope-install --scope-without-koffi 四格通过（without-koffi.json，主子 js 且明确 init-failed: koffi module not found）。bounded-package.mjs 可选依赖有/无两腿通过，optional/last-run.json。基准 selftest 26 项，含旧版十万超时不能掩盖其他轮次错误。

- 3.1：node tests/offline/native-project-bench.mjs bench --extension ../pi-forge-check051/dist/index.js --gate，bench/results/formal1.json 首轮 9/12；脚本 provider 8192 上下文导致 427/8643 多轮后缺工具调用，独立基准模型增加到 1M；Pi 并行 rg 的限五结果非固定顺序，保留 Forge 首五精确校验，原生逐行核实文件、内容、唯一性和命中规则。formal2.json 同版本仅重跑 grep-hits-739、grep-hits-258、grep-dense-limit-5 三组，全部通过。verified-rounds.json 保留原始摘要哈希、逐轮读数、首次错误和复算中位/P95。formal1 正文读数由 fastPathStats 与主线程探针记录，formal2 另有 Worker 句柄计数，直接 rg 不可知字段留空。独立 guard 实测补核。
- 一次预热后 10 轮：500 无/稀 214/203.5ms；万无/稀 2891.5/2780.5ms（旧 8145/7395.5ms），硬门槛通过；2×rg 目标未达，实际 2.403/2.437 倍，差 484.603/499.03ms。十万完整 27729/28742/27708ms（旧版三次均超时，非完整对照）。密集 5 项中位 79ms、48 文件，find 5 项正文 0、枚举 65；427 与 8643 为替代样本。

- 3.2：独立 forge-tools 21/21，workflows 53/53，OpenSpec strict 9/9。gate/runs/2026-12-21T17-08-55-537Z 首轮非桌面 42/46。stage2 首败 database is locked，夹具改为 Worker 请求后才轮询 SQLite，extra/stage2-recovery-3.out 一次派遣、重启零重复；独立快照缺 skills，完整检出 native-desktop-rpc-2.out 通过（技能发现和禁用检查，不是桌面实测）。G03 退出 1，G04 三格缺覆盖；正常退出等待与 stage2 同为 15 秒，仅用于 V8 写盘，不改产品期限，G03 -3 通过。额外八项首次 wake SDK 数量误设三次，按主会话加已断言的一名 Worker 核实，wake-2.out 通过。G04 -2 误传入口为过滤器，完成 0 不计，新增检查必须完成所选全部格。

- 3.2：extra/stage6-g04-3.out 无过滤 12/12，零外联，非桌面累计 46/46。Windows Terminal 中英文按 cafab03 后移至发布前，未勾选。
- 3.3：9087ee5 产品基线，独立检出 build + tests/offline/package.mjs，402 个 dist 一致。milestone/ 保留 0.5.1 tgz SHA256 860de47ca14fbab24d937a7ccac4baad347adf6cb16956709b84ee36356e75de。packed-resume.out、packed-dispatch.out、packed-settings.out、installed2.json、rollback.json 核实受管恢复、权限、搜索、隔离 Pi 安装重启移除与回装 0.5.0。
