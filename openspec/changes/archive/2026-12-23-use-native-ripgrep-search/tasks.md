## 1. 基线与分段

- [ ] 1.1 在同一数据上固定版本、参数、ignore 和集合摘要，探测 rg、0.5.0、0.6.0 与当前候选的扫描各阶段、后端和回退。
- [x] 1.2 准备真实 Skills 目录本地可复跑驱动，另建超长行、跨块、七个大 JSON、二进制、权限拒绝和异常树夹具，不收集用户正文。

## 2. 执行与反馈

- [x] 2.1 默认把普通授权路径直接交给 rg 搜索或枚举，删除 grep 预枚举、逐文件代读、stdin 分帧、回执及预取机制。调整 search-bounded、search-walk-semantics 等旧断言：普通并发替换按实际覆盖反馈，不强求替换窗口零读；验证明确拒绝零读、受限子范围、外链改指重验、跟随、ignore/glob 交集、去重、取消、早停及无 rg 回退。
- [x] 2.2 确认直接传路径的默认搜索不再因 8 MiB 跳过，验证超长行有界片段、内存和位置；统一文本首行与结构化覆盖、原因和计数。
- [x] 2.3 更新 stage4-search 的旧句柄读计数断言，实测默认与回退矩阵，联调主子工具与等价 Bash 搜索，保留禁用项及失败含义，更新 README 和基准说明。

## 3. 硬性验收

- [ ] 3.1 由默认工具入口实测，记录 rg 路径参数、宿主候选正文读取为零及回退原因；与同条件直接运行 rg、rg --files 对照，复测 500/万/十万树、密集早停与旧版，核对结果集、资源和原生 2 倍门槛；失败不改基准。
- [ ] 3.2 真实 Pi Web 在原目录或确认副本跑冷暖完整 grep/find，输出脱敏原始轮次、P95、中位比和覆盖差异；缺样本或未达标不得报通过。
- [x] 3.3 执行构建、类型检查、相关回归和严格校验，留档受控回退、停止与拒绝目标零读取证据。

### 2026-12-23 直接路径候选实测（隔离临时构建，非发版包）

- 1.2：`node tests/offline/native-skills-local.mjs` 合成目录试运行，rare / absent / markdown 各冷启动、预热及 10 轮摘要一致，非真实 Skills；`test/search-coverage.test.ts` 将七个 JSON 由不足 8 MiB 改为实际超过 8 MiB，另含 10 MiB 单行、跨块与二进制对照，受控路径明确跳过 8 个。
- 2.1：`test/search-session-batch.test.ts` 默认入口 500 文件 grep / find 各仅一个传根路径的 rg，宿主候选打开 0、工作线程读取 0，独立 rg 集合一致。`node tests/offline/search-matrix.mjs` 两引擎允许外链均读 23 字节、拒绝均读 0 字节；8 个定向 Vitest 文件 112 项通过（--retry 0）。
- 2.2：`node --max-old-space-size=96` 临时构建探针，16 MiB 单行尾命中字节偏移 16777216、展示 2003 字符、宿主正文读取 0、完整，Node RSS 起始 126232 KiB / 峰值 163556 KiB（不含 rg 子进程）。初测发现 Worker 不接受显式 max-old-space-size 参数，过滤后复测通过。
- 2.3：`node tests/offline/stage4-search.mjs --scope-matrix --scope-extension <temp>/pkg/dist/index.js` Pi 1.10.0 四格通过；default / fast-disabled 各 12 次路径 grep、stdin 0、未授权外部访问 0；no-rg 披露 ripgrep unavailable，takeover-off 回宿主。`node tests/offline/bash-accel-diff.mjs` pass=92 fail=0。
- 1.1 / 3.1 未验收：`native-project-bench.mjs smoke --samples tree-10000 --engines forge-new,rg-direct --runs 1 --warmup 0 --extension <temp>/pkg/dist/index.js` 单轮临时构建（后续另修显式二进制与 Worker 参数）：无命中 1210 / 1134.166 ms、稀疏 1212 / 1315.029 ms（40 条），均 scanned=10000、宿主候选读取 0、无回退；密集取 5 为 88 ms、rg trace 42 次搜索开始；find 取 5 为 62 ms、观察 5 条路径。缺 0.5.0 对照导致 smoke 总门未通过。需按 README 同包正式复测旧版、完整轮次和十万树。
- 3.2 / 3.3 未验收：本轮无确认的真实 Skills 目录及 Pi Web 数据；正式同包构建与全量回归由统一步骤执行，临时构建和模块测试不替代。

