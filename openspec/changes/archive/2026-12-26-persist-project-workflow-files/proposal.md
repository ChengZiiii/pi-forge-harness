## Why

0.8.0 的项目定义与会话都在用户级 SQLite。复制仓库或新开会话，用户和 Agent 无法直接阅读之前的 Plan、Goal 和分工。

## What Changes

- 让 Plan、Goal、Crew、Swarm、Dynamic 和可复用模板在项目 .pi/forge/ 有稳定文件，保存即写，支持编辑、版本对照、移动后读取。
- 保留 SQLite 作为运行事实；给旧账本提供按项目预览和幂等导出，不批量改写仓库。
- 支持项目模板与显式保存的个人跨项目模板，后者不携带原项目运行或凭据。

## Capabilities

### New Capabilities

- `project-workflow-files`: 项目文件、跨会话阅读、模板与兼容迁移。

### Modified Capabilities

无。

## Impact

extension-main、ledger、workflows 的定义存储、草稿、命令及模板入口。新增的是项目文件；不迁移用户主配置或替换数据库。

## Depends on

无未归档前置。为 add-workflow-markdown-delivery 提供稳定的对象标识、路径和版本。
