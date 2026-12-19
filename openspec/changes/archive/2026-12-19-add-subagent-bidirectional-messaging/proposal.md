## Why

Pi Forge 目前能向运行中的子代理单向干预，但子代理不能在继续工作时向协调者答复，主控也无法区分暂存、宿主接收、恢复执行和最终结果。借鉴 ZCode Harness 的双向通信语义，先把身份、投递和权限边界固定下来，再让角色配置界面反映真实工具面。

> **Priority / Depends on**：本 change 无待实现的 TUI 前置依赖，优先于 `refine-pi-forge-role-config-tui`；后者 Depends on `add-subagent-bidirectional-messaging`。本 change 两批（A 双向消息、B `/agent` 发现与选择）实现及本地验收关口通过、工具面和角色身份基线核对后，后者才可另经用户批准开工。OpenSpec 不自动执行此依赖；两个 change 各自 archive 前人工复核顺序、验收证据及 `pi-execution` 合并结果，归档仍需用户明示。

## What Changes

- 增加主控 `send_subagent_message` 和仅供合格子会话调用的 `respond_to_coordinator`；消息标明真实来源，只在绑定的直接父子之间流转，不代表用户授权。
- 统一 `steered`、`queued`、`resumed_background` 与拒绝/不确定回执；只有明确请求且另有合法继续依据的普通后台任务可在确认停工后创建新尝试。Crew/Swarm 仍由原调度器控制，不能用发信触发返工。
- 为双向通信提供可查询的消息 ID、顺序、幂等和持久审计；区分运行中输入、下轮可见通知和主动唤醒，不用回复替代最终报告、消费结果或推进工作流。
- 保留 `steer_subagent(agent_id, message)` 与仪表盘原有仅运行时干预入口，接入同一协议，不隐式恢复。**BREAKING**：旧入口也拒绝空白、超过 20000 个 Unicode 码点、无可靠归属或越权的消息；不再把代理正文伪装成用户输入或在通用事件中广播。
- 批次 B 新增原生 `/agent` 命令与参数补全，分来源展示当前工作区、全局和内置角色，选择生效副本、输入任务并明确确认后，按普通 Agent 路径后台派发一次。保留已有直接点名方式。发现与选择不请求模型，不编辑角色。
- 两批同属一次子代理交互：先选对角色，再凭本次派发 ID 对话。共用身份、权限与验收链路，避免误叫同名角色；B 只做只读选择，不反向依赖未来的配置编辑器。
- 用 Pi 1.10.0 实际宿主探针、离线失败用例及隔离的 Windows Terminal 链路验证，不以 API 名称推断投递保证。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 新增受控父子消息、分级投递、后台继续、运行中答复、回执审计、生命周期隔离及斜杠角色发现和确认派发要求，沿用现有派发、席位、停工与授权约束。

## Impact

- 主控入口与展示：`src/tools/{agent,steer,get-result}.ts`、新增消息工具、`src/output-handler.ts`、`src/extension-main.ts`、`src/notification-hub.ts`、工具提示与文档。
- 子会话与状态：`src/agent-manager.ts`、`src/agent-runner.ts`、`src/types.ts`、`src/forge/role-resolution.ts`、受控的消息记录与现有持久账本、运行时和通知观察点；回归工作流、调试捕获及只读工具面。
- 角色发现：`src/commands/`、`src/custom-agents.ts`、`src/agent-registry.ts`、`src/project-trust.ts` 与共享普通派发校验。保留 `/agents` 与 `/forge-pool`，不为每个角色注册命令。
- 不改变 `forge-workflows` 的批准、唤醒、验收和调度规则，不改 `desktop-use`、角色文件格式或配置 TUI 行为，不复制 ZCode RPC 或引入外部服务。仅提出约定，不授权实现、安装、发布或修改真实 `~/.pi`。
