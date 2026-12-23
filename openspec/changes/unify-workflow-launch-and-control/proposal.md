## Why

用户已有外部约定时，应能直接选择执行方式和是否监督，而不必另建 Forge Plan。现有入口分开处理执行、挂载和唤醒，换方式或中途发言时，用户很难判断谁还能派工、何时继续、哪些证据仍有效。

## What Changes

- 为有通信权限且能返回主会话的受管 Worker 提供按需阻塞提问，覆盖普通派遣、Crew、Swarm 与后续 Dynamic。仅提问调用等待；主代理按问题 ID 答复，普通进度消息仍不唤醒，最终结果另交。复用已有会话、权限和取消通路，不另建持久问答系统。

- 普通执行和 Goal 均可在同一会话、同一获准任务内处理失败和未完成项。由主代理选择直接修复、返工或修订接续；不为此新建监督系统，不把修订当成任意新任务的启动许可。

- 定义与成果属于项目，活跃运行和 Goal 属于原会话。`/agents → 工作流` 支持 Plan、Crew、Swarm 以及后续 Dynamic 先保存、换主会话启动，按需查看最后记录。跨会话靠 Markdown、OpenSpec 和实际成果接续，不迁移运行、不建后台协调服务。

- 将外部 OpenSpec、指定文件、会话约定和 Forge Plan 的依据、审批与启动分开记录。Crew、Swarm 可独立准备；确认前零派发。统一斜杠、自然语言、工具、TUI、RPC 的普通执行、附加或恢复原 Goal、暂不执行选择，只问缺项。
- 自主启动默认关闭，建议提供有限预授权选项；不向简单请求推荐工作流，不限制正常子代理。普通执行在授权内自动推进，不靠隐式 Goal。
- Goal 限于所属会话，在会话内跟随目标而非执行方式。同对象排他交接，保留尝试、预算和证据；范围变化重审。区分用户介入、审批、后台等待、预算、阻塞与主动控制，明确暂停监督、暂停派发、取消的不同效果。
- 不引入模型升级机制，不通过角色替换、重试或恢复自动更换模型或供应商。

## Capabilities

### New Capabilities

- `workflow-launch-control`: 跨来源、跨入口的顶层启动决定、执行树归属、调度交接、控制原因和恢复协议。

### Modified Capabilities

无。沿用 `forge-workflows` 的一次决定、有限监督、两种调度、规划隔离与分层控制；只新增独立问答能力，不改变普通消息、Worker 限制与 Widget 的既有语义。

## Impact

- 涉及 `src/forge/workflows/`、受管 Worker 工具装配与通信、账本、调度与唤醒、扩展输入和工具适配、设置、文档及离线验证。不依赖 OpenSpec CLI，不改宿主。只供给 `add-live-workflow-widget` 只读数据；为 Dynamic 留顶层接口，不实现动态编排。
- Depends on: `optimize-harness-context-loading`。实施与归档均按 `optimize-harness-context-loading` → `unify-workflow-launch-and-control` → `add-dynamic-workflow`，各自须获相应授权。依赖上游默认直达接口，不依赖开启渐进披露；工具可见不代表审批。此稿待评审。
