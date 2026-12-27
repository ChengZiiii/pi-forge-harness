## 1. 复现与基线

- [x] 1.1 用原版四模块、迁移样例及会话来源分别探测工具可见说明、两类错误、文字验收和完整预览；记录真实输入层、返回值与四条路径差异。
  - `FORGE_DRAFT_PROBE=1 node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts --no-color --reporter=verbose --disableConsoleIntercept`：注册工具与内存准备探针，无派工。外层 session draft 内两串 JSON，四模块 19/14，迁移 7/5；chat、空 final 各仅 invalid value，report 仍通过；childLedger 分别声明 slow/fast/repair/last.txt，完整预览 0/4，仅见 delivery.md。见 `archive/2026-12-27-forge-review/improve-dynamic-draft-feedback/baseline.json`。

## 2. 实现与针对性回归

- [x] 2.1 对齐命令、直达或 deferred 工具与 Skill；完整 session 示例通过正式解析，对照测试四种来源、分层编码、试算及 final 各类诊断。
  - `node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-guide.test.ts test/dynamic-program.test.ts test/dynamic-local-steps.test.ts test/typed-workflow-authoring.test.ts --retry=0 --no-color`：5 文件 44 通过；直达与 deferred 同说明，完整 session 样例 2 步 2 次，试算 local.checkResult 计 1 次本地预算，非派工。
  - 指南复验（2026-12-27）：`node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-guide.test.ts test/dynamic-draft-focus.test.ts test/agent-catalog.test.ts --retry=0 --no-color` 4 文件 80 通过，含按已载入目录选择角色及并行汇合示例。`src` 无比 `archive/2026-12-27-forge-review/integration-close/build.log` 更新的 TS；复验前后 dist JS 清单 SHA-256 均为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`，与前轮一致，本轮不重复四套全量。
  - `PI_CMD` 指向仓库 `node_modules/.bin/pi.cmd`，`node archive/2026-12-27-forge-review/improve-dynamic-draft-feedback/host-gate.mjs` 分别接 `rpc zh`、`tui zh 48`，Pi/SDK 1.10.0 加载 `dist/index.js`，均退出 0；脚本请求 9/11，missingChecks、corrected、schemaRefusalNoPreview 均真，48×24 editing 真，attempts/network 均 0。另在隔离无模型环境 `pi --print --offline --no-session --approve --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --extension <仓库>/dist/index.js '/dynamic status'`：stderr 为 `Warning: No models available.` 登录提示及 `[]`，stdout 空、网络 0。首测误断言退出 1，实际两次均为 0，按警告与空列表复核通过。沙箱已清，`openspec validate --all --strict` 20/20。离线证据不替代 3.2。
- [x] 2.2 明确检查入口、receipt 和产物条件；覆盖缺文件、未引用的无效检查、无生产者、动态模块、合法空依赖及变化产物，断言不会静默降级。
  - `node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-launch.test.ts test/workflow-entry-actions.test.ts test/dynamic-check.test.ts test/dynamic-recovery.test.ts test/dynamic-fences.test.ts --no-color --retry=0`：6 文件 45 通过；空依赖可用，未用入口缺失和内联参数定位到检查，模块产物保留未知，缺失或变化可定位到键和文件。旧启动与编辑夹具使用有效 receipt，原文字反例另断言拒绝。
- [x] 2.3 区分 review、handoff、实际交接及过期；核对线性输出修订可接续、改映射与循环的真实诊断、旧授权与预算不变。
  - `node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-revision-entry.test.ts test/dynamic-fill-successor.test.ts test/dynamic-control.test.ts test/forge-boundary-6.test.ts --retry=0 --no-color`：5 文件 26 通过。迁移线性失败仅修输出可 handoff，沿用已扣预算；改输入、map、repeat 仅 review，相同评审摘要不能继续，原代次变化报 stale。实际 Pi continued 留联调。
- [x] 2.4 让完整预览、确认与差异反映静态、模块和回退范围；将四模块显示与真实派发声明逐条比对，确认不扩大占用。
  - `node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/workflow-preview.test.ts test/dynamic-dispatch.test.ts --retry=0 --no-color`：3 文件 27 通过。inspect/patch 各四映射逐个比对 childLedger 单文件 write，准备 claims 仍空；固定交付、根独占、长路径映射前后差异均可读。
- [x] 2.5 按当轮尝试、有效引用和编辑状态决定自动预览；验证先败后成、先成后败、多候选、切会话、重送及手动找回。
  - 重开后补测：`node node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-draft-focus.test.ts` 修复前 review、handoff、并行晚到 3 项误弹，修复后 21/21；下述三文件命令本轮 51/51。predecessor 在修订开始时使较早准备失去自动预览资格，不申请创建权；纯修订无额外提示，后续成功仍按有效引用去重。见 `archive/2026-12-27-forge-review/preview-version/{red,green,related}.log`。混合序列为源码事件回归，未跑该组合真实宿主。
  - `node node_modules/vitest/vitest.mjs run test/dynamic-draft-focus.test.ts test/workflow-entry-turn.test.ts test/workflow-entry-actions.test.ts --retry=0 --no-color`：3 文件 41 通过。先败后成一次，先成后败、全部失败、多候选、晚到结果、失效版本与编辑时不弹，RPC 不读编辑器；原会话手动预览与版本核对可用。

### 审查返工（保留首轮证据）

- `node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-draft-focus.test.ts --retry=0 --no-color`：先 6 失败、20 通过，修复后 26/26。补测同一并行分支晚到生产者先失败，修复后按 3.3 同一条 18 文件命令无重试 167/167，`npm run typecheck` 通过。
- 2.2：线性及同一并行分支检查不可借用后续任务，逆序可准备；真实本地检查退出 0 仍拒绝运行中被改写或删除的第二项，指出 b、target.txt 与原因。跨分支及并发映射可能产物仍须运行时回执。
- 2.3：handoff 后删除 suite 入口，原 review 报 revision.stale、checks.suite.entry 并要求重新评审；无旧 review 仍报入口缺失。
- 2.5：按 Pi 的 agent_end 有序工具回执模拟首次成功后缺 draft 或 draft 为对象的执行前拒绝，不弹旧版；先拒绝后成功可弹。不是实际宿主证据。

## 3. 真实链路与收尾

- [x] 3.1 隔离真实 Pi TUI 与 RPC，验证中英文、80×24 和 48×24 下的失败修正、长范围、编辑中不抢焦点，核对未授权前零执行和无检查时准确缺项。
  - 复验 `archive/2026-12-27-forge-review/host-1-2/`：`commands.sh:1–7`，仓库 Pi/SDK 1.10.0，双语 RPC、双语 TUI 两种尺寸 6/6 首跑退出 0；各例 missingChecks、corrected、schemaRefusalNoPreview 为真，attempts/network 均 0，TUI editing 为真。`before.sha256` 与 `after.sha256` 相同，dist JS 清单哈希 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`。仅脚本模型，不含同轮修订组合或 3.2。
  - 当前构建复验：`archive/2026-12-27-forge-review/host-recheck-02/commands.sh:1–7`，仓库 Pi/SDK 1.10.0，六项退出 0（`status.txt:1–6`）。RPC 各 9 请求、管道 TUI 各 11 请求，缺检查、纠正、schema 拒绝不弹旧预览通过，attempts/network 均 0；仅脚本模型。构建及驱动哈希见 `before.sha256`、`after.txt`。
  - 唯一 pi-forge 根目录，docs/reconcile-historical-design @ 68b8b05 + 工作区，0.9.1；`find dist -name '*.js' -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum` 前后 d166a6cecdb1451d1a2dab964e3cdf7a108207924ed8748f96453353bc25fa1d。默认宿主 1.12.0 与锁定版本不符，改用 `export PI_CMD="$(pwd -W)/node_modules/.bin/pi.cmd" PI_FORGE_SKILL_PACKAGE="$(pwd -W)"`，Pi/SDK 均 1.10.0。
  - `D=archive/2026-12-27-forge-review/improve-dynamic-draft-feedback; for x in 'rpc en' 'rpc zh' 'tui en 80' 'tui en 48' 'tui zh 80' 'tui zh 48'; do node "$D/host-gate.mjs" $x || break; done`：6 项分别退出 0，见同目录 host-gate.jsonl 第 2–5 行及 host-rpc.jsonl 第 1–2 行。真实 Pi 原生 TUI + 管道 TTY 尺寸注入与 xterm 无头渲染，不是桌面窗口或系统 PTY。驱动修正窄屏仅显示 script、补齐独立输入轮次、等待 RPC 取消预览清屏后再发请求（此前中文跑到会话忙）。
  - 无固定检查返回 no fixed checks declared、不弹；夹具补入口后 chat 来源、空 final 依次报错，session 更正后自动预览，四模块、delivery.md 及 14 层长路径末端可读。同轮成功后再缺 draft，宿主校验拒绝不弹旧版；TUI 编辑时保留 UNSENT-FOCUS。每例 attempts、dynamic_roots、检查标记及网络事件均 0。仅脚本模型，不计 3.2。
