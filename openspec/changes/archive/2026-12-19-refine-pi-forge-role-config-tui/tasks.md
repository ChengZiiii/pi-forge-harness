# Tasks: refine-pi-forge-role-config-tui

> **Depends on**：`add-subagent-bidirectional-messaging` 排在本 change 之前。进入第 0 节前，人工核实其 A 双向消息及 B `/agent` 发现与选择两批实现、本地验收通过证据及最新工具面和角色身份基线，并取得本 change 的独立用户批准；保留以下所有既有门槛。OpenSpec 不自动执行排序，两个 change 各自 archive 前再核对顺序、证据与 `pi-execution` 合并结果。

> 基线：`feat/unify-forge-workflow-execution` / `dc791dd` / `pi-forge-harness@0.1.1`；目标仓库：`pi-forge`。
> 范围：一个 change，两个批次（A 配置安全与语义一致性、B 草稿与配置交互），两个独立验收关口。第三批统一配置中心不在本 change。
> 纪律：每个有行为变更的小项先复核旧代码/测试、写失败测试或探针、确认命中目标行为，再实施最小修改并复跑相关旧回归；不把历史截图或未运行测试当证据。配置路径零模型推理请求；真实派发另行按授权执行。
> 测试文件与离线夹具命名以现有仓库实际结构为准；下表候选模块名不强制文件数量，但目标对象、文档、存储、草稿与回执边界必须保持。

## 0. 基线与探针

- [x] 0.1 核对分支、提交、实际安装版本、授权范围及现有设计/规格/测试；输出 P0/P1/P2 到任务与验收矩阵映射备忘（核对命令退出码 0，工作树状态记录在案）
- [x] 0.2 用真实 Pi 1.10.0 宿主探针核对 `ctx.ui.select/input/editor/custom` 的返回值、Esc、重复 Enter、custom 关闭与焦点恢复；留存探针输出，不以模拟接口推测
- [x] 0.3 用临时角色验证当前加载/解析基线：BOM、CRLF、重复键、缺省 Tools、空数组、内置覆盖、disabled、旧兼容字段（记录解析与运行时结果对照）
- [x] 0.4 在 Windows 临时目录探测同名竞争、文件被占用、符号链接/junction、大小写别名、替换/删除竞争；记录可保证与不可保证边界，决定 A3 串行化与拒绝策略
- [x] 0.5 建立两个 P0 的最小失败复现：同名双副本启停误写、CRLF/非首行/正文文本 enable-disable；确认失败命中目标行为并记录原始文件摘要

## 1. 批次 A：目标身份与宿主上下文（A1）

- [x] A1.1 先补列表到详情测试：项目/全局同名副本内容与 enabled 相反时，详情和菜单依据选中副本，而非生效注册表（新增测试失败后转绿）
- [x] A1.2 建立 `RoleTarget` 身份与解析：明确 Built-in/Project/Global、path、realPath、root、cwd、trust、existence 与原始字节摘要（单测覆盖双副本、cwd 与 process.cwd 不同、路径别名）
- [x] A1.3 角色操作从宿主 `ctx.cwd` 与 `getAgentDir()` 建立环境并复用 `resolveProjectTrust(ctx)`；禁止终点按名称重新 `findAgentFile`，禁止路径依赖 `process.cwd()`（`agent-file-helpers.test.ts`、`commands-agents.test.ts` 通过）
- [x] A1.4 `showAgentDetail` 从选中副本文档读取 enabled/description/model，并单独展示当前生效来源与 shadowed 状态；内置身份用真实内置定义识别，不依赖覆盖后 `isDefault`（`agent-list-views.test.ts`、`ui-agent-detail.test.ts` 通过）
- [x] A1.5 核验无 UI、不可信项目、编辑期间信任/cwd/目标根变化路径：不读取不可信项目正文与 Skills、不允许写项目角色、旧确认失效、全局角色仍可管理（单测覆盖并记录）
- [x] A1.6 真实终端 T01/T02/T03 验收并记录截图、操作序列与磁盘摘要（见第 8 节矩阵）

## 2. 批次 A：文档解析、序列化与共用校验（A2）

