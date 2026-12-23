## Why

2026-12-19 用户反馈四个问题：插件设置文件仍沿用上游名称，`/agents` 中英文混排，角色配置与实际可派发的模型和推理能力不一致，管理菜单还有重复或失效入口。改名和精简不能丢失已有配置、误开桌面权限、删掉 RPC 手动新建，或让已确认的任务换模型执行。

## What Changes

- 全局 `getAgentDir()/forgeharness.json`（可由 `PI_CODING_AGENT_DIR` 指定）与项目 `<ctx.cwd>/.pi/forgeharness.json` 成为规范文件。同一作用域新文件优先、不与旧文件拼接；缺失时全局首次加载安全复制合法普通 `subagents.json` 的原字节，可信项目只回退读取旧文件，首次**项目保存**才生成过滤后的新文件。旧文件原样保留，非可信项目不读写项目配置。
- 按作用域原子保存，拒绝覆盖损坏文件，保留专有字段。`language`、`computerUse` 仅全局，项目不能覆盖、提拔或持久化这些键及个人调试路径；切换语言或桌面开关不写项目，项目操作不回写全局。无关操作不误报轮次变化。
- `/agents → Settings & schedules → Settings → Language` 可选 `English` / `中文`，默认 `en`、可切 `zh`、立即生效并全局持久化。总览、分类、管理页、向导、确认、通知、顶部统计栏及 `pi-forge-workers` 的插件文案跟随语言，标识、用户内容和原始数据不翻译。切换本身不请求模型、不改角色、不派发。
- 角色配置只按宿主 `getAvailable()` 列可用模型，按提供商分组并显示宿主 `getSupportedThinkingLevels` 能力；固定可用模型只列 `inherit` 和受支持等级。保留当前不可用引用的修复入口、精确手输及未验证提示。Explore、Analysis 与 Plan 均默认不固定模型，不自动改写用户副本。
- 修复普通 Agent、`/agent` 的父模型预填。角色固定约束不可被冲突参数覆盖；未固定时依次采用显式参数、`subagentModel` 固定值、父会话模型。固定引用在确认、派发、出队与执行前按最新可用集合精确核实；预览、角色快照与子会话的实际模型和推理一致，失效或变化时阻塞。
- **BREAKING** 删除未交付资源的角色模板子系统、`/agents templates` 注册、角色模板菜单及其专属测试与使用说明，不删除用户角色或旧清单。总览改为 `Roles` / `角色`；分类只保留 Role Pool、独立的 Generate agent system 和返回。手动新建统一经角色池（TUI `n`，RPC 标准选择），生成向导不再重复提供手动分支。
- Coordination 只编辑 JOIN 结果汇合；旧 `orchestrationMode` 兼容读取与健康报告保留，不再通过菜单改写。保留运行管理、工作流、设置与定时、诊断、顶部统计栏及其它有效命令。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`：设置迁移、分域保存、管理界面语言、Worker Pool 入口与执行边界、角色能力及实际派发、总览和分类导航。
- `rpc-widgets`：本地化 `pi-forge-workers` 活动摘要，保留协议、归属、隐私和刷新限制。

## Impact

- Depends on：当前工作树已具备统一角色池、`/agents` 六项总览、RPC Workers 组件与 `desktop-use` 全局 Computer use 开关；无待先落地的其它 change。`desktop-use` 中旧项目文件不能覆盖全局开关的场景仍成立，新路径同样受限，不改变桌面授权规则。
- 涉及 `src/settings.ts`、`src/extension-main.ts`、管理 UI 与命令、内置角色、模型能力与解析、Agent 工具、manager/runner、角色快照、模板模块及打包输出、README/docs、单测与离线 Pi 探针。具体入口和验收见 design、tasks。
- 不引入新依赖，不改 Pi 自有 `settings.json`、工作流授权或调度语义。离线验证不调用真实模型、不联网；不含发布、安装、提交、推送或 OpenSpec 归档。用户批准后才进入实现。
