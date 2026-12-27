## Why

Agent 工具承诺接受模型短名并称省略轮数即无限，但后端还有严格模型校验和预算默认值。自动摘要失败后是否会在同一轮重复请求也需要按宿主事件核实。

## What Changes

- 使角色界面、工具说明、派遣和真正启动的模型及预算相符。
- 核查并避免同一上下文在自动摘要失败后由 Forge 重复发起，不妨碍手动重试与后续新消息。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 模型标识、继承来源、轮数说明与摘要尝试去重。

## Impact

Agent 工具、角色配置器、派遣准备和压缩控制器；不改变模型优先级、默认预算、压缩阈值或 Pi 网络重试。

## Depends on

无，可独立验收。
