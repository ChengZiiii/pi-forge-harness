## Why

FrostPi 等通过 Pi RPC 运行的 GUI 能显示标准选择框，却不能承载 Pi 的自定义终端面板；目前 `/agents` 首屏只列功能，部分入口选中后在 RPC 下没有可见结果。用户希望先看清当前会话，再点选管理入口，接受按钮卡片与键盘菜单的差异，不要求复刻颜色、全屏布局或快捷键。

> **Depends on**：Pi 1.10.0 与 2026-12-19 已合入 `pi-execution` 的 `add-subagent-bidirectional-messaging`、`refine-pi-forge-role-config-tui`。无待执行 change 前置依赖；`add-todo-list` 独立，交叉文件和命令计数见 design。

## What Changes

- 每次显示 `/agents` 总览只用一个标准 `ctx.ui.select`。含标题最多三行纯文本，显示子代理、工作流、定时任务和健康注意项。只读当前会话已有状态，未知不报零，不发模型请求、不联网、不重载配置或运行探测。
- 六个唯一选项依次为运行管理、角色与模板、工作流、设置与定时任务、健康检查与诊断、顶部统计栏。复用现有页面、工作流状态与命令；原生 TUI 键盘选择，FrostPi 点击按钮。RPC 保留标准交互，不能显示的定制操作明确提示并允许返回。
- **BREAKING**：移除重复注册的 `/forge-pool`，不留命令别名。两条路径已共用同一角色编辑器，保留一个管理入口可避免导航和说明分叉。改走 `/agents` → 角色与模板 → Role Pool；本基线 Forge 命令从 12 个减至 11 个。
- 保留 `/agent` 发现、确认后单次派发和消息能力，以及 `/plan`、`/crew`、`/goal`、`/swarm` 全部功能。总览不代为审批、启动、停止或切换模式。
- 不做统一配置中心，不重写角色编辑、存储、能力校验或回执，不开发 GUI 插件或引入依赖。不改待办范围、真实 `~/.pi` 或安装环境，不调用真实模型，不安装或发布。

## Capabilities

### New Capabilities

无。总览属于现有执行管理能力。

### Modified Capabilities

- `pi-execution`：新增跨宿主总览、状态可信度、分类导航与降级要求；修改「Worker Pool 与执行边界」的双入口约定，保持其余角色、派发与消息保障。

## Impact

- `src/output-handler.ts`、`src/commands/agents.ts`、`src/extension-main.ts`、`src/forge/pool/index.ts`：重组菜单与只读数据接线、撤除重复注册。`src/ui/` 仅适配展示和返回；工作流账本与定时缓存如需补充可读性信号，仅增加有界只读投影，不改执行或持久化语义。
- README、当前命令与迁移文档、`test/`、`tests/offline/`：迁移旧入口、核对完整注册表，增加标准 UI 契约、真实 Pi RPC 录制和离线 TUI 回归。本机无 FrostPi GUI；按 D6 单列真实客户端的鼠标和视觉验收，源码及协议证据不替代 GUI 实测。
