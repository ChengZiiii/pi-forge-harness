## Why

0.11.0 实机反馈：审批在屏幕中间、管理页靠上、输入和进度靠下，用户容易错过等待自己处理的操作。用户指定以聊天输入框正上方为统一位置，并用分隔线强化分类。

## What Changes

- Forge 可控交互面板从聊天输入框上沿向上展开，不替换、遮住输入框或漂到屏幕中央；正文滚动，操作和取消始终可见。
- 统一标题、分组细线、选中态和操作提示，覆盖管理、角色、设置、工作流、权限确认等入口，不只调整工作流弹窗。
- 保持标准 RPC 能力，增加本机 Pi Web 实际 GUI 兼容性验证；不修改 Pi Web 或 Pi 本体。

## Capabilities

### New Capabilities

- `forge-panel-layout`：所有 Forge 交互入口的共同定位、分组、焦点和客户端兼容规则。

### Modified Capabilities

- `pi-execution`：轻量总览保留六项语义，原生 TUI 不再强制使用替换输入框的标准选择器。
- `workflow-terminal-inspector`：以输入框上方的操作面板取代居中要求。

## Depends on

以已发布但尚未归档的 `unify-workflow-tui` 和 `unify-permission-and-concurrency-settings` 为基线。前者新增的同名工作流要求由本变更修订；归档时先合入两项前置再合本项，须人工核对，不能单靠 CLI 推断顺序。不修改前置交付记录。

## Impact

影响终端交互适配层、各业务面板、标准交互调用点、双语文案、文档和测试。保持命令、设置层级、授权、调度、数据格式及 RPC 原值；不接管宿主或第三方界面，不新增依赖或配置开关。
