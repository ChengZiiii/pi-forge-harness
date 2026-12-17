## Why

旧 Forge 出现过两批各三名 Worker 已完成、账本仍运行超过八分钟且 Goal 不再推进的事故。迁移到原生 Pi + Paseo 时，用户应能一次授权、自动推进，并能区分任务完成、检查通过和客户端显示。

## What Changes

- 一个普通 Pi Extension，以 Pi Agent Orchestrator 0.19.1 源码为基座改造，保留其 SDK 执行链、/agents 面板、蜂群显示和创建向导；不启动 OpenCode，不叠加调度插件。
- 保留四个工作流入口、Worker Pool、配置交互、搜索和有界验证。按交接书取代旧稿的 18 组合和重复确认：12 组合，OpenSpec 仅作为外部 Skill。
- 结果先落盘，按尝试结算；同项目多会话协调写入，重启先对账。新 Goal 默认 72 小时。
- 同包交付可选 Computer Use 工具与 Skill，桌面输入独立授权。

## Capabilities

### New Capabilities

- `forge-workflows`: 用户决定、组合、调度与验收。
- `pi-execution`: Worker、持久化、权限、工具及 Paseo 观察。
- `desktop-use`: 桌面驱动、动作、隔离与证据。

### Modified Capabilities

无。新项目没有主规格。

## Impact

Depends on: 无其他 change；旧仓库只读，不依赖其未归档规格。选型及阻断项见 [design.md](design.md)。新增独立数据目录和隔离测试环境，不自动导入旧材料。所有自动化验收只用本地脚本响应，零真实模型 token，包括免费模型。批准仅授权本地实施与隔离验证，不含生产配置、真实上游模型、发布、推送或归档。