- [x] A2.1 先建 YAML round-trip 失败用例与夹具：未知字段、嵌套 validators、旧兼容字段、注释、正文含 `enabled: false`/`---`、冒号/井号/引号/中文/布尔外观文本（测试先失败）
- [x] A2.2 建立 `RoleDocument` 解析：保留原始字节、BOM、LF/CRLF、frontmatter 边界、YAML 映射、正文及尾部换行、未知字段、解析诊断；禁止整份 Markdown `includes()`/简单正则判断 enabled（`role-document` 单测覆盖 LF/CRLF/BOM/非首行/重复键）
- [x] A2.3 实现结构化、保守更新：只修改用户触碰的键，保留未知合法字段、正文原始字节、BOM、换行与注释；序列化无变化时不重写（round-trip 单测通过）
- [x] A2.4 候选内容写入前经 Pi 原生解析器与角色配置校验双重复验；坏 YAML/重复键/非映射/未闭合 frontmatter 拒绝结构化写入并提供高级编辑修复路径，取消后原始字节不变（测试覆盖）
- [x] A2.5 实现 Enable/Disable 的结构化幂等逻辑与内置纯禁用 stub 识别：仅确认干净 stub 才允许受保护删除恢复内置；自定义 `enabled: false` 文件不得删除；已是目标状态 no-op（测试覆盖）
- [x] A2.6 提取共用基础字段校验，区分蓝图严格白名单、新建、旧角色兼容编辑、纯禁用 stub 四种策略；旧未知合法字段保留，已知无效值明确诊断并可修复（`agent-blueprint.test.ts`、`custom-agents.test.ts`、`forge-pool.test.ts` 通过）
- [x] A2.7 前移名称/重名/路径/字段诊断：长度 ≤100、路径分隔、`..`、控制字符、Windows 保留名、尾随空格/点、大小写冲突、同作用域重名、跨作用域同名提示、内置同名覆盖说明；合法旧名称不失效（测试覆盖）
- [x] A2.8 修正 `max_turns`（继承 vs 非负整数，保留 0）与 `prompt_mode`（append/replace 可见，既有值保留，新默认 replace）校验与序列化（测试覆盖）
- [x] A2.9 若引入 YAML 直接运行时依赖，声明到 `package.json` 并验证隔离安装候选包可加载；若不新增依赖，记录所用结构化方案及兼容性证据（安装/加载命令退出码 0 或设计决策留档）
- [x] A2.10 真实终端 T04/T05/T06 验收并记录证据

## 3. 批次 A：受保护文件操作（A3）

- [x] A3.1 建立 `RoleStore` 存储层边界，UI 不直接 `writeFile/unlink/rename` 角色文件；为 Create/Update/Enable/Disable/Eject/Delete/Reset 分别建冲突失败测试（测试先失败）
- [x] A3.2 实现创建协议：确认后建目录、复查可信根/父目录/目标路径、拒绝链接/越界/身份不明/同名变化、排他创建、失败中断清理与状态报告（真实临时文件测试通过）
- [x] A3.3 实现更新协议：原始字节版本摘要、提交前真实路径/文件身份/信任复核、候选复验、同目录唯一临时文件安全替换、替换前复查、写后复读；失败不降级截断（真实临时文件与竞争信号测试通过）
- [x] A3.4 将 Enable/Disable/Eject 接入结构化文档与安全存储，移除字符串/正则 frontmatter 修改；重复确认至多一次文件操作（测试覆盖重复提交与幂等）
- [x] A3.5 将 Delete/Reset 纳入版本、真实路径与信任保护；Reset 只删选中覆盖副本，准确报告删除后实际生效来源（含全局覆盖场景；测试覆盖）
- [x] A3.6 删除检测到外部变化后直接覆盖的路径；外部替换/删除/重定向拒绝旧基线提交，保留可恢复草稿或状态，不操作其他副本（测试覆盖）
- [x] A3.7 根据 0.4 探针结果落实进程内串行化/拒绝不安全操作策略，验证文件占用、失败清理、临时文件不遗留与最小草稿保留；记录无法保证的系统边界（单测/夹具通过且边界有说明）
- [x] A3.8 真实终端 T02/T04/T07/T08 验收并记录操作前后两个副本摘要、磁盘内容、reload 次数与临时文件状态

## 4. 批次 A：工具权限、模型能力与保存回执（A4–A6）

