## 1. 复现与基线

- [x] 1.1 在隔离数据用 A/B 会话记录同名、批准前后、删除重建及模板两次写盘的原版文件清单、字节和引用；区分实测与静态推断。
  - 原版 `node ./node_modules/vitest/vitest.mjs run test/preserve-workflow-file-identity.test.ts --retry=0 --no-color`：5 项红灯。`archive/2026-12-27-forge-review/preserve-workflow-file-identity/baseline.txt` 保存路径、字节及摘要。A 保存、B 异任务通过 LaunchService + SQLite 实际预留后注入 accepted：Crew 760→763、Swarm 733→736，均误列 B；重建 733→759 同路径；Goal 直接模拟批准字段变更产生两个 505 字节文件；模板库 1 条、模板失败后 JSON 1430 字节成功掩盖失败。非真实 Pi，未派外部请求。

## 2. 实现与针对性回归

- [x] 2.1 稳定 Goal 档案标识；验证批准、重新打开及完成只更新原档，新挂载和同名独立对象分离，旧版歧义双档均保留。
  - 专项测试 `test/preserve-workflow-file-identity.test.ts:55,149,223`：注册命令实测自动唤醒 0/1，草稿无凭据，批准不换档；开启时暂停、恢复、contains 检查核实完成，另验重新接管账本、重挂、跨会话同名和旧双档字节。
- [x] 2.2 区分目标占用与明确来源；用 Crew、Swarm 同名异内容和真实重绑、改版对照进度、历史摘要及引用保护。
  - 专项测试 :82,132,149：Crew/Swarm 分别经 LaunchService 决定和真实 SQLite admit；注入 accepted 后明确 definitionRevision=1 的重绑显示 1/1，同名独立任务不改旧档且释放占用后可移除。修订后旧进度隔离，旧引用继续保护，缺来源标未知；不代表已执行 Pi Worker。
- [x] 2.3 隔离移除后重建和原对象修订；断言保留文件字节不变，版本递增、旧确认失效，外改、缺索引和重启不误覆盖。
  - 专项测试 :97：A 移除、B 同名 v2、修订 v3 原路径，原 v1 SHA-256 不变，旧确认拒绝；SQLite 重开重导出为空，人工改写、删除与空索引版本不符均不覆盖。
- [x] 2.4 按保存操作汇集逐项回执；对模板与定义分别注入单侧写盘失败并核实命令和 UI 真实路径、独立恢复及重存幂等。
  - 收尾重开项已复验：`test/project-workflow-summary.test.ts:19–64` 仅阻断已有 workflow.md 的 rename；新 JSON 已提交，SQLite 重开后旧摘要未动可补写，外改保留并报错、还原后可补写，索引写入中断可恢复；重存 mtime 不变，成功后外部回滚旧摘要仍拒绝。`node ./node_modules/vitest/vitest.mjs run test/project-workflow-summary.test.ts --retry=0 --no-color` 修前 2 失败、1 通过；修后同命令增加 `test/preserve-workflow-file-identity.test.ts`，2 文件 24/24。证据 `archive/2026-12-27-forge-review/summary-recovery/{red,green}.txt`。仅源码定向，未构建或跑宿主，统一验收见 3.2。
  - 专项测试 :161,189：实际文件占位分别阻断模板、定义、摘要，注册命令和 RPC 预览动作（模拟宿主选择与通知）逐项回执，清障重存同版，成功文件 mtime 不变、库记录仍 1；尚非真实 Pi。

复核 D1–D5（隔离 SQLite、文件及模拟宿主，非 Pi）：`node ./node_modules/vitest/vitest.mjs run test/preserve-workflow-file-identity.test.ts -t 'D[1-5]' --retry=0 --no-color` 修复前 6/6 失败。修复后专项包含以下 7 个新增用例：

- 2.1 D5 :357 使用真实 workflow_id，删除夹具中的 goal-file 映射并重开，模拟批准和完成；原两份 SHA-256 均保留，当前写入独立档。先前 :152 仅证明另一对象不误写。
- 2.2 D4 :335 同对象改启动其他目标，重开后原定义保留 B、accepted 1/1 和引用保护；修订后不串版。
- 2.3 D1 :262 空库同定义同版 Crew/Swarm 拒绝接管已有进度，保留旧档字节。
- 2.4 D2 :279 模板或定义失败 → 同名新版本成功 → 重开补存旧版，新版 JSON、摘要内容与 mtime 不变；D3 :308 注册 `/workflow files use personal` 实测模板路径阻断、库成功、错误路径和重试，清障后仍一条库记录。

