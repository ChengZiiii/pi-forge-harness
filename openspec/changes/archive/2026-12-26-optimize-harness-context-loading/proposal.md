## Why

常驻工具的重复说明会增加每轮输入。先缩短说明、按需阅读指南，不改变工具可用性；只有用户选择后才尝试延迟工作流声明，避免额外往返或前缀变化成为默认成本。

## What Changes

- 工作流使用说明按需提供；普通请求不预装修复教程或历史。为后续按事件提供最小诊断保留边界，本项不实现唤醒。

- `/agents → 设置` 的「工具渐进披露」默认关闭，获准工具直达。开启且宿主支持时，参考 pi-mcp-adapter #772、#869，为适用的 Forge 工作流工具静态声明 `exposure: "deferred"` 和稳定 namespace，复用 Pi `tool_search` 进行单组或组合发现；斜杠直达。发现不批准、不启动、不切模式。
- 保留原名、参数、处理器与权限；Agent、todo、结果、消息、steer 按原条件常驻。缩短重复说明，保留有效角色目录、Computer 双工具、全局开关与 Skill。
- 仅用户开启时可为当前会话追加已注册、未被禁用的 Pi 内建 `tool_search`，不改宿主配置或关闭搜索，不管理第三方工具、MCP、Skill 索引或模型请求。详细操作复用原有帮助与 Pi Skill；不自建搜索器或重复注册 `forge_prepare`。可选优化不安全或不可用时保留宿主原面并说明原因，不阻塞默认路径和后续工作流。
- 用同版真实 Pi 和离线脚本模型验证首轮、前缀实测差异、增量与完整声明回退、恢复和 Worker 隔离；不承诺实际缓存命中。无模型升级、供应商切换或角色替换机制。

## Capabilities

### New Capabilities

- `harness-context-loading`: 默认精简说明、可选分组披露、权限兼容与可测量的前缀稳定性。

### Modified Capabilities

无。现行工作流、桌面、待办、派遣与客户端的业务契约不变。

## Impact

涉及 Forge 全局设置及双语菜单、工作流工具说明与原生发现声明、隔离测试及用户文档。不改 Pi 配置、模型配置、MCP、执行账本或历史格式；仅启用且有效时可能增加搜索往返。

## Depends on

- 保持实施及获准归档顺序：本项 → `unify-workflow-launch-and-control` → `add-dynamic-workflow`。下游依赖默认直达及可选原生发现的兼容接口，不要求延迟实际生效；未验证的可选能力单列，不代替默认路径验收。
- 无新增前置变更。`add-live-workflow-widget` 只读、无依赖；`add-contextual-slash-menu` 独占角色目录刷新；`unify-worker-harness-runtime`、`unify-tools-and-permission-modes` 分别负责 Worker 装配和授权，`enhance-context-compaction-and-recall` 负责压缩，搜索与 Shell 在研项不纳入分组。若先落地则按最新接口复核，后落地则回归本契约，不复写彼此增量。