## 4. 历史证据（旧句柄方案已取代）

以下仅保存旧候选的实测和当时判断，不是现行任务、阻塞条件或验收结论。默认路径已改约，2.1–2.3、3.3 重开；旧基准不能替代新路径实测。

### 1.1 旧记录

- 实测（2026-12-23，W2）：`nativeBaselineProbe`（`tests/offline/native-project-bench-harness.mjs`）输出 `ripgrep 15.2.0 (rev e89fff89ac)`、原生 `--files`/framed `--json` 精确 argv、`.gitignore`+全局 `.gitconfig`/`ignore` 来源、0.5.0 基线摘要（`041cba87544ff299df278ccacbc9f1ea61c5336953bdc11301e37aee5ae8ac5b`，384 文件）、当前树路径/大小集合摘要（`a8b68b09ae11d6f0ed8df926d0a1822faed2012276e5dc9ed40fe661c6d1e488`，28007 文件），不采集正文；私有证据 `../archive/2026-12-22-pi-forge-search-private-01/w2-baseline-probe.json`。同口径四版本分阶段计时属 3.1，未复跑，故本项未勾。
- W2 补充核对（2026-12-23）：`tests/offline/native-project-bench.mjs` 新增 `baseline-probe-fixed-metadata`、`baseline-probe-missing-baseline-null` 自检，`selftest` exit 0 38/38；核对 `../archive/.../w2-baseline-probe.json`（rg 15.2.0、argv、ignore、集合摘要、0.5.0 摘要）与两份正式 JSON（22-21-17、22-40-34）的 `forge-0.5.0/native-pi/forge-new/rg-direct` 计时、native/fastPath、process/read/list 统计（0.6 对照为 candidate-with-koffi）。未完成：0.5.0/0.6.0/rg 逐阶段细分未存。

### 1.2 旧记录

- 实测（2026-12-23，W2）：`test/search-coverage.test.ts` 新增可复跑合成夹具：7 个 >8 MiB JSON、10 MiB 超长单行、跨 64 KiB 分块命中、首 8 KiB NUL 二进制、权限拒绝外链零正文读取、取消、受控回退；仅记录路径/大小集合摘要，不采集用户正文。真实 Skills 目录不可得（D6，见 3.2），本项未勾。
- W2 补充核对（2026-12-23）：合成夹具由 `test/search-coverage.test.ts`（超长行、跨块、7 个大 JSON、二进制、拒绝零读、取消）与 `test/search-walk-semantics.test.ts`（环、替换）覆盖；本轮前者加 `tests/forge-tools-search.test.ts` 共 130/130、walk 24/24 均 exit 0。未完成：本机无真实 Skills 目录且仓库无 Skills 可复跑驱动，仅合成夹具（未重试 3.2）；1.2 保持未勾（D6：提供真实 Skills 数据目录/可复跑驱动）。

### 2.1 旧记录

- 实测（2026-12-23，W2）：解除 fail-closed。`nativeGrep`（`src/forge/tools/search-native.ts`）先由 `rg --files` 零正文枚举，目录级 canonical 身份缓存+分批重验，逐文件 lstat 并经 `authorizedSearch` 的 ignore（含嵌套否定与目录剪枝）、glob、链接、硬链接去重与授权过滤；随后宿主 `open` 句柄 → fstat+路径 lstat 身份绑定 → 64 KiB 有界分块喂给单个 framed `rg --json` stdin 进程（有界帧流水线 WINDOW=8 并行回执与下一文件预取），rg 不再按路径打开正文。读后同句柄 fstat+路径 lstat 变更即报 `Search target changed`，失败时零行提交。链接/外部根/嵌套 git+全局 ignore 仍受控回退；无 rg 时 `fallbackReason: "ripgrep unavailable"`。定向 5 文件 78 tests、legacy `tests/forge-tools-search.test.ts` 15 tests 全绿（私有日志 `w2-directed-pipeline2.log`/`w2-legacy-after-perf.log`）。

### 2.2 旧记录

- 实测（2026-12-23，W2）：普通 `auto` grep 走 handle-bound streaming，无 8 MiB 文件上限；`test/search-coverage.test.ts` 验证 7 个 >8 MiB JSON 与 10 MiB 超长单行末尾稀有目标均 `complete: true, skipped: 0`，超长行有界 2000 字符预览与精确 submatch 字节区间；`builtin-js` 受控回退明确保留 `skippedReasons: {"file size limit": N}` 与 `partial:`，不伪装成功。定向套件 78 passed。