- [x] A4.1 建立缺省工具、显式 `none`、具体列表、通配符、拒绝列表对照测试；修复 `general-purpose` 显示为 `none` 的语义和空数组持久化（`agent-types.test.ts`、列表/详情测试通过）
- [x] A4.2 修复 Eject：缺省全工具优先省略 tools 或写合法列表，不生成 `tools: all`；旧 `tools: all` 不自动扩权，展示修复建议并确认后转换（`agent-actions.test.ts`、配置校验测试通过）
- [x] A4.3 Read-only 预设写入受支持只读工具集合并显式 `extensions: false`；预览区分声明权限/计算权限/被禁止工具及原因，不把声明等同于实际扩展加载（`agent-wizards.test.ts`、`role-resolution.test.mjs`、Plan Mode 回归通过）
- [x] A4.4 验证 Eject 后角色关键有效配置与原内置角色相符；无法表达的内置专属属性明确披露，不静默宣称完全等价；disabled/不可用角色不显示为可派发（测试与 T09/T10 证据）
- [x] A5.1 先用真实 Pi 1.10.0 `getSupportedThinkingLevels(model)` 建立宿主能力对照测试（覆盖 reasoning=false、无 map、部分映射、`off: null`、`xhigh/max` 未映射/已映射）
- [x] A5.2 实现精确模型识别与可用性判定：按首个 `/` 分割并保留多段 modelId，区分存在/可用/无法核实/已知不可用，固定模型不用模糊搜索证明（`model-resolver`/新适配模块测试通过）
- [x] A5.3 统一创建、结构化编辑与高级 Markdown 的模型与 thinking 校验；区分 inherit/off/支持/不可用/未验证；替换向导当前不完整的 map 遍历算法（测试覆盖）
- [x] A5.4 实现换模型后重验、只改 thinking 不重选 Provider/Model、切回继承清理旧固定模型及绑定无效等级但保留合法单独 thinking、不静默降档（状态测试通过）
- [x] A5.5 按保存策略落实诊断：已知不支持阻止并定位字段；固定模型明确不可用阻止为已验证配置；目录异常允许明确确认保存未验证但不声称可派发；旧角色不可用模型可修复或禁用（测试覆盖）
- [x] A5.6 验证配置、预览、保存、校验全流程模型请求数为零（离线网络/Provider 计数断言为 0）
- [x] A6.1 定义保存回执结构（文件操作、重载、生效来源、目标状态、模型状态、下一步）与持久内存回执；测试覆盖保存成功但 reload 失败、未加载、禁用、被覆盖（测试先失败）
- [x] A6.2 统一手动保存后的 reload 上下文（cwd/信任显式传入）；重载后核实实际生效来源与关键配置，loader 无法证明副本解析成功时增加受控诊断（`agent-registry.test.ts` 等通过）
- [x] A6.3 实现仅重试 reload（不重写文件）、重试前版本核实、保存成功但 reload 失败不回滚、不覆盖第三方修改；删除/Reset/覆盖关系变化后回执准确（测试覆盖）
- [x] A6.4 保存反馈区分已生效、被覆盖、已禁用、未加载、解析异常、模型不可用/未验证，提供查看生效副本/继续修复/返回列表等操作（测试覆盖）
- [x] A6.5 真实终端 T07/T08/T09/T10/T11/T12/T13/T18（配置相关部分）验收并记录

## 5. 批次 A 关口（A7）

- [x] A7.1 两项 P0 所有正反例通过，并有失败复现到修复的测试证据（列出测试名与退出码）
- [x] A7.2 所有手动配置入口（Create/Edit/Enable/Disable/Eject/Delete/Reset 与 Markdown 高级编辑）均经过同一安全存储协议，无直接文件写入旁路（代码复核与测试证据）
- [x] A7.3 角色副本身份、内容解析、模型能力、只读权限、加载生效状态各有独立验证证据；无未解释的跨副本修改、权限扩大、配置丢失或错误成功提示
- [x] A7.4 真实 Windows Terminal + Pi 1.10.0 完成 A 批次相关 T01–T13、T18 配置相关场景；截图/日志脱敏并记录操作前后文件摘要
- [x] A7.5 类型检查、构建、相关无重试单测与离线夹具、OpenSpec 校验通过；A7 任一项不通过不得进入批次 B 正式页面改造（记录命令与退出码）

## 6. 批次 B：草稿、配置页与交互闭环（B1–B6）