共享路径联调（2.4）：`node node_modules/vitest/vitest.mjs run --retry=0 test/preserve-workflow-file-identity.test.ts -t D3 --no-color` 修前直接导入缺 files、损坏个人模板阻断列表，修后 1/1。改用 `-t "command and RPC"` 修前 2 例均因保存和派生将回执混入版本而与 view 不同，修后 2/2；保留顶层 ledger、files。六项定向联调 13 文件 207/207，类型检查通过，非 Pi 宿主。

## 3. 真实链路与收尾

- [x] 3.1 真实 Pi 双会话跨重启验证创建、移除、重建、进度和恢复；在空数据环境仅用项目文件重读，对照原档字节、关联身份及无授权转移。
  - 复验 `archive/2026-12-27-forge-review/host-1-2/`：`commands.sh:1,8–9` 指定仓库 Pi/SDK 1.10.0，project RPC、TUI 首跑均退出 0；RPC 3 次确认、TUI 两次 Yes，各 2 次本地脚本 Worker 请求。`before.sha256` 与 `after.sha256` 一致，project-workflow-files.js SHA256 `2399912ce7b20b23bc320e25fa0efc9bb5b7a6c2c8ed3eb36660cfbe71188556`。此宿主场景未注入摘要 rename 故障。
  - 当前构建复验：`archive/2026-12-27-forge-review/host-recheck-02/commands.sh:1,8–9`，仓库 Pi/SDK 1.10.0，project RPC 与管道 TUI 各退出 0；RPC 3 次确认，TUI 两次 Yes，各 2 次本地 Worker 请求。见同目录 `project-rpc.txt:3`、`project-tui.txt:3`、`status.txt:7–8`；项目文件模块 SHA-256 前后一致（`before.sha256:6`、`after.txt:6`）。
  - `archive/2026-12-27-forge-review/preserve-workflow-file-identity/project-host-e2e.md` 留存构建哈希和命令。默认宿主 1.12.0 版本门失败；指定仓库 Pi/SDK 1.10.0 后 RPC、TUI `--scenario=project` 均退出 0。RPC：A 移除 v1、B 异路径 v2 且旧确认拒绝、重绑 cross-swarm v1、C 重开 accepted 1，迁移两档保持原文；空 Forge 库读回 [1,2] 与 cross，缺执行决定、四表为空。TUI：真实 Pi 管道终端（非窗口）两次 Yes，重绑后重开摘要一致。每腿本地 Worker 请求 2 次，无外部请求。
- [x] 3.2 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。
  - 宿主验证轮：上述证据所列 typecheck、9 文件 118/118、Node 9/9、变更 strict 通过，驱动自行清理；按分工只读 dist，统一构建结果待集成人核对补记。
  - 本轮 `npm run typecheck`、`openspec validate preserve-workflow-file-identity --strict`、两驱动 node --check 通过；定向 Vitest --retry=0 共 9 文件 111/111，`node --test tests/project-workflow-files.test.mjs` 9/9。测试夹具自动清理，未构建、未跑全量及宿主；待统一联调。
  - 复核后同组 9 文件 Vitest --retry=0 118/118（含专项 21），项目文件 node --test 9/9、typecheck、两驱动语法、变更 strict、定向 git diff --check 通过；未替代统一构建及真实 Pi。

## 收尾核查（2026-12-27）

已重开 2.4。隔离数据调用 `dist/forge/workflows/project-workflow-files.js` 的 `saveProjectWorkflowFile`：先正常保存，再修改 progress，仅对 workflow.md 的 rename 注入一次失败；恢复后原版重试仍报 `externally edited; inspect and merge`，旧摘要字节未动、新 JSON 已提交。`src/forge/workflows/project-workflow-files.ts:224–236` 失败后索引混存新 content 与旧 summary。现有 `test/preserve-workflow-file-identity.test.ts:164–188` 未覆盖此变体。保留项目双会话通过证据，待修复后复验有旧摘要及真实外改两支。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- 摘要恢复 2.4 以 summary-recovery/green.txt:10 的 24 例通过为准；host-1-2/status.txt:7–8 项目 RPC、TUI 均退出 0，未在真实 Pi 注入摘要重命名故障。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
