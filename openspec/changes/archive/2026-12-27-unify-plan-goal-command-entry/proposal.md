## Why

Plan 和 Goal 的裸命令仍以 JSON 或文本为主，而另外三类已有状态首页和参数补全。直接复制 new 语法会改变已有 /plan new 的规划模式含义。

## What Changes

- 统一五行状态名称和准确的菜单说明；裸命令与分类同页。
- 增加 Plan、Goal 原生参数补全与聊天框直接起草，保留旧动作和兼容入口。
- 明确起草不进入规划模式、不授权执行、不启动监督。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `workflow-launch-control`: Plan、Goal 命令分流和补全。
- `workflow-terminal-inspector`: 五类命令与菜单入口一致。

## Impact

Pi 命令注册、提交与路由、分类文案、双语帮助。裸命令展示变更，保留显式 entry、list、dashboard 等诊断入口，不新增设置。

## Depends on

align-workflow-session-and-project-views：复用其状态页面和数据口径，之后联调与归档。