- [x] B1.1 先建纯状态转换测试：各字段 Esc、上一步、无效输入、dirty/no-op、切换来源、明确放弃、重复 Enter；确认测试先失败
- [x] B1.2 实现 `RoleDraft` 内存模型：target/base/operation/字段/dirtyFields/rawEdit/diagnostics/焦点/预览版本/冲突状态；不写临时文件、不调用模型、不跨重启持久化（状态测试通过）
- [x] B1.3 实现统一取消/退出协议：子字段 Esc 返回配置页并保留其他草稿字段、当前未确认改动作废；Provider→Model 取消只回上一级；无效值停留原字段；脏草稿退出默认继续编辑，明确放弃前不清空（流程测试通过）
- [x] B1.4 实现恢复原值后的 dirty/no-op 判定，以及放弃后文件摘要和目录状态不变的断言（测试通过）
- [x] B1.5 新建与已有角色共用同一草稿控制器入口；保留原手动新建快捷路径并接入同一流程（测试覆盖两入口）
- [x] B2.1 实现结构化配置页：显示角色名、Modified、Editing 来源、Effective source/shadowed、Identity/Model/Permissions/Instructions/Advanced 分组与字段诊断定位（单元/离线 TUI 夹具通过）
- [x] B2.2 新建角色支持引导填写并可逐字段回改；已有角色完整预填，可独立编辑 description/model/thinking/Tools/Extensions/Skills/prompt mode/prompt/max turns（状态测试与夹具通过）
- [x] B2.3 保留高级 Markdown 编辑：合法原文回填同一草稿；原文解析失败保留可修正文本，不让结构化表单用旧字段覆盖未放弃原文（往返测试通过）
- [x] B2.4 分别测试模型切换与只修改 thinking 路径；选择不支持等级停留字段并保留之前输入，磁盘零写入（测试与 T11 证据）
- [x] B2.5 保留既有生成蓝图入口且不放入默认无模型手动流程；核对模型生成流程未被破坏（回归测试通过）
- [x] B3.1 先建轻量多选组件测试：焦点、滚动、选择集合、提交、取消、不因切换回顶部（测试先失败）
- [x] B3.2 实现 Tools/Skills 连续多选（`ctx.ui.custom` 复用 `tui-shim` 宽度/按键工具），展示已选数量、禁止原因、可用状态、键盘帮助（测试通过）
- [x] B3.3 明确 Skills 继承/禁用（`skills: false`）/明确集合/已配置未发现/目录不可验证/运行时限制；兼容旧字段按 loader 优先级保留或干净转换；取消不改变原草稿（测试通过）
- [x] B3.4 真实终端 T10/T16 验收多选焦点、滚动与禁用原因
- [x] B4.1 建立预览夹具：长中文提示词、超长模型名、LF/CRLF、空差异、删除、创建、大文件降级；确认测试先失败
- [x] B4.2 实现 Summary/Diff/Full content 三视图与滚动/翻页，可返回修改任意字段；精细 diff 超资源边界时提供完整旧/新内容浏览并明确降级说明（组件/夹具测试通过）
- [x] B4.3 所有手动变更接入确认绑定与重复提交保护：字段/原文/目标文件/信任/cwd/模型能力/作用域变化使确认失效；重复 Enter 至多一次写入（测试覆盖）
- [x] B4.4 实现冲突恢复页面：保留草稿查差异、重载并审阅、人工合并、放弃重载、返回编辑器；禁止直接覆盖/丢草稿/换基线继续覆盖；人工合并以最新磁盘为基础并重新预览（测试覆盖二次冲突与中途取消）
- [x] B4.5 在预览与回执中展示完整保存结果、未验证项、限制与后续恢复操作；复用 A6 回执模型（夹具测试通过）
- [x] B4.6 真实终端 T07/T08/T13/T15/T17 验收预览审阅与冲突恢复
- [x] B5.1 先建列表失败测试：初次搜索可达、删除后刷新无幽灵、图例不可选、选中记忆不改变排序、长中文/模型名宽度（测试先失败）
- [x] B5.2 分离角色集合、可选行、状态栏、帮助与图例；使用稳定目标标识；实现作用域切换、查询、选中目标、滚动偏移与排序状态（状态测试通过）
- [x] B5.3 刷新重新读取角色；保留查询/作用域/仍存在的选中副本；删除当前项选相邻有效项或显示空态；空态提供新建/刷新/切换来源/清空搜索（测试覆盖）
- [x] B5.4 按实际终端宽度处理长名称与中文，窄终端切紧凑显示且完整信息可从详情查看；不因 resize/重复按键错误选择或关闭（宽度/按键测试通过）
- [x] B5.5 真实终端 T01/T16/T17 验收列表、搜索与 60×24 窄终端
- [x] B6.1 `/agents` 提供统一 Role Pool 入口，`/forge-pool` 直达同一编辑流程；保留手动新建快捷路径但接同一草稿控制器，避免两个菜单循环争抢 re-entry（命令测试通过）
- [x] B6.2 统一 Project/Global/Built-in、Enabled/Disabled/Shadowed 等术语；`/agents` 运行面板、查看对话、定时任务、设置、生成蓝图入口不回归（回归测试通过）
- [x] B6.3 更新受影响的离线驱动与使用说明，保留业务不变量（拒绝错误名称、取消零写入、中文正确落盘等），只更新旧导航假设并强化可见性证据（夹具/文档核对通过）
- [x] B6.4 真实终端 T01/T14/T19 验收双入口与旧功能回归

## 7. 批次 B 关口与最终验收（B7）

