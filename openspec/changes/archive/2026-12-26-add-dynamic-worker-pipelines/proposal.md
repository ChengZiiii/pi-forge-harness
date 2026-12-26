## Why

现行 Dynamic 的 `map` 按输入顺序逐项展开、遇到慢项即在 `inFlight >= step.parallel` 处队头阻塞，且每次任务通过 `manager.spawn` 派发新 Worker；当运行时发现一批规模不定的工作项时，无法让多个生产与消费角色在有界缓冲上并行接力、复用同一 Worker 上下文连续处理，也无法按已验收结果把不同项路由到不同已绑定角色。

## What Changes

- 在版本化、静态限界的 Dynamic 程序中新增有界 Channel 与多生产消费流水线原语：生产者向命名 Channel 写入有界类型化项，消费者按已绑定角色从 Channel 取项并输出，支持多个生产者、多个消费者和跨阶段接力。
- 引入固定代理池：池成员仅来自可信 `bindings.roles` / `bindings.groups`，按结果值路由至已绑定角色；不新增角色自动选择、模型/供应商自动切换或升级，不新增审批环节。
- 消费者租约绑定单个 Worker 实例的上下文，在同一 Worker 内连续消费多个项直至租约结束；每项产生可验证的独立回执，不重复派工。
- 并发可在 `limits.parallel` 及 Channel 自身容量上限内调整，提供背压、公平取项、取消、暂停派发与中断重启语义，并纳入现有预算、席位、写保护与恢复对账。
- 简单 `map` 与现有 `stage` / `if` / `repeat` / `parallel` / `check` / `ask` / `hole` 语义保持兼容，不改变现有启动决定与最终检查。

## Capabilities

### New Capabilities
- 无

### Modified Capabilities
- `dynamic-workflow`: 新增有界 Channel、固定代理池、同 Worker 连续消费与按结果路由的要求；明确背压、公平、并发调整、取消/重启与不重复派工边界；不触及现有 `map` 与顶层决定语义。

## Impact

- 程序语法与静态校验：`src/forge/workflows/dynamic/data.ts`、`src/forge/workflows/dynamic/program.ts`（与 `add-dynamic-local-steps` 可能同改 `program.ts`，本 change 以独立新增 Requirement 隔离，建议先集成 `add-dynamic-local-steps`，不假设其有未归档条款）。
- 纯状态机与执行：`src/forge/workflows/dynamic/engine.ts`、`src/forge/workflows/dynamic/runtime.ts`、`src/forge/workflows/dynamic/dispatch.ts`、`src/forge/workflows/dynamic/recovery.ts`、`src/forge/workflows/dynamic/store.ts`。
- 绑定与展示：`src/forge/workflows/dynamic/bindings.ts`、`src/forge/workflows/dynamic/entry.ts`、`src/forge/workflows/dynamic/control.ts`、Dynamic Skill 与只读 Widget 摘要。
- 显式排除：不引入供应商自动退避或额度恢复，不改变 `openspec/specs/forge-workflows/spec.md`、`openspec/specs/workflow-launch-control/spec.md` 的授权规则。

## Depends on

无未归档前置。建议在 add-dynamic-local-steps 后合入共享解析器与引擎文件，两项规范分别追加，无归档顺序要求。
