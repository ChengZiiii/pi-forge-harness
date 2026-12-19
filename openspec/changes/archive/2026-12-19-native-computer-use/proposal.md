## Why

Pi Forge 已随包提供 `computer-use` Skill，但用户仍得先记住 `/forge-desktop enable`，主控才看得到操作工具。用户希望像使用其他原生能力一样，从任务和 Skill 开始；同批去掉与 Crew、Swarm 自带验收入口重复的 `/swarm-accept`。

**Depends on**：以 Pi 1.10.0、`pi-forge-harness` 0.1.1 为提案基线。先等 `add-agents-overview-frostpi` 和 `add-todo-list` 都完成并归档，再按届时实际基线开工：前者撤去 `/forge-pool`，后者增加 `/todos`，两者都影响命令清单和回归资产。本提案不修改它们；归档不等于批准本次开工。

## What Changes

- **BREAKING**：移除 `/forge-desktop` 的 status、enable、disable 和注册本身，不留别名、补全或隐藏处理器。不另设 `/computer status` 或其他桌面命令。诊断用 `computer_status` 或已有 `/forge status`；要彻底禁止桌面操作，设置 `PI_FORGE_DESKTOP_ENABLED=0` 后重启 Pi。
- 主会话默认注册并激活 `computer` 和 `computer_status`。有明确桌面任务时先加载 `computer-use` Skill，首次调用 `computer` 才准备驱动；启动、Skill 发现与阅读、状态查询均不触发初始化。Skill 是使用入口，不是授权凭据。
- 预授权只来自用户在当前主会话的明确整句。“允许前台 computer use”同时授予读屏、后台输入和前台操作；“只允许后台输入”等限定句替换原范围。命中免弹窗、缺项逐动作询问，回执与审计可查。说“收回”立即撤销；停止会话、`/new` 或重启后失效。不设项目或全局预授权。
- Worker 默认获得桌面工具，角色可用 `computer_use: false` 关闭，既有受限席位不扩权。经管理器实时核对所属主会话的授权，缺项回到该会话向用户确认；没有可信确认通道就拒绝。角色开关不是动作许可。
- 主控与 Worker 共用可信项目、交互 UI、危险输入阻断、非标准驱动单独确认、身份复核、桌面独占、会话隔离及清理规则。预授权仅替代对应的动作弹窗。
- **BREAKING**：删除 `/swarm-accept <object> <task>`，不保留兼容入口。按对象实际模式使用 `/crew accept <object> <task>` 或 `/swarm accept <object> <task>`，保留逐项独立举证、人工确认、拒绝及验收记账。依赖旧成功提示的脚本改读现有结构化回执。

## Capabilities

### New Capabilities

无。继续使用随包工具和 Skill。

### Modified Capabilities

- `desktop-use`：用原生工具和首次调用校验替代显式开关，明确只读诊断、会话整句预授权、撤销与审计、Worker 角色开关和主会话审批、驱动身份及失败处理。

## Impact

- 预计涉及 `src/forge/desktop/`、`src/extension-main.ts` 的注册和生命周期，`src/custom-agents.ts`、`src/forge/pool/` 的角色解析与校验，`src/agent-manager.ts`、`src/agent-runner.ts` 的子会话接线，以及 `skills/computer-use/SKILL.md`、README、现行命令文档及 `test/`、`tests/` 回归资产。`forge-workflows` 要求两种模式采用相同验收语义，现行主规范没有承诺独立的 `/swarm-accept`，因此不改工作流规范或验收实现。
- 先做本地探针，再以同一候选跑离线 RPC、TUI、真实 cua-driver 和主代理操作的真实终端验收；缺口按 design D6 逐项注明。无数据迁移，不新增依赖、不调用真实模型、不自动安装驱动、不安装或发布包。四项设计已定，本次只修订约定，不据此开工。