- [x] B7.1 所有 P1 问题拥有对应通过证据，约定纳入的 P2 项完成（P1-1 至 P1-9 与范围表逐项核对）
- [x] B7.2 双入口手动新建与既有角色编辑使用同一草稿与提交协议；无需 Markdown 即可完成主要字段配置，高级 Markdown 路径不绕过校验和版本保护（代码复核与测试证据）
- [x] B7.3 可全键盘完成新建、回改、取消、错误恢复、预览、保存与核实；长中文、窄终端、空态、多次切换、冲突均不丢配置（真实终端证据）
- [x] B7.4 真实 Windows Terminal + Pi 1.10.0 完成 T01–T19 全部适用场景；涉及真实推理的 T11/T18 使用 Group Flash 并按凭据边界单独运行，配置场景零模型请求（记录构建来源、请求数、操作与截图）
- [x] B7.5 强制回归：A06 实际自定义角色派发/配置漂移/权限、P03 批准执行与过期确认、F04 Crew/Swarm 控制、U01/U02/U03 入口/窄窗/异常/面板；触及共享权限或派发解析时扩展 A/P/F/G 用例（测试退出码与证据）
- [x] B7.6 质量门禁实际运行并记录：`npm run typecheck`、`npm run build`、主 vitest 无重试、forge-tools/workflows 配置 vitest 无重试、`node --test tests/*.test.mjs`、`openspec validate refine-pi-forge-role-config-tui --strict`、`openspec validate --all`（命令与退出码；执行前按动态加载纪律读对应阶段文档）
- [x] B7.7 核对最终完成定义：四件套有效且用户已批准、A7/B7 通过、P0/P1 与所选 P2 逐项闭环、无意外模型请求/磁盘修改、无冲突直接覆盖路径、保存/重载/生效/可用分别可核实、真实终端与 Group Flash 必要派发有证据、跳过项按 D6 记录缺口/原因/补跑方式/责任人、一次性探针归档到 `archive/<日期-主题>/`（核对记录留档）
- [x] B7.8 发布、官方安装终验、用户重启确认、OpenSpec archive、git push 均在另行获得用户授权后执行；本 change 完成不自动触发上述动作（确认未越权执行）

## 8. 真实终端验收矩阵

环境必须分开：离线自动化层用真实 Pi 1.10.0 宿主 + 离线模型/临时 HOME/独立数据目录/网络守卫；真实终端层用真实 Windows Terminal + Pi 1.10.0 全屏 TUI，独立临时 HOME/USERPROFILE/APPDATA/LOCALAPPDATA、独立 agent-dir/session/Forge 数据目录与测试项目，显式核实 Pi 可执行文件与候选扩展路径，不触碰正式 `~/.pi`。真实模型派发（T11/T18）与零网络配置测试分开运行；临时凭据不归档，截图日志脱敏。

