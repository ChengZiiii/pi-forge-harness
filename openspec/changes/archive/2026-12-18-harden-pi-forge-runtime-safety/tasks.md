# Tasks: harden-pi-forge-runtime-safety

> 全部自动化验证仅本地脚本/loopback Provider，零真实模型 token、零外网（Node 网络守卫，非 OS 级）。
> 基线 provenance：`openspec/changes/harden-pi-forge-runtime-safety/provenance-baseline.json`（141 文件，重建于 $TEMP/prov.json 差异，before any hardening edit of src）。
> 正式发布物 `artifacts/pi-forge-harness-0.1.0-39a6a88a…tgz`（SHA-256 `39a6a88a…c1b8`）全程未覆盖；验证候选 `artifacts/pi-forge-harness-0.1.0-e3872867…tgz`（SHA-256 `e3872867551cd53a8490a8c61fc987691bf406b214a39dd1ed9ee83f51a715f8`）单独存放。

## 1. S0 立约与基线

- [x] 1.1 建立 OpenSpec change 四件套并 `openspec validate --all` 通过。
  - 2026-12-17：proposal/design/specs(pi-execution、desktop-use、forge-workflows 差量)/tasks 齐备；validate --all 4 passed 0 failed（openspec 1.13.0）。
- [x] 1.2 记录加固前源码基线（provenance-baseline.json，141 文件 SHA-256）与差异工具。
  - 2026-12-17：`tests/offline/provenance-check.mjs` 报告 baseline 141 / current 145 / changed 21 / added 4 / removed 0；差异数据先落地 `$TEMP/prov.json` 后重建 baseline 文件。`source-inventory.json` 原有 `orchestrator.sourceFiles`、`oldForge`、`oldComputerUse` 原样保留，仅新增 `hardening20261217` 分节（原因 + old/new SHA-256）。

## 2. P0 运行时围栏

- [x] 2.1 (P0-A) 主开关前置 + 懒 sqlite：`src/index.ts` 仅 `ForgeRuntime.enabled()` + 静态 `import main from "./extension-main.js"`；`ForgeRuntime`（新 `src/forge/runtime.ts`）承载 enabled/readiness/epoch；`src/forge/ledger.ts`、`src/forge/desktop/lock.ts` 改 `createRequire(import.meta.url)("node:sqlite")` 懒加载。
  - 动机：宿主 jiti 动态 `import()` 逃逸别名解析（GATE3 实测 `Cannot find package '@sinclair/typebox' imported from dist/forge/workflows/commands.js`），静态入口 import 修复；禁用态不再加载实验性 `node:sqlite`。
- [x] 2.2 (P0-B) 工具按需激活：forge 工具 `defaultActive:false`，启用路径 `setActiveTools([...getActiveTools(), name])`（`src/forge/desktop/index.ts`、`src/forge/tools/index.ts`）；禁用态 `computer_status` 返回 "desktop is not enabled; not probed. Run /forge-desktop enable in a trusted project."。
  - 夹具更新（行为按计划有意变更，已记录）：`tests/offline/surface.mjs` 断言改为 `/desktop is not enabled; not probed/i`，EXIT:0。
- [x] 2.3 (P0-C) GATE 1：`tests/offline/runtime-faults.mjs` 全过（就绪围栏、epoch 过期拒绝、开关关闭轻载）。

## 3. P1 加固

- [x] 3.1 (P1-F) 桌面分权与可信解析：`contract.ts` computer:read 独立权限类；`tool.ts` 读取类逐动作 computer:read 确认、输入类 computer+computer:foreground 双确认、verify_fresh_state 提示；`trusted-resolve.ts`（新）驱动可信解析，非标准位置确认；`desktop/index.ts` enable 成功后激活工具；账本不含截图/敏感输入。
  - 真 Pi + 本机 cua-driver 0.28.2 实测：`node tests/offline/desktop-real.mjs` EXIT:0——自建 WinForms 测试窗 7 调用（list_windows、capture(ax)、capture(vision)、zoom、type、key ctrl+s、capture(ax)），确认合计 10 = 1 enable + 5 computer:read + 4 输入类；模型图像 9404 字节、zoom 3024 字节；`ledgerRedacted:true`（sqlite 字节不含 PNG 头/明文）；9 次脚本 Provider、network 守卫 0 事件、0 token。
- [x] 3.2 (P1-B) 文件/搜索路径硬化：`scoped-files.ts` 规范化（大小写/尾分隔符/`..`/junction）与越界 fail-closed；`search-authorized.ts` 外链授权保持，路径校验加严。
- [x] 3.3 (P1-C) run-check 取消后代确认：`run-check.ts` 取消/超时后确认后代终止才判停写，未知保留冲突声明。
- [x] 3.4 (P1-D) 派发与参数校验：`agent-manager.ts` readiness/epoch 围栏；`agent-registry.ts`/`custom-agents.ts`/`tools/agent.ts` 参数逐调用校验；reader 席位工具面固定 read。
  - `tests/offline/dispatch.mjs`：reader worker childTools=[["read"]]、stopped=1、consumed=1、二次派发正常、0 token；`swarm-authorization.mjs`、`write-dispatch.mjs` 通过。
