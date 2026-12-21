# bash：Windows Pi 原生/Forge 并发基线 + 默认关闭的 Bash 串行兼容（task 2.6）

日期：2026-12-22（本地）。范围：只改 shell 专用源码（`src/forge/shell/`）与专项测试
（`test/shell-windows-serial.test.ts`）及本目录；共享文件、tasks、README、dist 未动；
无 Git 写、无构建（dist 未刷新）、无全局配置改动。

## 0. 基线验源（重要澄清）

- 本目录 `baseline-concurrency.json` 的 Forge 入口是**正式 0.5.0**：
  `archive/2026-12-21-permissions/workflow-check/b-official-0.5.0/unpacked/package/dist/forge/shell/tool.js`，
  sha256 `00da08023803ec15f84983d2ec64dc4a7321376d7a16c34d4c928039ed26bf33`
  （与当前仓库 `dist/forge/shell/tool.js` 一致；解包源 tgz
  `opencode_plugin_dev/pi-forge/archive/2026-12-21-shell/release/pi-forge-harness-0.5.0.tgz`
  实测 sha256 `507eedb6b4f2960d3fceb6de2d673cf809f121043699b479a5b7c2e9457bd7ef`，
  与 2026-12-21 记录的先验值一致，见该目录 FINDINGS.md §0）。
- **不是**正式版的两个候选严禁混称：`archive/2026-12-21-permissions/baseline/dist-e8194db`
  是第一项候选快照（`workflow-check/FINDINGS.md` 已鉴别）；本仓库
  `archive/2026-12-22-search/semantics/candidate-638b4bd-dist` 属另一任务候选工作。
  本基线两者都未使用。

## 1. 环境（四份 JSON `environment` 字段一致）

Node v24.14.0，win32 x64（10.0.26200），git 2.46.0.windows.1，
bash GNU 5.2.26(1)-release msys，MSYS=`MINGW64_NT-10.0-26200 ... 3.4.10-2e2ef940 Msys`，
Pi SDK `@earendil-works/pi-coding-agent` 1.10.0。

## 2. 并发基线与改造后对照（native/forge × c=1/2/4 × 20 组，另有每组 1 次热身不计入）

探针：本目录 `probe-concurrency.mjs`（唯一启动标记 `BASHSTART-…-uuid`；逐调用记录
exit code、合并输出、观察到的 stderr、标记恰好一次命中、错误；组级 wall/吞吐
median/p95）。全不重试。

| 数据文件 | Forge 入口 | env serial | sleep-ms | 结果（forge 侧） |
| --- | --- | --- | --- | --- |
| `baseline-concurrency.json` | 正式 0.5.0 dist | 无 | 0 | c1 20/20 wallMed 234.0ms 4.27/s；c2 40/40 280.4ms 7.13/s；c4 80/80 372.9ms 10.73/s |
| `concurrency-post-default-off-src-off.json` | src（改造后） | off | 0 | c1 202.1ms 4.92/s；c2 233.9ms 8.55/s；c4 281.1ms 14.23/s |
| `concurrency-post-serial-startup-src-startup.json` | src | startup | 0 | c1 202.1ms 4.95/s；c2 312.2ms 6.41/s；c4 515.3ms 7.76/s |
| `concurrency-post-serial-host-src-host.json` | src | host | 50 | c1 295.2ms 3.39/s；c2 599.9ms 3.34/s；c4 1279.4ms 3.13/s（≈单并发串行化生效） |

- 四份共 1120 次调用（native 560 / forge 560，不含热身）：全部 exit 0、
  0 失败、0 观察 stderr、标记恰好一次命中 1120/1120、无 degraded、无 launchFailure。
- 默认关闭（off）与正式 0.5.0 基线同形：并发吞吐随 c 上升（4.9→8.6→14.2/s），
  证明默认行为未被改动（可逆、默认关）。
- startup：队列计数随并发出现（140 次 forge 调用中 80 次排队，排队等待
  median 160.2ms / max 389.1ms），但命令生命期可重叠，吞吐仍高于 host。
- host：吞吐压平到 ≈3.1–3.4/s（=1/0.3s 命令时长+开销），排队等待
  median 464.2ms / max 1089.7ms，每调用 structuredContent 记录
  `serial: {mode, queueWaitMs}`。

## 3. 未复现 add_item errno 1

正式 0.5.0 基线 280 次 Forge 启动 + 改造后 3 轮 840 次全链真实 bash 启动中，
**没有任何一次**出现 `add_item errno 1`、非空 stderr 或启动失败。因此：
- 无活体复现 → 按约定用故障注入验证诊断与零重试（见 §4 测试）；
- **不宣称已解决根因**；原报障机器仍需按原路径复验。

## 4. 实现（可逆、默认关闭）