| 编号 | 场景与操作 | 必须观测的结果 | 批次 |
|---|---|---|---|
| T01 | 从 `/agents` 与 `/forge-pool` 分别进入角色池，查看相同角色并返回 | 来源、值、可用操作一致，返回路径正确，不出现菜单争抢 | A/B |
| T02 | 项目、全局创建同名角色，内容及 enabled 相反，分别编辑与启停 | 操作只改变选中副本，另一副本摘要不变；详情和菜单依据选中副本 | A |
| T03 | 不可信项目、可信项目、宿主 cwd 与进程 cwd 不同，编辑期间撤销信任 | 未授权项目不被应用或写入，全局操作不误落项目，旧确认失效 | A |
| T04 | LF、CRLF、BOM，非首行 enabled、已有 true、正文含同名文字，反复启停 | 无重复键、正文不变、再次执行幂等、实际状态正确 | A |
| T05 | 重复键、坏 YAML、未知字段、嵌套 validators、注释及旧角色 | 错误文档不误写；合法未知数据保留；高级修复可恢复 | A/B |
| T06 | 名称路径穿越、过长、大小写重名、Windows 保留名、描述含冒号和井号 | 错误在相关字段即时提示，合法特殊字符重新加载一致 | A |
| T07 | 编辑期间用另一编辑器修改文件，分别取消、重载、人工合并、二次冲突 | 没有直接覆盖入口，外部改动不丢失，草稿可恢复，合并后重新预览 | A/B |
| T08 | Delete、Reset、Eject、创建前插入外部修改或同名文件 | 版本变化阻止操作；正常 Reset 报告真实回退来源 | A/B |
| T09 | 查看 general-purpose、空工具、自定义工具、Eject 后重新加载 | 默认全部与 none 区分正确，不生成 `tools: all`，权限无静默扩大 | A |
| T10 | Read-only 预设、Tools 连续切换、只读角色覆盖、Plan Mode 正反例 | 只读配置满足实际检查；不合法权限不被授予；多选位置稳定 | A/B |
| T11 | Group Flash 下选 off，再选 low；只修改 thinking；更换模型再切继承 | off 不受支持时停留原字段，其他输入不丢，合法等级与实际能力一致 | A/B |
| T12 | 模型目录为空、读取失败、模型不存在、固定多段 modelId、旧角色不可用模型 | 显示真实不可用或未验证状态，不模糊替换，不发起推理请求 | A |
| T13 | 保存后正常生效、全局被项目覆盖、保存禁用角色、人工制造 reload 失败 | 写入、重载、生效分别报告；仅重试 reload 不重新写文件 | A/B |
| T14 | 手动新建流程每个字段按 Esc，进入上一项，修改后取消，脏草稿切换来源 | 已确认字段保留，默认保护草稿，明确放弃后零写入 | B |
| T15 | 既有角色结构化编辑、Markdown 往返、长提示词预览、任意字段回改 | 同一草稿连续演进，原文与结构化状态一致，预览内容可完整审阅 | B |
| T16 | 首次搜索、无匹配、清除、刷新、进入详情返回、删除当前项、连续选择 Skills | 查询和稳定选择保留，无幽灵条目，图例不可选，多选不回顶部 | B |
| T17 | 60×24 窄终端、常规终端、长中文及超长模型名、resize、重复 Enter/Esc | 关键操作不被截断，完整内容可达，重复输入不产生二次写入 | B |
| T18 | 真实 Group Flash 角色派发，使用受控 proof 文件，验证固定模型、thinking 和 Read-only | 实际请求与会话使用目标角色和等级，获准读取成功，未授权写入拒绝 | A/最终 |
| T19 | 返回 `/agents` 运行面板、查看子代理、设置、既有生成入口、工作流操作 | 原有功能可达，角色编辑不误启动任务或改变审批状态 | B/最终 |

每行至少保留：当前构建来源与版本、操作序列、预期与实际结果、正例与反例、截图或终端记录、涉及磁盘的操作前后摘要、涉及推理的实际请求次数与有效模型、失败后的复验结果。只看提示文字不能证明零写入或真实生效。

## 9. 需求追踪与防漂移

| 评审项 | 责任任务 | 真实终端证据 |
|---|---|---|
| P0-1 | A1、A3 | T02、T03 |
| P0-2 | A2、A3 | T04、T05 |
| P1-1 | B1、B2 | T11、T14 |
| P1-2 | B2 | T15 |
| P1-3 | A4 | T09、T10、T18 |
| P1-4 | A5 | T11、T12、T18 |
| P1-5 | A2、A5、B2 | T05、T06 |
| P1-6 | B4 | T15、T17 |
| P1-7 | A3、B4 | T07、T08 |
| P1-8 | A1、A6 | T03、T13 |
| P1-9 | B5 | T16、T17 |
| P2 本次范围 | B2、B3、B5、B6 | T01、T14、T16、T19 |

每项任务完成时追加实测记录，格式：

```text
证据：基线/分支/构建=实际值 | 范围=任务与场景编号 | 命令=可重跑命令及退出码 |
观测=预期与实际、修改前后差异 | 定位=测试名或脱敏记录位置 | 后续=下一项或阻塞
```

未完成任务使用进度记录，保留原始失败，不将预期失败写成功能通过。

必须停止并返回修订约定的情况：

1. 发现需要改变真实派发、权限上限、排队重验或工作流审批语义。
2. 发现必须迁移或批量改写用户原有角色文件。
3. 发现必须扩大不可信项目的读取或写入权限。
4. 发现需要引入持久化草稿、远程服务或跨文件事务。
5. 发现现有文件系统操作无法满足约定的安全边界。
6. 发现需要触碰真实用户配置、凭据、安装或生产账户。
7. 发现用户期望由“完善角色配置”扩大为“重做整个配置中心”。

P0、配置丢失、权限扩大、真实终端主路径和冲突保护是强制关口，不能用 D6 挂账替代通过。

## 10. 是否纳入统一配置中心的用户决定（实现前需确认）

- [x] U1 用户明确确认本 change 仅做批次 A+B、不包含第三批统一配置中心；若用户要求纳入，则停止并修订约定与任务范围（用户决定记录在案）
  - 决定记录（2026-12-19）：用户确认不做统一配置中心；`/agents` 轻量总览与删除 `/forge-pool` 另行处理（新 change），本 change 保持批次 A+B。
