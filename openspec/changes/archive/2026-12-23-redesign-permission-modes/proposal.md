## Why

旧 session 同时表达策略与寿命，旧 YOLO 实际只覆盖搜索，用户无法只让一个会话连续执行。用户要求工具可自动审批，计划、Goal 启动与验收由人决定。

## What Changes

- 分离会话、可信项目、全局默认与独立的会话记忆；标明有效来源。
- **BREAKING**：用户新选 YOLO 覆盖全部可用工具审批，包括后台命令及普通后台派工，替代一律逐次确认。旧窄授权不静默扩权。
- 核实 Pi Web 审批来源，只适配 Forge；工作流决策、禁用能力和桌面开关不变。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 替换全局四模式、后台派工和授权失效规则；沿用 forge-workflows 一次决定与验收，不修改其权限。

## Impact

设置、主控/Worker、搜索与 Shell、工具接入、配置兼容、诊断和测试。

## Depends on

0.7.0 同版：organize-agents-settings（菜单位置）；本变更提供后续两项使用的统一审批语义。 依赖由实施和归档时人工核对。
