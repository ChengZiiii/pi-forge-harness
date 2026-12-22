## Why

0.5.0 的 Worker 固定关闭扩展自动发现，但面板可选扩展，且只在主会话注册的新钩子不会进入 Worker。用户确定长期原则：Forge 是受管 Agent 的运行基础设施，角色选择能力，不能关闭管理。

## What Changes

- 0.5.1 第一项。用同一包提供核心运行时、主控、可选外部扩展三种职责；新建和恢复 Worker 只接入所需核心，不递归加载主控。
- 外部扩展按用户信任和最终角色配置选择，界面区分配置值、实际值与受限原因。不得因升级自动执行旧角色中此前没有执行的第三方代码。
- 建立后续权限、搜索、压缩共用的生命周期入口。此项验证钩子能真实运行，不提前实现 0.6.0 摘要功能。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 受管会话运行时与外部扩展隔离。

## Impact

涉及 extension-main、agent-runner、角色配置与预览、宿主 SDK 接入。保持单 npm 包、现有工作流、内存只读会话和持久会话，不改宿主。

## Depends on

以已发布的 `bound-shell-and-accelerate-search` 0.5.0 实装为基线；只增新要求，不改其未归档文本。不依赖 `add-contextual-slash-menu`。本项 design 的执行总约定适用于四项，后继项须核对实际前置证据而非仅依赖 CLI ready。