### 2.3 旧记录

- W2 补齐（2026-12-23）：README:38 增补 native ripgrep 候选行为、禁用开关、受控回退与基准驱动说明（含 `--gate` 与结果目录，明确候选门禁未关）；主子工具注册/执行/禁用开关/失败含义由 `tests/forge-tools-search.test.ts` 覆盖并通过（本轮搜索专项 130/130）；真 Pi RPC 主子工具专项矩阵 `node tests/offline/stage4-search.mjs --scope-matrix --scope-extension %TEMP%/w5-verify-20261223/candidate-714b5142/dist/index.js --scope-matrix-out %TEMP%/w2-scope-matrix-20261223.json` exit 0/ok=true：default、fast-disabled、no-rg、takeover-off 四模式，主子引擎一致（ripgrep/builtin-js，takeover-off 走宿主机），childRequests 8、confirms 0、outboundAttempts 0、outsideAccesses 0；同步矩阵对 native handle-bound 文本/读计数断言（测试侧，不改产品或门槛）。等价 Bash 搜索 `test/shell-accelerate.test.ts` 120/120、`node tests/offline/bash-accel-diff.mjs` pass=92 fail=0。1.1 未新增独立分阶段采样（可选；无四版本细分原始数据，不重跑 3.1）。

### 3.1 旧记录

- 2026-12-23 默认路径复核（现有 dist，非整包验收）：首次 Node 探针未隔离 HOME，默认搜索访问了用户 .gitconfig 和全局 git ignore，未输出其正文、未修改；复测以 `HOME="$PWD/src/forge/tools" USERPROFILE="$PWD/src/forge/tools" XDG_CONFIG_HOME="$PWD/src/forge/tools" GIT_CONFIG_NOSYSTEM=1 node --input-type=module` 内联调用 `runForgeSearch('grep',{pattern:'export interface NativeFileHandle'},root,'probe',async()=>{})`，root 指向上述工具目录，拦截 fs.promises.open 拒绝目录外打开并统计 FileHandle.read。external=0、native=true、complete、17 文件/17 次宿主正文读、0 skipped，和该目录 `rg -n -- 'export interface NativeFileHandle' .` 均仅命中 search-native.ts:19。此为默认引擎、允许回调的入口探针，非真实权限 E2E。
- `src/forge/tools/index.ts:260,139` 默认转 `nativeGrep`；普通目录的 `search-authorized.ts:36-38,388,530-535` 只提供操作许可和动态重验，不保证目录或文件身份稳定；外部目标另需 :156 授权，默认跟随遇链接 :466-470 走受控路径。Pi SDK `dist/core/tools/grep.js:104` 直接传路径；旧实现保留句柄读，未跑正式基准。
- 现有 smoke 证据（2026-12-22；原始文件保存在私有本地验收副本，不进公开仓库）：两个 500/10k smoke 集均为 `gate=false`，且正式 0.5.0 对照缺失；`use-native-10rounds-500-10k` 6 项中 4 项失败，`use-native-smoke-500-10k` 6 项中 5 项失败（含 dense first-five mismatch）。其它 100k/179-ts/427-8643/dense smoke 是单独 smoke 模式，不构成正式通过。10k 的候选/ripgrep 比值在已有报告中约 0.956–1.069，但 smoke 未执行设计要求的 baseline 对照；不得据此宣称 3.1 通过。
- 隐私处理：原始本机报告和 0.5.0 解包副本已完整复制到仓库外私有验收目录并逐文件校验（638 文件、6,444,879 字节；清单摘要 `51197da5bd82ba08d1555088cda4d54c8c7a0999fe10490e8cf2a97153dd80ad`）。报告含本机环境/路径/源码样本，旧版解包共 630 个文件；公开仓库不保留这些原件。候选结果还需由硬门禁修复后的驱动重新测量，不能把旧 smoke 当作正式验收证据。
- W2 根因修复复测（2026-12-23）：正式基准 `B\bench-root\...bench-2026-12-22T21-21-29-409Z.json` 本机不可得（无 B: 盘），以本机合成 10k 树经隔离 `probe-dist`（正式 `dist` 未重建）复现。修复前 `runForgeSearch` 10k no-hit 26,765ms（`read:10000`）；根因探针显示 30,001 次 `realpath` 合计 14,108ms、`stat` 20,001 次 1,692ms、`open` 10,000 次 3,941ms。改为目录 canonical 身份缓存+分批重验、文件级 lstat+fstat 身份绑定、有界帧流水线（WINDOW=8，open 预取、写读并行、close 异步）后：定向 5 文件 78 passed、legacy 15 passed、`npm run typecheck` exit 0；本机合成 10k no-hit 中位 4,764ms（2×rg 门槛 4,940ms 内、10s 内，但仍高于 0.5×0.5.0 的 4,008.5ms）、dense limit-5 中位 2,040ms（>2,000ms 门槛，读 10 文件）、500 树中位 440ms（rg 306+150=456ms 内）。均为隔离合成夹具，非正式 B: 基准复跑；正式基准需重建 `dist`（W2 白名单外，告 W5/主控）后重跑。
- 正式基准复测（2026-12-23，隔离目录 `%TEMP%/w5-verify-20261223`；options.extension 指向 `candidate-0610-koffi/dist/index.js`，其 `dist/forge/tools/search-native.js` sha256=`c68f86df796782f77ba0311bba06123881e6b04a9e383beaf718e6b218950a29`，与上报新候选 7ab9a80d 一致；结果 `bench-root/archive/2026-12-22-search/bench/results/bench-2026-12-22T22-21-17-808Z.json`）：500 no-hit 中位 359ms（rg+150=368.215 达标）、500 sparse 391ms>373.135（差 17.9ms）、10k no-hit 4971.5ms（2×rg=6874.8 达标，ratioTo050=0.485）、10k sparse 4641ms（2×rg=6355.9 达标，ratioTo050=0.499）、dense limit-5 1552ms、find-limit-5 71.5ms 均过；但四个完整扫描硬门禁因每轮 `NATIVE_HOST_BODY_READ:500/10000` 全部 `gate=false`（每轮宿主读 500/10000 正文）。结构性冲突：`tests/offline/native-project-bench.mjs:915-920` 仅在 rg 自读正文、宿主候选正文读为 0 时接受 `native:true`。旧方案与此条件冲突。
- W5 收尾核对（2026-12-23，候选 714b5142 与 0610 逐文件仅 `dist/forge/shell/tool.js` 不同，`search-native.js` 仍为 `c68f86df…`，搜索模块未变未重跑）：正式基准结论不变，3.1 维持未勾。