- [x] U2 用户明确确认模型目录无法核实时的推荐默认策略：允许高级模式明确确认后保存未验证配置但不声明可派发，已知不支持的模型/等级组合必须阻止；若用户另定策略则修订规格与任务（用户决定记录在案）
  - 决定记录（2026-12-19）：用户明确选择 B，保留既有实现与规格（未验证配置经高级模式明确确认后可保存但不声明可派发；已知不支持的模型/等级组合必须阻止）。

## 11. 实测证据记录（2026-12-18 闭环）

> 说明：以下为各任务组的实测记录，合并自归档证据；`U1`/`U2` 已于 2026-12-19 记录用户决定（见 §10）并勾选。完整脱敏报告与机器可读汇总见 `archive/2026-12-18-role-config-real-tui/README.md`、`archive/2026-12-18-role-config-real-tui/evidence/final-verification.json`。未执行 archive/publish/install/commit/push。

证据：基线/分支/构建=HEAD `dc791dd7121fc040e4b2a6ef6a023e2f4325325c` / `feat/unify-forge-workflow-execution` / `pi-forge-harness@0.1.1` + Pi 1.10.0（工作树保留预存变更，未 reset/覆盖） | 范围=0.1–0.5 基线与探针 | 命令=`node archive/2026-12-18-role-config-probes/probe-0.1-baseline.mjs` 至 `probe-0.5-p0-repros.mjs`，均退出码 0 | 观测=真实 Pi `ctx.ui` 原语返回值与重复 Enter/Esc 行为实测；BOM/CRLF/重复键/缺失与空 tools/enabled/正文撞文本解析基线；Windows 创建/更新占用/junction/大小写别名竞争边界；双 P0 旧算法失败与结构化路径修复的前后 SHA-256 复现 | 定位=`archive/2026-12-18-role-config-probes/README.md`、`evidence/probe-0.1…0.5*.json` | 后续=批次 A 实施。

证据：基线/分支/构建=同上 | 范围=A1.1–A1.6、T01/T02/T03 目标身份与宿主上下文 | 命令=`npx --no-install vitest run --retry=0` 中相关套件；真实终端脚本 `archive/2026-12-18-role-config-real-tui/t03-verify.mjs`（退出码 0） | 观测=`RoleTarget` 区分 Built-in/Project/Global、真实路径、信任与原始摘要；详情/菜单依据选中副本而非生效注册表；不可信项目零读取/零写入、可信项目仅写选中副本、宿主 cwd 与进程 cwd 不同时仅写宿主项目角色，`t03-verification.json` 20/20 checks 通过且零网络/Provider 日志；截图 189–216（含 205b） | 定位=`test/role-target.test.ts`、`test/role-store.test.ts`、`test/role-operations.test.ts`、`test/role-config-ui.test.ts`、`test/role-config-flows.test.ts`、`archive/2026-12-18-role-config-real-tui/evidence/t03-*.json` | 后续=T03 单次真实会话内编辑期间撤销信任按 D6 记录（缺项/原因/覆盖/补跑见 README 与 evidence JSON）。

证据：基线/分支/构建=同上 | 范围=A2.1–A2.10、T04/T05/T06 文档解析/序列化/共用校验 | 命令=主 vitest 无重试（退出码 0）；真实终端 T04/T05/T06 截图 17–38、40–45、78–82 | 观测=保留 BOM/换行/注释/未知字段/正文字节，仅改动用户触碰的键；CRLF 与非首行 `enabled` 结构化启停幂等；坏 YAML/重复键/未闭合 frontmatter 修复路径可用；名称/重名/保留名/特殊描述即时诊断与重载一致；`max_turns=0` 与 `prompt_mode` 规则测试覆盖 | 定位=`test/role-document.test.ts`、`test/role-draft.test.ts`、`test/role-operations.test.ts`、`archive/2026-12-18-role-config-real-tui/screenshots/17–38*.png` 与根目录 `40–45*.png`、`78–82*.png` | 后续=批次 A 存储层实施。

证据：基线/分支/构建=同上 | 范围=A3.1–A3.8、T02/T04/T07/T08 受保护文件操作 | 命令=主 vitest 无重试（退出码 0）；真实终端 T07/T08 截图 99–120、T02 截图 04–16 | 观测=`RoleStore` 串行化与版本摘要阻止覆盖；创建排他/更新替换/重读/清理临时文件；外部修改/删除/竞争被版本冲突阻止并保留外部内容；T02 双副本只改选中副本且另一副本摘要不变；Reset 只删选中覆盖副本并报告真实回退来源；T07 二次冲突与人工合并基于最新磁盘重新预览；T08 stale Delete 冲突重载无写入 | 定位=`test/role-store.test.ts`、`test/role-operations.test.ts`、`test/role-config-flows.test.ts`、`archive/2026-12-18-role-config-real-tui/README.md` | 后续=工具权限/能力/回执实施。

