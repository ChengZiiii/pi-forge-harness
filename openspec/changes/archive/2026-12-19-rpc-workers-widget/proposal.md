## Why

Pi 1.10.0 的 RPC 模式忽略组件工厂，支持 `setWidget` 的 GUI 也看不到 Forge 原有终端面板里的子代理进度。按 Soren 在 2026-12-19 选定的 A 方案，只给 RPC 宿主补一份文字状态，Pi 原生 TUI 保持原样。

**Depends on**：提案基线是 Pi 1.10.0、`pi-forge-harness` 0.1.1。本 change 待 `add-todo-list` 归档且用户明确批准后才开工，沿用它的宿主分流和离线录帧测试手法。与 `add-agents-overview-frostpi` 的总览互不依赖、互不改写。若与 `native-computer-use` 同批，命令和工具面按开工时的实际基线比对，不固定总数。

## What Changes

- 仅在有可用 UI 的 Pi RPC 主会话，向 `aboveEditor` 发送键为 `pi-forge-workers` 的纯文字行。FrostPi 和其他支持该 API 的 GUI 都可消费；不识别客户端、不实现专属卡片或私有协议。
- 只读统计本会话全部运行中和排队中的子代理，最多列三名，运行优先，超出显示余量。出于隐私只列状态、角色和运行时长：直派的描述可能直接摘自任务原文。
- 已有 UI 事件触发刷新，每秒定时补查没有事件的排队和直派；合并重复更新。没有活动子代理、换会话或退出时只撤自己的键，待办继续独立更新。
- 不改变原有终端面板、print/json 输出或业务行为。显示失败不影响派发、执行、结算及会话历史。

## Capabilities

### New Capabilities

- `rpc-widgets`：本次只新增 RPC 子代理状态的展示、更新和撤下要求。主规范没有此项要求；这是宿主展示契约，不改变 `pi-execution` 的执行边界，也不把独立的子代理功能塞入 `todo-list`。

### Modified Capabilities

无。待办的键、内容和生命周期仍由待办规范负责。

## Impact

- 后续实现仅涉及 `src/ui/` 的文字投影及 `LiveWidgets` 分发、`src/extension-main.ts` 的 UI 绑定区和相关 `test/`、`tests/offline/` 夹具。不改后端、原 TUI 组件、待办实现或其他 change，不加命令、工具、依赖、配置或持久化数据。
- 以真实 Pi 离线 RPC 帧和主代理操作真实 Windows Terminal 的 TUI 对照为必验项。FrostPi 本机未安装，实显按 design D6 单列，不用录帧代替。只立约定，不安装、不发布。