### 3.2 旧记录

- 阻塞（2026-12-22）：真实 Skills 数据目录在当前机器不可用；未执行真实 Pi Web UI 搜索，未以 synthetic tree 代替。数据目录与隔离复现步骤需由用户补充或在有该数据的机器上运行；缺少它时本项维持未通过。
- W5 收尾核对（2026-12-23）：真实 Skills 数据目录仍不可得，3.2 维持未勾（D6，补跑方式同上）。

### 3.3 旧记录

- 已有证据（2026-12-22）：build/typecheck 通过；focused 8 文件 94 tests、legacy `tests/forge-tools-search.test.ts` 15 tests、bench selftest 通过，日志在 `archive/2026-12-22-search/native-ripgrep/`。
- 阻塞：尚未执行全仓严格回归与完整 D6 归档；受控回退、取消/停止与拒绝目标零读取目前仅由 focused tests 覆盖。
- W2 复测（2026-12-23）：`npm run typecheck` 仍有 W5 共享前提的 4 个错误（`src/forge/workflows/index.ts:153,157`、`src/messaging/service.ts:229`），W2 两文件零错误；未重建 dist、未跑全仓回归。定向 5 文件 78 passed、`tests/forge-tools-search.test.ts` 15 passed（经隔离 vitest 配置，`node --test` 因 TS 源码 `.js` 导入与 vitest API 无法直接运行）。
- W2 根因修复后复测（2026-12-23）：`npm run typecheck` exit 0（前次 4 个共享错误已不在）；定向 5 文件 78 passed（`w2-directed-pipeline2.log`）、legacy 15 passed（`w2-legacy-after-perf.log`）；未重建 `dist`、未跑全仓回归与严格 openspec 校验。
- W5 收尾复核（2026-12-23）：外层 `npm run typecheck`/`npm run build` 通过；定向 5 个 search 测试文件 78/78 通过（含拒绝零读取/目录替换/早停），串行全量 Vitest 197/197 文件 3273 通过/8 跳过，`openspec validate --all --strict` 9/9；日志 `%USERPROFILE%/AppData\Local\Temp\w5-diag-20261223\reg-0605-search-targeted.log`、`reg-0605-serial.log`、`reg-0725-serial.log`。3.3 勾选（3.1 基准门禁与 3.2 真实 Skills 数据仍阻塞/未达，故 W2 3/8）。
- W8 独立证据补跑（2026-12-23，固定 `../pi-forge-release`，候选 ea169eec 验收旁证）：`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run test/search-walk-semantics.test.ts` 实测 24/24 passed；`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run test/shell-accelerate.test.ts` 实测 120/120 passed；`node tests/offline/bash-accel-diff.mjs` 实测 `pass=92 fail=0`、exit 0。日志：`%TEMP%/w5-verify-20261223/round-ea169eec/walk.log`、`bash-accel.log`、`bash-accel-diff.log`。未重跑被阻塞的 3.1 搜索基准。
- W9 收尾核对（2026-12-23，候选 0dc82c5e tgz SHA256 `0dc82c5e1a9ec04cdf64cee300a8460fca23502b6fb1b2e29bf54808329a9404`）：包内 `dist/forge/tools/search-native.js` 仍为 `c68f86df796782f77ba0311bba06123881e6b04a9e383beaf718e6b218950a29`、`dist/index.js` `f6587e30…`，W2 源码未变；TUI `w9-0dc82c5e-tools-perm` exit 0（tools-zh/en 各 47、perm-zh/en 各 63），Health 组失败见 W4 tasks。最新 0dc82c5e 串行全量回归 `reg-0835-serial.log` exit 1：197/198 文件、3284/3293 通过、1 失败/8 跳过，失败为 `test/spawn-latency-e2e-bench.test.ts:513` 12.57/11.34/12.02ms>10ms（单跑 `reg-0840-spawn-e2e-retest.log` 亦 1 失败，非 W2）；不得以旧包全绿替代，3.3 的 W2 构建/类型检查/搜索相关回归/strict 依据不变但不宣称最新全仓全绿。1.1/1.2/3.1/3.2 保持未勾（原因同上：缺分阶段原数据、真实 Skills 目录及驱动、正式门禁与规格冲突、真实 Pi Web Skills 数据）。


