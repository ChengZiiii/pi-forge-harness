## Why

Pi Forge 0.5.0 的角色面板和多处默认列表缺少 find、ls。用户在 Pi Web 遇到频繁读取审批；已知 Forge 搜索每次重建授权集合且会检查项目外 Git 忽略配置，具体弹窗来源仍需实测。

## What Changes

- 0.5.1 同版补齐七项内置工具，统一选择、默认、通配、预览及派遣；已有显式列表不扩权。
- 在 /agents 设置中增加标准、会话信任、自动批准只读操作、YOLO。默认标准，不启用 YOLO 也要消除重复 Git 配置审批。
- 统一主会话与 Worker 的 Forge 权限询问，区分权限与用户决策；保留后台当次确认、角色禁用、计划和时限约束。
- 验证 Pi TUI 与 Web 所用的 RPC 链路，分清 Forge、宿主、客户端各自产生的提示；不声称关闭第三方弹窗。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 内置工具目录、授权模式和外部读取确认的作用域与生命周期。

## Impact

涉及角色配置、权限解析、派遣、设置和搜索授权、双语文案、测试与 README。不改 Pi 或 Web 客户端，不接管模型请求。默认及通配可用工具将新增 find、ls，需说明升级差异。

## Depends on

0.5.1 第二项。在 `unify-worker-harness-runtime` 实测通过后复用其会话与尝试边界，遵守其 design 执行总约定。基于已发布但未归档的 `bound-shell-and-accelerate-search`，先归档该项，再合并本增量；不依赖 `add-contextual-slash-menu`。实施不要求先归档。Git 忽略元数据授权归本项，glob 过滤语义与快路径归下一项 `accelerate-native-project-search`；两者共用同一授权判定。