- [x] 3.5 (P1-E) debug/log 脱敏：`debug-capture.ts` 不持久化含凭据/截图的参数与结果。
- [x] 3.6 GATE 2：真 Pi RPC 夹具批量通过——scoped-rpc、six-task-rpc（swarm+crew）、completion-matrix 12/12、matrix-isolation、matrix-rpc、swarm-rpc（swarm+crew）、write-dispatch、plan-rpc、goal-rpc、dispatch、restart、search-matrix、compact-wake、retry-wake、pool-worker、swarm-authorization、desktop-real、surface 均 EXIT:0。

## 4. P2 记账与调度

- [x] 4.1 (P2-A) 调度唤醒去重与授权记录：`schedule.ts`、`forge/workflows/index.ts` 授权依据落账、同事件单次 forge-wake（compact-wake/retry-wake/wake-batches 回归覆盖）。
- [x] 4.2 (P2-B) 账本维护：`ledger.ts` retentionDryRun/backupTo/stats + runs/attempts/claims 索引；`reconcile.ts` 默认 dry-run，不自动删除。
  - D6 差距：实际执行删除（非 dry-run）与差异化读/写超时未实现——计划 P2-B 全量范围需破坏性操作用户授权；补跑方式：显式确认后按 backupTo→prune 顺序加夹具。
- [x] 4.3 (P2-C) 命令诊断：`forge/workflows/commands.ts` 输出版本/状态字段；draft 批准与撤销记账接账本。
  - D6 差距：draft 撤销（undo）细分场景仅单测覆盖，未做真 Pi RPC 夹具；避免全部 workflow JSON 加载为尽力优化（大规模项目基准未测）。补跑：新增 workflows 规模夹具。

## 5. GATE 3 打包与终验（不发布）

- [x] 5.1 打包链路修复：`@sinclair/typebox` 仅 peerDependencies `"*"`（宿主供应 typebox 1.3.27，dependencies 声明会触发 Pi 拒绝装载）；bundleDependencies 仅 `["croner"]`；`package-lock.json` 重生成（`npm install --package-lock-only --offline --ignore-scripts --no-audit --fund=false`）。
- [x] 5.2 隔离安装终验：`node tests/offline/package.mjs` EXIT:0——打包→隔离 HOME 安装→重启 RPC→卸载→再重启通过；bundled=["croner"]；0 外发、0 真实 token。候选 `artifacts/pi-forge-harness-0.1.0-e3872867551cd53a8490a8c61fc987691bf406b214a39dd1ed9ee83f51a715f8.tgz`；正式 `39a6…` tar 未被读写覆盖（发布后 sha 复核一致）。版本保持 0.1.0，未 npm publish，未动用户真实安装/`~/.pi`。
- [x] 5.3 溯源与审计落档：`source-inventory.json` `hardening20261217` 分节（5 个原 upstream-unchanged 文件 old/new SHA-256 + 原因；4 个已修改文件的进一步改动；12 个 forge 层文件；4 个新增文件）；`docs/migration-audit.md` 增加固化轮分节。
  - 原 upstream-unchanged 转修改：agent-registry、custom-agents、debug-capture、schedule、settings（原因逐条见分节）。

## 6. 收尾约束

- [x] 6.1 不 bump 版本、不 publish、不替换真实安装、不改 `docs/hardening-plan.md`、无 git push（本地阶段 commit 仅防并发覆盖）。
- [x] 6.2 每阶段 `git status` 目检后本地 commit（conventional message 标注任务号），未发现计划外文件改动。
- [x] 6.3 归档/推送/发布等用户明示动作（用户 2026-12-18 明示）：发布并替换安装 pi-forge-harness@0.1.1（bump commit 1bce76f；tgz sha256 8d5c83451d649c9e30af9a70a66a6ca373182884821aeaea90343faa3cd48391，shasum cc2241895a368b346439a61ad2d90cba1ce64e16，dist-tags.latest=0.1.1；真实 Pi 安装 `npm:pi-forge-harness@0.1.1`，旧 0.1.0 副本改名隔离为 ~/.pi/agent/npm/pi-forge-harness-0.1.0-stale-isolated，settings/npm metadata 备份 .bak-20261218-1203；隔离 package.mjs 0.1.1 rc=0、blockedOutboundAttempts=0、realInference=0、全量 vitest 1964/6 skipped）；openspec archive 归档 harden 与 unify；git push 未执行：仓库无 remote，未擅自添加远端。

## 7. 已知缺口（D6 记账汇总）

- 无独立 `default-worker-rpc.mjs`：默认/reader worker 证据由 dispatch/pool-worker/write-dispatch 覆盖。
- 外部目标身份绑定再确认、acceptance 事务拆分/预留失败/未知重派、手动统一决定细节、draft undo 细节、shell 取消后代确认（仅 run-check 层）、Goal/schedule 授权记录全量断言、wake 去重跨代场景、`/forge recovery` 观察、桌面 read TTL/目标/撤销专项、P2-B 实删、差异化超时、避免全量 workflow JSON 的规模基准、P2-C 仅状态字段——以上按 tasks §4/§7 与 source-inventory 分节逐条留痕，未以 mock 代替宣称完成。
