# 实时监控：沿用 TodoList 和子代理的 Pi Widget 方案

Forge 从现有运行状态生成摘要，通过 Pi 官方接口交给客户端展示。业务逻辑不依赖特定 GUI，也不为刷新状态额外调用模型。

- **统一入口**：使用 `ctx.ui.setWidget(key, content, { placement: "aboveEditor" })`。每类组件使用独立、稳定的 key，更新时复用原 key，清除时传 `undefined`，不得覆盖其他组件。
- **原生 TUI**：可以使用 Pi 的自定义 Widget、主题色和宽度适配。运行状态必须有文字说明，不能只靠颜色或图标区分。
- **RPC / GUI**：同一份状态生成纯文本 `string[]`，不传 TUI 渲染函数或 ANSI 控制码。布局由客户端决定，不要求 GUI 识别 Forge 私有数据或安装专用插件。
- **生命周期**：状态变化时更新，切换或恢复会话时按当前会话重建，无内容时清除。没有可用 UI 时，监控缺失不得影响任务执行。
- **禁止替代方案**：不接管宿主 Footer，不以 `setStatus` 作为唯一监控入口，不反复发送聊天消息或通知模拟刷新，不为单个 GUI 新建私有 RPC 协议。

参考实现：`src/todo/controller.ts`（TUI 与 RPC 分支）、`src/ui/workers-widget.ts`（RPC 子代理摘要）。

## 工作流监控

Plan、Goal、Crew、Swarm 及接入后的 Dynamic 共用独立的 `pi-forge-workflows` Widget，与 TodoList、Workers 并存，不重复罗列待办或子代理明细。

- Goal 优先显示运行状态、已用轮次 / 轮次上限和时间预算。轮次沿用工作流自身计数，不按消息数或工具调用次数推算。暂停、阻塞、等待检查时明确显示原因或待办动作。
- Plan 显示执行进度和当前任务；Crew、Swarm 显示整体协作或并行进度及异常。详情仍由工作流菜单或 Dashboard 提供。
- 验证时分别检查原生 TUI 展示和 RPC 纯文本的更新、清除、会话隔离及与其他组件共存。RPC 验证通过不等于 Pi Web 等具体 GUI 已实测，报告时分开说明。

- 修复状态只读已有事实。分析中、已修订接续、需用户处理要区分；缺字段不猜，前任与后继不重复计数。Dynamic 总量未知时显示已验收与已展开数，不编造百分比。