- [x] 3.2 在获准的小样本真实模型环境，仅提交原中文只读审查需求（结构分析、双路并行、汇总、并发 2、只预览），不预填工具参数。在已有适配检查的项目记录模型自主发现、调用、必要纠错及原生预览；无检查另验缺项，两者不得互抵，脚本响应不能替代模型证据。
  - 主会话独立验收：Pi 1.10.0 RPC + 开发构建与原生 Skill，真实模型、隔离只读样例，未预填参数。`node archive/2026-12-27-forge-review/live-check.mjs present guide` 和 `absent guide` 均退出 0；同目录 live-{present,absent}-guide.json 记录同文输入、关键 JS 与指南组合摘要 d67bfd96…bb1e、调用与 UI。前者首次 `$bindings: invalid JSON`，自行修复后唯一 prepared，核对 survey → workflow/ui 双支 → merge、Explore、并发 2、scripts/check.mjs，收到一次“Dynamic 工作流预览 · 尚未执行”选择并取消。后者两次拒绝明确缺少固定检查，无候选无弹窗；模型末句建议项目外入口并不适用，实际须项目内相对路径。两者运行、尝试均 0，样例源码不变，沙箱已清理。限定工具集排除了 Todo，产生对应禁用提示；不代表正常安装冲突。未验证桌面窗口或报告执行质量。
  - 保留 live-present-first.json（第 5 次成功）及 live-present-final.json（修订指南前角色探针和正式方案均 prepared，未自动选择，验收退出 1）。此次单方案结果是实际样本，不保证每次首调成功。
