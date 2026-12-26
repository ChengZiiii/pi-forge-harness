## Why

较长的嵌套 JSON 难以编写和定位错误。希望享受 TypeScript 的命名、类型提示与复用，同时保留现有执行、恢复和验证机制。

## What Changes

- 提供可选 TypeScript 声明式编写入口和带源位置的诊断，将可静态展开的表达翻译为已有版本化程序。
- 允许命名常量、类型化引用和可复用片段，提供与 JSON 同源的预览、保存和修订；不要求现有用户换语言。

## Capabilities

### New Capabilities

- `typed-workflow-authoring`: 编写、编译、诊断与等价性。

### Modified Capabilities

无。

## Impact

Dynamic 程序解析与模板、预览、发布包依赖。不是任意 TS 运行环境，不引入第二个调度器。

## Depends on

首版只依赖已归档 Dynamic v1。建议最后集成，按已落地的 add-dynamic-local-steps、add-dynamic-worker-pipelines 版本公开对应构造器，不把未实现能力列为可用。