- 选项名最终定稿：`PI_FORGE_WINDOWS_BASH_SERIAL`，取值仅
  `startup`（仅串行 spawn+真实启动回执，命令随后并发）与
  `host`（每宿主进程同一时刻仅一个 shell 生命期；前台/后台/父子 worker 共用同一门）。
  **无 `full`/`all` 别名**（未识别值一律按 off）。非 win32 恒为 off。
- 新文件 `src/forge/shell/win-serial.ts`：每宿主进程 FIFO 门；等待计入调用者绝对
  deadline；取得槽后**再次**检查 abort/deadline（防事件循环抢跑），抢跑则释放槽、
  零 spawn；预取消/排队中取消零 spawn 且门可复用。
- `execution.ts`：取得槽→spawn；启动失败经 IPC 回传 code/syscall/errno
  （`process.ts`），进 `outcome.launchFailure`；**host 未确认停止不提前释放**
  （仅 500ms 轮询 `tree.empty()` 验证后释放，否则槽随 pending 占用保留）；
  **host 模式启动前强制可验证监督**（`requireTree || mode==="host"`；监督不可用时
  启动前即拒绝并说明"Host serial compatibility requires verified Windows process
  supervision; launch refused before starting."），普通成功命令不会导致永久排队。
- `tool.ts`：诊断仅在 Windows 侧生效——summary 附
  `Serial <mode> compatibility queued <N>ms.` 与
  `Windows Bash launch failed (spawn EPERM spawn errno 1): … No automatic retry; set PI_FORGE_WINDOWS_BASH_SERIAL=startup or host …`；
  structuredContent 仅在 Windows 且有值时加 `serial`/`launchFailure`（JSON 安全条件展开）。
  **POSIX 行为保持原样**：同步启动错误原样抛出（无 outcome 标注）、startup 失败不写
  launchFailure、summary/structuredContent 不含 Windows 字样与字段（专项测试覆盖）。
- 不变式保持：Job Object 与 degraded 语义、unconfirmed 占用（`hasUnconfirmedShell`）、
  每次请求的独立后台批准、绝不把 stderr 关键词当重试许可。

## 5. 验证证据

- 专项测试 `test/shell-windows-serial.test.ts`：15 通过（win32 13 + POSIX 2 守卫），
  覆盖：解析契约（无别名）、默认 off 保持并发、startup 仅启动段串行且生命期重叠、
  host 全生命期串行（前台 requireTree:false 也强制监督）、host 监督不可用启动前拒绝
  且门可复用、排队计入绝对 deadline（到点零 spawn）、预取消/排队取消零 spawn 且门复用、
  注入 `add_item errno 1`（code EPERM/syscall spawn/errno 1）诊断齐全且零自动重试、
  host 未确认停止扣槽至 `tree.empty()` 验证、工具 summary/structuredContent 诊断、
  POSIX 同步错误原样抛出且忽略 Windows 选项、POSIX 诊断无 Windows 字样/字段、
  stderr 关键词不触发重试、后台批准一次 + 批准后的启动失败零重放、
  后台任务与前台共用 host 槽（后台运行中前台排队，后台结束前台才 spawn）。
- 既有 shell 测试回归：8 文件 94 测试全绿（shell-execution / -tool / -uncertain /
  -admission / -worker、shell-background / -admission、shell-windows-serial），
  日志 `verification-shell-tests.log`（vitest --retry=0 运行）。
- 真实链路探针见 §2（即真实 bash 进程、真实 Job Object 监督链）。
- 类型检查：shell 范围 4 文件独立 tsc 通过（exit 0）。
  全仓 `tsc --noEmit` 当前有 **2 个与本任务无关的错误**：
  `src/forge/tools/search-fast.ts(310,360) Property 'seq' does not exist on type 'PoolTask'`——
  该文件 mtime 00:50:23（本任务 00:45:37 全仓 typecheck 尚通过之后）被并行任务修改，
  属共享区他人改动，不在本任务可写范围，未修；需该任务自行闭环。
- 改动文件 sha256（本任务）：
  `src/forge/shell/execution.ts` 6eb01573…、`process.ts` a82b5f77…、
  `tool.ts` febe992c…、`win-serial.ts` ab4e0196…、
  `test/shell-windows-serial.test.ts` e2aed19c…、`probe-concurrency.mjs` 68d24ae1…。
  dist 未重建（构建为禁区），接线时按源码构建。

## 6. 账目（D6）与限制

- 原报障机器的 add_item errno 1 未复现：需在该机原路径复验；本机验证仅覆盖
  "若再发生，诊断可见、不重放、可选串行兼容可用"。
- 全仓 typecheck 有他人共享区错误（见 §5），不阻塞本任务范围验收。
- `smoke.json` 为探针连通性自检（每组 1 调用），非计量数据，仅留档。
