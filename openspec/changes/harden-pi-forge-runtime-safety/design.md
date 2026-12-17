## Context

2026-12-17。pi-forge-harness@0.1.0 已发布（正式 tgz `39a6…` 归档于 `artifacts/`，用户真实安装不受本轮影响）。复审（docs/hardening-plan.md，该文件由协调方管理，本轮不修改）指出：主开关判断在扩展深加载之后、`node:sqlite` 顶层静态 import 使禁用态也加载实验性模块；`computer_status` 在未 enable 时即探测驱动文件；桌面权限只有单一 computer 类，读取与输入未分权；部分 forge 工具对路径规范化和后代进程终止的确认不足。宿主 jiti 加载器对 `@sinclair/typebox` 只接受 peerDependencies `"*"`，对动态 `import()` 的别名解析不可靠——这两点在本轮修复打包链路时实测确认。

## Goals / Non-Goals

目标：在不升版、不发布、不动用户真实环境的前提下，把上述安全契约落进代码与回归，保证"本地树 = 可重新打包验证的加固版"。非目标：新功能、性能调优、Git push、npm publish、归档（另等用户明示）。

## Decisions

- **主开关前置（S0/P0-A）**：`src/index.ts` 只保留 `ForgeRuntime.enabled()` 判断 + 静态 `import main from "./extension-main.js"`（jiti 别名要求静态入口 import，实测动态 import 会逃逸解析）。`ForgeRuntime`（新文件）承载 enabled、readiness、epoch 围栏，工具、命令、派发共用。`node:sqlite` 一律 `createRequire(import.meta.url)("node:sqlite")` 首次访问时加载（ledger.ts、desktop/lock.ts）。
- **工具激活（P0-B）**：forge 工具注册 `defaultActive:false`，启用路径经公开 API `setActiveTools([...getActiveTools(), name])` 激活；禁用态 `computer_status` 返回"desktop is not enabled; not probed"，不触驱动。
- **桌面分权（P1-F）**：contract 拆出 `computer:read` 权限类；读取动作（capture/zoom/verify/wait/list_apps/list_windows）逐动作 computer:read 确认；输入动作逐动作 computer + computer:foreground 双确认。enable 走可信交互 `/forge-desktop enable`，驱动命令经 `trusted-resolve.ts` 解析，非标准位置弹"Enable desktop driver from a non-standard location?"。账本默认不含截图与敏感输入（desktop-real 夹具断言 sqlite 字节不含 PNG 头/明文）。
- **派发与参数校验（P1-D）**：agent-manager 派发前校验 ForgeRuntime readiness/epoch；agent-registry/custom-agents/tools agent 路径对工具参数逐调用校验；reader 席位工具面固定为 read（dispatch.mjs 实测 childTools=[["read"]]），不可通过自定义 agent 配置回升。
- **有界检查与搜索（P1-B/C）**：run-check 取消后须确认后代进程才判定停写；搜索/文件工具路径规范化（大小写、尾分隔符、`..`、junction/symlink），越界拒绝 fail-closed。
- **P2**：ledger 增 retentionDryRun/backupTo/stats（不自动删除）；schedule/workflows tick 唤醒去重、授权记录、不再全量加载 workflow JSON（尽力而为，剩余差距见 tasks）；workflow 命令补版本/状态诊断字段。
- **打包链路（GATE 3）**：`@sinclair/typebox` 只能进 peerDependencies `"*"`（host 供应 typebox 本体）；bundleDependencies 仅 croner。package.mjs 夹具断言据此更新；候选 tgz 单独存放，正式 39a6… 不覆盖。

## Risks / Trade-offs

- 行为收紧可能破坏依赖旧文本的第三方夹具 → 已同步更新仓库内夹具（surface.mjs、desktop-real.mjs）并在 tasks 记录断言依据。
- 每动作确认增加交互次数（7 调用 10 次确认）→ 安全契约优先于便利；RPC 夹具自动应答证明链路可自动化。
- 网络守卫只覆盖 Node socket/DNS，不是 OS 级防火墙；结论只到"0 次记录事件"。
- 并发会话可能改动工作树 → 每阶段 `git status`/`git diff` 目检后本地 commit（绝不 push、绝不 amend），异常差异原样记录并上报。