### 2026-12-23 同包隔离验收（未发布）

- npm pack SHA256 `5291b8267985d06e66996367fc4e453a1dc4aa3767cd6bad83af53fab9202f89`，空项目 npm install 本地 tgz；自动安装 koffi 3.5.1，包内 dist 422 文件逐一比对一致，入口 `./dist/index.js`。
- Pi 1.10.0 同安装 stage4-search --scope-matrix 四格通过；默认与关闭 fast 各 12 次路径调用、stdin 0，主子均 ripgrep；缺 rg、关闭接管均无 Forge 路径调用。四格外部越权探针和出网均 0。
- native-project-bench smoke（1 轮、无预热，非正式性能门）179-ts 快照、500、10000 文件共 9 项候选检查通过。以下毫秒按候选 / rg / 0.5.0 / 前一 0.6.0 候选 0dc82c5e 顺序：179-ts 无命中 117/96.57/249/296，find 全部 179 项 80/53.24/208/233，规范化条目摘要一致（原路径顺序不同）；500 文件稀疏 25 项 144/131.47/403/528；万文件无命中 1363/1577.58/6878/4255，稀疏 40 项 1497/1323.40/6393/4263。候选均 native、read=0、无回退，万文件密集限 5 用 167 ms、42 次开始；find 限 5 用 60 ms。旧 0.6.0 对照有 5 项宿主读正文告警，不归到新包。
- 1.1/3.1 不把前一候选当正式 0.6.0 基线；未做十万及正式多轮。3.2 缺真实 Skills、浏览器。3.3 上游全套有 shell-accelerate.test.ts:507 失败，本轮单例通过，未重跑全套。

### 2026-12-23 Web 联验续记（5291b8267985）

- 3.3 按相关回归记账：前述同包四格及独立拒绝/停止探针，协调端提供构建、类型检查成功，旧加速断言修订后常规与 GREP_OPTIONS=-i 各 120/120；本轮 shell-web-compat 13/13，两变更 strict 有效。仅改测试驱动，未改变产品或同包哈希。非全套复跑通过声明。
- Web 页面与 HTTP/SSE 本轮验证的是 Bash，不是 Skills 检索。仍缺真实 Skills 原目录或确认副本、正式多轮和十万树；上文仅单轮对照。
