## Why

目前用户要打开菜单或 Goal Dashboard 才能确认目标是否仍在推进、用了多少轮。代理活动不能说明工作流是否暂停、等待检查或耗尽预算。

## What Changes

- 已有只读状态可选显示异常处理、修订接续和真实阻塞，复用原行，不新增恢复面板或调度依赖。

- Plan、Goal、Crew、Swarm 共用输入框上方的实时摘要，优先显示 Goal 状态、轮次和时间预算。
- 沿用 TodoList 与 Workers 的 Pi Widget 接口，TUI 原生渲染，RPC 输出纯文本，随会话自动更新与撤下。
- 保留详情入口，不改变执行、授权、计数或持久化语义。

## Capabilities

### New Capabilities
- `workflow-widget`: 跨 TUI 和 RPC 的会话级工作流监控、生命周期与故障隔离。

### Modified Capabilities

无。既有 rpc-widgets 约束的是 Workers，不把它的 RPC 专用限制扩大到 TUI。

## Impact

涉及工作流只读快照、Pi UI 生命周期和展示测试。无需新增协议、GUI 插件或模型调用。

## Depends on

用户要求先让在研 change 继续开发，本次仅立约定。待用户另行授权后，按届时工作树复核共享接线；不绑定未确认的前置名称，不依赖其他未归档的规格增量。
