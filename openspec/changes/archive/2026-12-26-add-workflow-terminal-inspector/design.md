## Context

动机见 [proposal.md](proposal.md)；行为契约见 [specs/workflow-terminal-inspector/spec.md](specs/workflow-terminal-inspector/spec.md)。当前代码与规范的既有约束：

- `/agents` 总览用标准 `ctx.ui.select`（六项含「运行管理」）生成标题与选项（`src/output-handler.ts`、`src/agents-overview.ts`）。进入「运行管理」后，`runRunsCategory` 的「仪表盘」由 `supportsCustomUi(ctx)` 守卫，不支持时仅提示原生 TUI；支持时 `launchAgentDashboard` → `showAgentDashboard` 以 `ctx.ui.custom` overlay 打开 `AgentDashboard`（`src/ui/agent-dashboard.ts`）。该链路证明 **自定义全屏界面是 TUI 路径，不是标准 RPC 转发能力**。
- 跨端文字已验证的参考模式：`src/ui/workflow-widget.ts`（`pi-forge-workflows`、`aboveEditor`，按 `ctx.mode` 分流，TUI 传渲染回调、RPC 传 `string[]`，撤下传 `undefined`）、`src/ui/workers-widget.ts`、`src/todo/controller.ts`。
- 现行规范边界：`workflow-widget` 的 Goal 优先与会话隔离、`rpc-widgets` 的标准帧与纯文本约束、`workflow-launch-control` 的方案/运行分离且内部阶段只在父运行详情显示、`dynamic-workflow` 的版本复用与只读监控、`forge-workflows` 的规划模式与草稿分离。本变更不改写这些需求。

## Goals / Non-Goals

**Goals:**
- 以一份只读运行事实同时支撑启动前依赖预览、运行中节点键盘检视与 RPC 纯文本投影。
- 在现有 `/agents` → 运行管理链路内补齐节点级查看，保持返回位置与其他分类行为不变。
- 先取得 Pi Web 运行管理独立渲染的实际链路证据，再决定复用边界。

**Non-Goals:**
- 不生成、合并或改写工作区 Markdown（由另一变更负责），不新建运行账本或持久化格式。
- 不做 Pi Roam / ROAM 适配、服务商退避或额度恢复策略。
- 不新增 GUI 插件、私有 RPC 协议、第三方依赖或执行授权。

## Decisions

1. **单一只读投影、按宿主分流输出**：从现有运行/方案只读快照投影出阶段、依赖、节点状态、尝试、检查证据与成果路径；TUI 用主题与宽度适配的渲染回调，RPC 用同源 `string[]`（无 ANSI、保留运行 ID 与节点 ID）。拒绝两套独立投影，避免终端与文本漂移。
2. **复用 `/agents` 运行管理入口，按已验证能力分流**：预览与节点检视挂入既有运行管理，不新增斜杠命令。TUI 在 `supportsCustomUi(ctx)` 为真时可用自定义组件；RPC 与非 TUI 仅用标准 `setWidget` 文本与官方 `ctx.ui.select`/输入，不假定 `ctx.ui.custom` 可转发。选择依据以实际宿主能力探针结果为准，不以 `mode` 名称猜测。
3. **Pi Web 链路先取证后复用**：开工第一步用标准 RPC 帧回查 `/agents` → 运行管理，在隔离环境记录当前 Pi Web 究竟由标准选择/文字帧驱动还是客户端自有渲染；仅复用证据覆盖的路径。若隔离环境到不了真实 Pi Web，按 D6 记账（缺什么、为什么、补跑方式），不把「与终端一致」外推为全 GUI 兼容，也不连续两个闭环挂同一笔账。
4. **成果路径只读消费**：仅展示已存在的路径字符串，单行净化、不读取正文、不创建或修改文件；Markdown 交付由另一变更负责，本变更通过路径与之松耦合。
5. **隔离与失败无关业务**：沿用 `WorkflowWidget` 的会话标识围栏、内容签名去重、失败撤下重试与定时器释放模式；使用独立稳定 widget 键，仅撤下自己的键；无 UI、字段缺失或渲染异常时显示未知并保持执行不变，不请求模型。

### 贴近终端的前后对比示意

改造前（仅有摘要与分类菜单，无阶段依赖与节点详情）：

```text
$ /agents → 运行管理
Pi Forge · demo | runs 1 | workflows 1
  > 运行中与排队列表 / 仪表盘 / 执行树 / 返回
[pi-forge-workflows] Goal 7/30 · 计划 2/4 · 当前 任务三
```

改造后（TUI 阶段依赖图 + 键盘节点详情；窄屏自动缩进列表）：

```text
$ /agents → 运行管理 › 工作流检视   run wf-7
  ├─ s1 架构     [完成]  Architect   预算 6
  ├─ s2 实现     [运行]  尝试 2 · 等待检查
  └─ ◇ 汇合      [未知]  待补写
  ↑↓ 选择节点 · Enter 详情 · Esc 返回原位置
  ── 详情 s2 ──
  依赖 s1 | 检查 test:unit | 阻塞原因 <未知>
  成果路径 <只读成果路径>
```

同源 RPC 纯文本（无 ANSI、无组件工厂）：

```text
[pi-forge-workflows] run wf-7 · s2 实现 running try 2
  deps s1 | check test:unit | artifact <只读成果路径>
```

## Risks / Trade-offs

- [风险] Pi Web 运行管理实际渲染链路与终端观察不一致 → 先帧级取证再复用；无法取证的环境按 D6 明确记账与补跑方式，不外推兼容声明。
- [风险] 未展开分支或成果字段缺失被当成既定事实 → 显式显示「未知」，不编造百分比、角色或检查结论。
- [风险] 依赖图占用宽度、与既有 Widget 争用或相互覆盖 → 独立键、超宽降级为缩进列表、撤下仅限本键，并与 TodoList/Workers/工作流摘要同屏回归。
- [风险] 成果路径或节点文本含不可信控制字符、提示词或敏感路径 → 单行净化、不读文件内容、不输出原始日志与凭据。
- [风险] 检出器异常影响工作流执行 → 投影与刷新全部只读并捕获异常，失败隔离、不阻塞业务、不紧密重试。

## Migration Plan

无配置与数据迁移。实施顺序：宿主链路探针 → 只读事实投影与纯文本输出 → TUI 检视与 `/agents` 运行管理接入 → 会话隔离与失败隔离回归 → 双端验收。回滚只需撤下新增 widget 键与入口，不触碰现有运行记录、授权与账本。
