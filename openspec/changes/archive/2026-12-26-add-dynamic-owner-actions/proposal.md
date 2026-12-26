## Why

模型可准备和查看 Dynamic，但原会话收到问题、留白或返工请求时还要靠人转发命令。

## What Changes

- 让所属主代理通过原生工具处理数据答疑、补写、修订和关联接续，复用现有事件及用户决定。
- 技术问题由主代理依据项目事实处理；只有真正的用户选择交还用户。保持普通运行和 Goal 两条路径。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `dynamic-workflow`: 追加主代理工具及通知场景；不改变顶层执行决定。

## Impact

workflows/commands、dynamic/entry、运行时、原生唤醒及工具发现。保留所有斜杠和原参数，不新增审批层。

## Depends on

无未归档前置。与 improve-dynamic-orchestration-skill 对齐实际工具名后更新案例。
