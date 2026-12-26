## Context

`src/forge/workflows/dynamic/` 当前以 `data.ts` 的 `ValueType`/`Step` 联合、`program.ts` 的 `parseProgram` 静态校验与预算估算、`engine.ts` 的 `advanceEngine` 纯转移、`runtime.ts` 的 intent/flight/ledger 编排、`check.ts` 的冻结检查器构成闭环。现有 `check` 仅向引擎提交 `{ok:bool}`，`stage` 是唯一能取得项目事实的叶子，导致简单事实查询也要派模型。详见 proposal.md 的 Why；行为契约见 `specs/dynamic-workflow/spec.md` 的增量要求。

## Goals / Non-Goals

**Goals:**
- 在现有 v1 封闭 IR 内提供有限枚举的零模型只读事实步骤与结构化数据算子，结果经既有 `parseResult`/`freeze` 类型边界进入 `if`/`map`/`parallel`。
- 让已冻结检查器的真实退出码可被显式分支消费，同时保留既有失败阻断与证据门槛。
- 提供决定前的无派工纯本地试算，并以紧凑有界投影抑制 Token 膨胀。

**Non-Goals:**
- 不重写引擎，不另建调度、恢复或账本路径，不新增任意代码、脚本、表达式、shell 或通用数据处理。
- 不新增审批、不扩权、不改角色绑定与模型切换禁令；不触碰并行的队列/角色池领域。
- 不改动 typed authoring：其职责仍是编译既有 IR，本变更只扩展 IR 定义与确定性本地求值。

## Decisions

1. **v1 追加式枚举，不升版本**：`program.ts` 的 `shape(program, "$", ["v", "limits", "body", "final"])` 不增必填字段，`program.v` 仍为 `1`；本项只在 `Step` 联合追加有限 `op`，保留同批其他变更已加入的可选字段，并对每个新 `op` 用现有 `shape()` 严格字段白名单校验。旧 v1 程序字节级不变；破坏兼容的语法一律另立 `v:2`。备选“新增 v:2”被排除，因为它会给所有既有来源适配与预览带来无收益的迁移成本。
2. **静态限界复用现有解码器**：`decode()` 的 64 KiB、JSON 深度 64、安全整数、重复/危险键检查继续覆盖新字段；新算子每个字段都是固定类型或固定枚举整数上限（读取字节/行、列表条数、Git 提交条数），在 `parseProgram` 中计入 `limits.steps`、`limits.attempts`、`limits.seconds`，不占 `limits.parallel` 派工席位。
3. **只读作用域沿用可信绑定**：文件与 Git 只读算子只接受 `bindings.modules`/可信来源声明的项目相对路径，复用 `check.ts` 的 `locate` 约束（逐段路径校验、拒绝符号链接、文件大小与目录限制）与 `realpathSync(project)` 根信任；不接受绝对路径、`..`、环境变量或模型输入拼接。纯本地只读算子不请求 `bash` 工具；运行期仍受 `resolvePermission` 与 `trustedCheckRoot` 约束，涉及冻结检查的算子完整沿用 `runFrozenCheck`/`checkValue` 的现有权限门（含非 `readOnly` 与 `getActiveTools().includes("bash")`）。备选“新增本地权限位”被排除，以免扩权与新增审批。
4. **检查器退出码显式分支**：`local.checkResult` 不重新声明入口/参数/工作目录，只引用 `bindings.checks` 中的冻结条目并复用已冻结的 `Fixed` 快照与 receipt 证据；从紧邻的 check 节点按实例引用已产生的回执，投影 `{ok:bool, exit:int}`，可用静态整数 `equalsExit` 得出布尔字段 `matched`。预检识别 check → local.checkResult → if 或循环 until 的显式处理链，只有以 `ok` 或 `matched` 为条件时才允许非零退出进入分支；裸 `exit` 不能作为布尔值，分支不改写最终检查结论；未显式处理的非零退出、超时、取消或终止未知维持现行阻断与写保护。
5. **结构化算子为固定枚举**：仅 `local.select`（按固定字段路径与相等或数值比较）、`local.sort`（按单字段数值/字典序，带原始下标决胜）、`local.unique`（按固定字段键）、`local.stats`（固定聚合 `count`/`sum`/`min`/`max` 于整数或字符串字段）。无谓词表达式、无自定义比较器、无通用 map/reduce；输入输出同为声明的 `ValueType`，经 `parseResult` 校验与冻结。
6. **无派工试算共用只读适配器**：普通预览只校验。显式试算由模型工具 dynamic_eval 和同源 /dynamic eval 入口触发，遵守现有工具发现与禁用规则。文件与 Git 由运行时只读适配器采集，Git 仅用固定只读子命令，关闭可选锁、外部差异程序和文本转换；纯引擎只消费有界数据。正式运行复用已有事件与检查点，重放读取已记录的结果而不重新采集。试算共享静态校验与采集，退出码分支只用给定类型化样本，不产生有效检查证据；不包含 `advanceEngine` 的 intent 持久化、`runtime.ts` 的 flight/ledger/模型调用或冻结检查执行，因此无法产生执行授权或副作用。试算结果仅返回有界摘要、截断标记与静态预算。
7. **受影响依赖定向重验**：仅重验静态校验、纯引擎、冻结检查、预算与离线 RPC/TUI 相关用例（`test/dynamic-program.test.ts`、`test/dynamic-engine.test.ts`、`test/dynamic-check.test.ts`、`test/dynamic-prepared-check.test.ts`、`test/dynamic-contract.test.ts`、`test/dynamic-fences.test.ts`、`test/dynamic-budget.test.ts`、`test/dynamic-recovery.test.ts`、`tests/offline/dynamic-rpc.mjs`、`tests/offline/tui-dynamic.mjs`），不回归队列/角色池领域。

## Risks / Trade-offs

- [风险] 本地读取成为越权通道 → 复用模块白名单、项目根信任与符号链接/大小校验；所有路径在项目内逐段解析，未知字段整批拒绝。
- [风险] 非零退出码被误判通过 → 保持 `checkValue` 证据校验与 `handled` 显式处理白名单，未处理一律阻断且不释放成功依赖。
- [风险] 有限算子被扩成通用数据处理 → 字段白名单 + 固定枚举参数 + 静态类型校验，拒绝表达式、回调与动态字段路径。
- [风险] 试算被误当作授权执行 → 独立只读入口，无 run ID、无 ledger、无 intent、无冻结检查或任意外部命令，允许受控 Git 只读查询；规格明文规定不构成授权。
- [风险] 大输出吃掉 Token → 统一字节/行/条数上限与截断标记，摘要仅携带声明类型字段。
- [风险] 与并行 change 冲突 → 不改调度席位、角色准入与队列文件；发现交叉改动即停止并交回协调。

## Migration Plan

纯追加、无需数据迁移或既有程序改写；旧 `v:1` 程序与已归档运行继续按原语义校验与恢复。实施顺序：类型与静态限界 → 纯本地只读求值 → 冻结检查退出码投影 → 无派工试算 → Skill 示例与受影响依赖重验。回滚只需撤销本次变更的文件，不触碰既有运行账本与版本历史。

## Open Questions

（无；范围、语法边界、权限沿用与重验集合均已在当前约定中确定）
