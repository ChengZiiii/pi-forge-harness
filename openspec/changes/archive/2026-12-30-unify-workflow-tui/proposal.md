## Why

真实 Pi 中长计划挤走了确认和取消，方框只是文字。预览、工具 JSON 和聊天抢占屏幕，Crew、Swarm 难以看出谁在等什么、下一步能做什么。

## What Changes

- 五类工作流统一居中面板、独立滚动正文和常显操作区；区分聊天摘要、常驻监控和交互。
- Plan 可核对版本、明确批准或取消，另可编辑任务勾选；进度不替代批准、执行或验收。
- Crew 突出波次，Swarm 突出依赖和实时补位，既有运行的可用操作不靠记命令。保留 Goal 轮次、Dynamic 分步授权和标准 RPC。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `workflow-terminal-inspector`：新增工作流面板交互和信息分层要求，不改变只读检视语义。

## Depends on

与 `unify-permission-and-concurrency-settings` 同批交付，运行上限与调整操作依赖其后端，归档时先核对该变更。其余界面独立。

## Impact

Pi Forge 工作流命令、工具渲染、状态页、预览、审批、Widget 和测试；不要求更换宿主或新增服务，不改变既有调度策略。
