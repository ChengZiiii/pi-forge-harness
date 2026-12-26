## Why

0.8.0 的指南偏向语法，开发树已有策略草稿。需要验证模型能选对执行方式并减少重复派遣，而不是再加一个常驻提示。

## What Changes

- 完善原生 dynamic-workflow Skill，按需提供模式和可执行示例，覆盖分工、成本控制、失败修订、留白和单份交付。
- 对照直接任务、模块流水线和调查后定方案，验证示例、工具名、分层加载和发布包。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `dynamic-workflow`: 追加编排决策、示例与成本指导。

## Impact

skills/dynamic-workflow、示例解析、包分发与真机发现驱动；不更改 Pi Skill 加载器或新增同名副本。

## Depends on

基础指导独立。完整工具实操案例在 add-dynamic-owner-actions 后集成；队列、本地步骤、报告和类型化写法随对应能力交付，不提前宣传。
