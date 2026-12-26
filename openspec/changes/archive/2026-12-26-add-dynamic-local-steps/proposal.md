## Why

现行 Dynamic v1 只有 `stage`/`if`/`repeat`/`map`/`parallel`/`check`/`ask`/`hole` 八类指令；读取文件、查 Git 状态、筛选排序结构数据都必须派给模型 Worker 或固定校验器，消耗模型回合与 Token，且 `check` 只回传 `{ok:bool}`，丢失退出码与可分支的事实。需要一组零模型、确定性的受限本地步骤，在不增加审批、不放宽权限、不重写引擎的前提下直接得到有界类型化事实。

## What Changes

- 在现有 v1 IR 中按有限枚举新增零模型确定性本地步骤（仅静态白名单字段，不引入表达式、任意 JS、eval、shell 或通用数据处理）：
  - 文件只读：`local.read` / `local.glob` / `local.grep`，仅限可信绑定声明的项目相对模块范围与固定字面匹配，输出受字节数、行数、条数和排序约束。
  - Git 只读：`git.status` / `git.diff` / `git.changedFiles` / `git.log`，仅限固定冻结参数与项目根，不接受用户或模型拼接的命令与路径。
  - 已声明检查器结果的受控消费：沿用冻结 `bindings.checks` 与 `runFrozenCheck`/`checkValue`，把真实退出码与退出状态投影为有界类型化值，供既有 `if`/`until` 按退出码与 `ok` 分支；非零退出仍按现行规则阻断，除显式处理的分支外不自动放行。
  - 结构化数据的有限枚举操作：`local.select` / `local.sort` / `local.unique` / `local.stats`，仅按固定字段路径与相等/数值比较、确定性并列次序执行，限定输入与输出规模。
  - 无派工片段试算：对只含纯本地只读算子的有界片段做类型与结果试算，只读预览、不派工、不跑检查、不建账、不请求模型，用于验证筛选、排序与退出码分支。
- 版本兼容：保留 `v:1` 与现有全部字段/场景，新增算子为 `v:1` 的追加式枚举；未使用新算子的旧程序字节级不变且预览一致；任何不兼容语法须另立 `v:2`，不得借新算子改写旧语义。
- 权限与控制沿用：继续由可信来源适配器冻结 `bindings`、模块路径、检查定义与项目根信任，沿用现有只读/命令权限判定、资源写保护、预算、恢复与证据链；本地步骤为只读且不得扩展授权，不新增用户审批，不改变 Solo/Crew/Swarm 角色绑定与模型切换禁令。
- 引擎边界：扩展 `Step` 类型联合、静态校验与纯转移中的确定性叶子求值，复用现有运行时与恢复路径，文件和 Git 读取在纯状态机之外执行，不重写引擎；与仅编译现有 IR 的 typed authoring 分开，本变更只定义 IR 与运行时语义，不改动 typed authoring 的编译契约。
- Token 控制：用有界类型化事实替代整段 Worker 文本回传，预览与试算只展示紧凑摘要与字段引用。

## Capabilities

### New Capabilities
（无；复用现有 `dynamic-workflow`，避免近重复 capability）

### Modified Capabilities
- `dynamic-workflow`: 新增“有限枚举的零模型本地步骤与无派工试算”要求，明确 v1 追加兼容、只读权限沿用、与通用数据处理/任意代码的边界；完整保留现有全部要求与场景（含“意外失败后的修订接续”对通用数据处理的排除）。

## Impact

- 代码：`src/forge/workflows/dynamic/` 下的 `data.ts`、`program.ts`、`engine.ts`、`bindings.ts`、`check.ts`、`runtime.ts`、`entry.ts`、`artifacts.ts`；`src/forge/tools/run-check.ts` 仅在需要只读结果投影时复用，不改其授权语义。
- 指南：`skills/dynamic-workflow/SKILL.md` 增补新算子与试算示例。
- 验证：`test/dynamic-*.test.ts` 与 `tests/offline/dynamic-rpc.mjs`、`tests/offline/tui-dynamic.mjs` 中受影响的静态校验、纯引擎与离线链路用例。
- 规格：`openspec/specs/dynamic-workflow/spec.md` 增量场景。

## Depends on

无未归档前置。与 add-dynamic-worker-pipelines 分开扩展步骤表，建议先合入本项；与 add-typed-workflow-authoring 共用已交付的 IR。
