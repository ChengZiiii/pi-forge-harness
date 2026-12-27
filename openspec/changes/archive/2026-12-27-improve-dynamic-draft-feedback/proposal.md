## Why

用户在 0.9.1 连续收到 source.kind 与 $.final 的笼统错误，未得到原生预览。内存探针还发现可通过准备的条件可能不被执行器接受，且完整预览漏掉模块写入范围。

## What Changes

- 在模型实际可见的工具、原生 Skill 与校验回执中给出一致、可纠正的准备契约。
- 区分有效方案、缺失固定检查、只读试算；对验收、产物、技术修订给出能继续的准确路径。
- 披露动态选择的路径与改版差异，自动预览不抢输入、不混淆版本。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `dynamic-workflow`: 可修正的编排诊断、证据与修订语义。
- `workflow-terminal-inspector`: 准备预览的范围、版本及前台条件。

## Impact

Dynamic 工具、校验与解释器诊断、Skill 示例、预览和提交事件。不改执行授权、最终检查标准或默认工具加载。

## Depends on

无。与 fix-workflow-progress-and-settlement 共用运行模块，分别负责准备契约和在途结算。
