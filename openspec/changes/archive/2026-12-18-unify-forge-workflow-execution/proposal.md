## Why

基座和 Forge 共用运行引擎，但普通 Agent 的项目独占、双重编排入口与不完整的验收/恢复规则会让合法工作被拒绝，甚至让未执行任务通过。用户要求先统一后端，再优化配置体验；已明确取消普通 Agent 默认项目锁，分离草稿、显式规划模式和版本执行授权。

## What Changes

- **BREAKING** 普通 Agent 单次只派一个 Worker；旧 `orchestrationMode` 的 `crew/swarm/auto` 不再自动扇出。保留基座结果汇合、会话与运行监控；Forge 独占多任务编排。
- **BREAKING** 普通 Agent 不再默认占用全项目，工作流的文件声明可选；保留认领、控制权、严格权限、已知冲突协调和未知写入保护。无范围的自动并行写入须隔离或串行。
- **BREAKING** 保存草稿不再改变主会话模式；用户明确进入/退出只读规划，仅批准不启动。已有草稿不推断模式或新授权。
- 统一角色、队列、资源、执行尝试、停工、验收、重启移交、Goal 监督及唤醒。覆盖定时、RPC、继续执行、手工干预和向导入口。
- 后端验收后再统一 `/agents` 与 `/forge-pool` 的配置页，按实际可用目录直选模型、推理等级、工具和 Skills；保留高级编辑与受控搜索。

## Capabilities

### New Capabilities

无独立新能力；沿用现有两份规范。

### Modified Capabilities

- `pi-execution`: 单次派发、角色快照、资源协调与隔离、历史尝试接管、权限和 TUI 反馈。
- `forge-workflows`: Plan 文档与模式解耦、批准与启动、任务图与证据闭环、Goal 队列和控制操作。

## Impact

影响 `src/extension-main.ts`、基座 Agent/队列与 UI 适配、`src/forge/**`、SQLite 兼容迁移、配置解释、测试及用户文档。执行细则见 [开发约束](../../../../archive/historical-design/forge-integration-design.md)。不另建角色格式，不改桌面锁，不要求用户安装 OpenSpec，不包含发布或真实用户环境迁移操作。

## Depends on

基于本地 `ddf99db` 及现有主规范。依赖未归档 `harden-pi-forge-runtime-safety` 的就绪门禁、受限工具、取消后代和唤醒去重约束；不假定它们已全部实现。本变更不重写其 ADDED 条目。归档时先处理前置变更并重核双方的场景与差量，禁止自动归档。
