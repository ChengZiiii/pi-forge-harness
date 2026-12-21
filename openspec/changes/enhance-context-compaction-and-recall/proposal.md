## Why

原生固定预留在长窗口触发很晚，摘要请求另建上下文，压缩后模型缺少受限的原文回查入口。用户要求在后端增强成本、质量和可恢复性，保持 Pi 的客户端与会话兼容。

## What Changes

- 0.6.0 第四项。只提供预留上下文和百分比两种策略（宿主缺省 16384、百分比初值 88%）。主子按各自模型计算。
- 支持跟随会话模型并尽力复用缓存，或指定宿主可用的独立摘要模型及思考档；校验窗口、摘要、费用、取消与回退。
- 生成有原始条目索引的结构化摘要，新增受限只读 `session_search`，利用 Pi 已保留的当前分支原文，不另建历史库。
- 保持手动、自动、溢出恢复、RPC、GUI 和卸载后原生续聊兼容。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 受管会话压缩策略、原生协议和历史回查。

## Impact

涉及 Pi SDK 扩展钩子、全局设置、角色有效模型选择、计费和会话 API。无需改 Pi、Pi Web、FrostPi 或引入第二个插件。不同模型可能产生不同摘要、延迟和费用，兼容指协议与生命周期而非相同文案。

## Depends on

在 `unify-worker-harness-runtime`、`unify-tools-and-permission-modes`、`accelerate-native-project-search` 的 0.5.1 集成门禁通过后执行；前三者的任务与验收记录不会被 0.6.0 替代。依照第一项 design 执行总约定，保留 0.5.0 的生命周期及权限约束。
