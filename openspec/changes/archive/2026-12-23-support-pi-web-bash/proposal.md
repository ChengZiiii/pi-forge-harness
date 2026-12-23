## Why

Pi Web 以扩展身份注册同名 Bash，Forge 仅在 session_start 接受 builtin，导致模型可能拿不到增强 Bash；同时当前 fail-closed 结算会让正常结束的 Worker Bash 因无法证明全部后代停止而长期未结算。用户限定只改 Forge，并决定采用成熟 Agent 的根命令/后台任务生命周期语义，不将整树停写证明作为普通完成前提。

## What Changes

- 利用公开扩展加载机制兼容 Pi Web，同名工具保留环境、用户开关与第三方优先级。
- 暴露实际工具来源与能力，在真实 Web 验证超时、后台、进度、取消和搜索。
- 将 Bash 生命周期结算改为成熟 Agent 的实用语义：前台根命令正常退出即按退出码报告完成或失败并结束该调用的 Worker 结算，不要求证明全部后代消失；符合超时转后台策略的命令继续运行并返回可跟踪任务，取消和停止执行尽力清理并如实报告任务状态。Bash 后代可能继续运行时不得把任务状态说成整树停写证明，也不得仅因缺少该证明而永久阻塞工作区或 Worker；任务丢失、超时和取消按其真实生命周期状态报告。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 修改 Pi Web 同名 Bash 接入、前台/后台生命周期和 Worker 终态结算；普通 Bash 结束不再要求整树停写证明。

## Impact

仅 Forge 的工具注册、执行适配、诊断、测试与文档；不修改 Pi Web、Pi SDK 或用户生产环境。

## Depends on

0.7.0 同版：redesign-permission-modes 和 use-native-ripgrep-search（审批和加速集成）；同版最后做端到端联验。 依赖由实施和归档时人工核对。
