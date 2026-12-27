## Why

等待后台结果期间出现阻塞提问，或暂停派发后收到正常结果，可能让任务卡住或被误判失败。调度还需区分占用资源、已结束的执行和待核实的监督。

## What Changes

- 让阻塞提问可打断结果等待而不消费最终结果。
- 暂停只阻止新派发；修复保留资源占空席、过期控制和冷启动队首选择问题。
- 对无法证实的旧活动保留责任，不引入全局调度或自动换模型。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `workflow-launch-control`: 问答与结果等待、已结束运行的操作适用性。
- `forge-workflows`: 暂停结算、有效席位和恢复队首。

## Impact

结果工具、消息服务、工作流控制、Dynamic 在途回执、Crew/Swarm 选择和 Goal 队列。竞态须先用真实宿主验证。

## Depends on

无。为 align-workflow-session-and-project-views 提供可操作状态；不依赖新界面。