证据：基线/分支/构建=同上 | 范围=A4.1–A5.6、T09/T10/T11/T12/T18（配置相关） | 命令=主 vitest 与 `node tests/offline/tui-u02.mjs`、`tui-u-edge.mjs`（均退出码 0）；真实 T09/T10/T11/T12 截图 63–77、54–62、217–233 | 观测=缺省全工具与显式 `none` 区分、Eject 不生成 `tools: all`、Read-only 预设写入只读工具集并关扩展；真实 `getSupportedThinkingLevels(model)` 能力对照；T11 在 Group Flash 下拒绝 `off` 并停留原字段、保存 `low`、仅改 thinking、切换模型回继承提示未验证且凭据零模型派发（`t11-verification.json`：`request_intents=0`/`attempts=0`，无 session 请求日志）；T12 空/不可用/多段 modelId 不伪装可用、零推理；T10 多选焦点稳定、取消保留草稿 | 定位=`test/agent-types.test.ts`、`test/agent-actions.test.ts`、`test/agent-wizards.test.ts`、`tests/role-resolution.test.mjs`、`test/role-draft.test.ts`、`test/model-capability.test.ts`、`archive/2026-12-18-role-config-real-tui/evidence/t11-verification.json` | 后续=保存回执与 T18 真实派发。

证据：基线/分支/构建=同上 | 范围=A6.1–A6.5、T07/T08/T09/T10/T13/T18 保存回执与统一重载 | 命令=主 vitest 无重试（退出码 0）；`archive/2026-12-18-role-config-real-tui/t18-verify.mjs` 退出码 0；真实 T13 截图 121–124、T18 截图 234–240 | 观测=回执区分成功生效/覆盖/禁用/未加载/能力未验证；reload 仅重试不重写；T13 全局覆盖回执显示 disabled/shadowed；T18 真实 Group Flash 派发 2 次请求均 `magpie/group/flash` + `thinkingLevel: low`，仅 2 次 `read` 调用零写工具，精确读出 `t18-proof-7f3a9c\n`，`forbidden.txt` 不存在，角色/设置/proof 摘要不变，账本 1 run/1 task/1 attempt stopped=1/1 request reported/1 completed receipt `resultHasProof=true`（`t18-verification.json` 24/24 checks） | 定位=`test/role-receipt.test.ts`、`test/role-config-flows.test.ts`、真实 T13 截图 121–124 与 `archive/2026-12-18-role-config-real-tui/README.md`、`evidence/t11-verification.json`、`evidence/t18-verification.json` | 后续=T13 单次真实会话 deterministic reload 失败注入按 D6 记录（缺项/原因/测试覆盖/补跑见 README 与 evidence JSON）。

证据：基线/分支/构建=同上 | 范围=A7.1–A7.5 批次 A 关口、B1.1–B6.4 批次 B 交互/预览/列表/入口、B7.1–B7.8 最终验收 | 命令=主 vitest `--retry=0`（142 files，2130 passed/6 skipped）、`forge-tools` 配置 vitest（2 files/21 passed）、`workflows` 配置 vitest（3 files/53 passed）、`node --test tests/*.test.mjs`（106/106 pass）；`node tests/offline/tui-agents.mjs`（13 stages）、`tui-u02.mjs`（8）、`tui-u-edge.mjs`（6）、`tui-agents-dashboard.mjs`、`u03-panel-consistency.mjs`（9）、`plan-rpc.mjs`、`swarm-rpc.mjs`、`swarm-rpc.mjs --crew`、`surface.mjs`、`package.mjs` 均退出码 0；`npm run typecheck`、`npm run build` 退出码 0 | 观测=批次 B 草稿/取消/脏退出/多选/三视图预览/冲突恢复/列表搜索刷新空态/窄屏与双入口验收通过；真实终端 T01–T19 全部适用场景记录于 243 张脱敏截图与 `README.md`；收尾三处修复（预览重复警告去重、自身目标同名排除、向导无效名称预填）红→绿，最终闸口全绿；未发布/未安装/未修改真实 `~/.pi`/未 archive/commit/push，未触碰并发 `add-todo-list` | 定位=`archive/2026-12-18-role-config-real-tui/README.md`、`evidence/final-verification.json`、`evidence/cleanup.json`（`remaining: []`、`archiveCredentialFilesPresent: []`） | 后续=待用户对 OpenSpec archive/发布/安装/commit/push 另行授权；`U1`/`U2` 已于 2026-12-19 记录用户决定。