- [x] 3.3 运行类型检查、相关回归、构建和 OpenSpec 严格校验；在 tasks 记录真实链路证据与未覆盖项，保留必要证据并清理本次临时数据。
  - 宿主联调阶段沿用 3.1 环境：`node tests/offline/dynamic-example.mjs migration-revision` 退出 0，handoff → continued，survey 一次、migrate 两次；`node tests/offline/dynamic-example.mjs modules` 退出 0，11 次尝试，repair 二次写入，report 一次；`node tests/offline/dynamic-rpc.mjs --scenario=w5` 退出 0，剩余 steps/attempts/fills 11/7/3，复用 4，最终写入 1。分别 2/3/4 次回环连接，无外部模型请求。驱动 finally 清理隔离数据。复跑下列类型检查、18 文件回归（167/167）、严格校验通过。本轮只消费 dist，构建与全量由集成者核对后再勾。
  - 并行开发阶段 `npm run typecheck` 与 `openspec validate improve-dynamic-draft-feedback --strict` 通过；`node node_modules/vitest/vitest.mjs run test/dynamic-draft-feedback.test.ts test/dynamic-draft-focus.test.ts test/dynamic-guide.test.ts test/dynamic-program.test.ts test/dynamic-local-steps.test.ts test/typed-workflow-authoring.test.ts test/dynamic-launch.test.ts test/workflow-entry-actions.test.ts test/dynamic-check.test.ts test/dynamic-recovery.test.ts test/dynamic-fences.test.ts test/dynamic-revision-entry.test.ts test/dynamic-fill-successor.test.ts test/dynamic-control.test.ts test/forge-boundary-6.test.ts test/workflow-preview.test.ts test/dynamic-dispatch.test.ts test/workflow-entry-turn.test.ts --maxWorkers=4 --retry=0 --no-color`：18 文件 161 通过。未构建、未执行真实宿主与真实模型；按分工统一构建后联调 `archive/2026-12-27-forge-review/improve-dynamic-draft-feedback/pi-feedback.mjs`（参数 `rpc en`、`rpc zh`、`tui en 80`、`tui en 48`、`tui zh 80`、`tui zh 48`）；小样本由主会话另验。未把脚本或类型检查计作 3.1–3.3 通过。

## 收尾核查（2026-12-27）

已重开 2.5。内存事件复核 `createEntryTurns`：A prepared 后同轮追加非错误 dynamic_prepare review，再 agent_end、agent_settled，观察到 `preview A`。`src/forge/workflows/commands.ts:1031–1039,1217` 的 predecessor 分支不标记最新尝试，`entry-turn.ts:135–139,158–170` 未清旧引用。未实测该组合的真实宿主；修复后补混合序列及 `node node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-draft-focus.test.ts`。3.2 的有检查、无检查真实模型小样本均仅留主会话。

工作流交接的类型检查、构建、全量测试为成功，但 `dist/forge/workflows/entry-actions.js:93–95` 仍为旧 notify（SHA-256 前缀 a33fc601fe75012f），不计作最终源码验收。待统一 `npm run typecheck && npm run build` 并按 `docs/testing.md:10–19` 无重试复验。收尾实跑 `openspec validate --all --strict` 20/20，`git diff --check` 退出 0。核实夹具后清理 6 个本轮临时目录，前缀计数 8757 → 基线 8751；保留证据、驱动及无归属证明的缓存。

## 最终集成核验（2026-12-27，取代此前旧构建结论）

- 同轮预览 2.5 以 preview-version/green.log:6、related.log:8 的 21、51 例通过为准；host-1-2/status.txt:1–6 六项通过，未覆盖真实 Pi 同轮混合修订。3.2 真实模型由主会话单列，不以脚本代替。
- 证据根 archive/2026-12-27-forge-review/。本次 `node node_modules/typescript/bin/tsc --noEmit`、`node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc`、`git diff --check` 均退出 0；dist 全部 JS 汇总 SHA-256 重建前后同为 `2df8f8a0fea63e456695bb1235c1b562c7536f4e310d9a3c01fe3e4386a138e3`（integration-close/build.log:1–5）。`openspec validate --all --strict` 20/20（integration-close/validate.log:24）。已移除本次空隔离目录 integration-close/temp；保留证据与归属不明的缓存。
- 采用本轮集成交接 checks（非收尾复跑）：主套件 268 文件，3908 通过、8 跳过；tools 21、workflows 54、Node 138 通过，四项退出 0。跳过不计通过。
