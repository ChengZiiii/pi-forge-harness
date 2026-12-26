## Context

只读审查：安装包 pi-forge-harness 0.7.1 dist/forge/compaction-policy.js:133,165 与源码 compaction-policy.ts:330,373 一致。`reserve` 是初始策略；只有进入 `percent` 才补 88。compaction-settings.ts:1121 也默认预留。compaction-controller.ts:12,66,84 在空对象时跳过 Worker 覆盖、主会话结算和压缩前处理；:22–44 还会把存在其他扩展当成潜在摘要冲突。Pi 1.10.0 core/compaction/compaction.js:173–176 用严格大于比较。现有 compaction-rounds.mjs:76 显式写入策略和数字，不能证明首次安装有效。未读取用户设置，不能据此断言某次实际压缩的触发原因。

## Goals / Non-Goals

目标：首次安装即有可预测的 88% 阈值，显式选择得以保留；清除覆盖后不残留。非目标：接管 Pi 运行循环、修改宿主文件、切换摘要模型、调整保留量或重写设置系统。

## Decisions

- 原始值只表达覆盖，单一解析函数负责有效策略与来源。合法显式 strategy 优先；未指定策略时，旧 reserveTokens 存在则继续预留（两数并存也如此），否则使用 percent，数字缺省为 88。只设 percent 时使用该值。显式 reserve 且无数字时继承 Pi 逐模型预留。清除全部覆盖恢复百分比；选择继承 Pi 必须能持久表达，不能被去默认值逻辑删掉。非法输入不得当成合法缺键；沿用现有警告和安全回退。
- 主会话在既有可压缩边界检查，保留严格大于、去重、Pi 自动关闭、手动与溢出路径。Worker 以自身模型窗口计算。不要简单删除所有空对象判断：拆开阈值判断和摘要接管、缓存捕获；无摘要偏好时不因阈值生效而强制替换 Pi 摘要。区分无关扩展与真正的摘要接管，实有冲突按现行兼容规则让出并说明，不静默显示生效。
- `extension-main.ts:1072,1506` 完整加载调用 `settings.ts:1087`；`:948–979` 多数 setter 只处理存在的键。`agent-registry.ts:83–93` 调度为模块变量，false 后再应用空对象不会自动变回 true。核对完整加载、局部更新和会话切换的真实生命周期；只在完整加载时重算受影响字段，保留可信项目→全局→内置、环境禁用以及会话限额 0 的原义。局部更新不重置其他字段。Computer Use、工作流自动启动等默认关闭项不因此开启。

## 同类问题排查与实施边界

**已复现：完整加载被当作局部补丁。** 2026-12-25，在独立 Node 进程使用当前 dist、隔离 agentDir 与项目 `.pi/forgeharness.json`，调用真实 `applyAndEmitLoaded`、`AgentManager`、registry 和 runner 的 setter/getter（事件接收为空，不启动 Pi）。无全局配置冷启动 → 可信项目覆盖 → 同目录 projectTrusted=false → 删除测试文件再可信加载。两次加载均返回 `{}`，下表 22 项仍等于覆盖值。此为加载层实测，不代表已跑 Pi 会话切换。

| 分组 | 字段与本次冷启动参考值 |
| --- | --- |
| 并发和额度（7） | `maxConcurrent` 3、`perAgentTokenLimit` 0、`maxAgentsPerSession` 与 `maxTotalTurnsPerSession` 不限、`defaultMaxTurns` 30、`graceTurns` 5、`maxEndHookRevisions` 0 |
| 派工和调度（3） | `defaultJoinMode` smart、`orchestrationMode` single、`schedulingEnabled` true（受环境开关约束） |
| 展示（9） | `animationStyle` orchestrator、`uiStyle` premium、`showActivityStream`、`showTokenUsage`、`showTurnProgress`、`showAgentTopWidget` 均 true、`dashboardRefreshInterval` 750、`dashboardKeybindings` 与 `footerStatus` 原模块默认 |
| 提示与调试（3） | `promptCompressionLevel` balanced、`debugCapture` false、`debugCapturePaths` 按当前上下文解析的默认目录 |

这些是对照值，不再维护第二份常量表。`test/settings.test.ts:422` 明确要求空补丁不调用多项 setter，不能靠删除该测试解决。让 `applyAndEmitLoaded` 完整加载使用现有默认来源恢复已失效字段，保留 `applySettings` 局部调用约定。不要先重置再逐项覆盖：`agent-manager.ts:1709` 调并发会排空闲队列，应先算最终值，避免中途按旧权限或临时额度派工。`resetSessionUsage` 只清计数，不清限额。重载应同步动画、调度、菜单及限额通知基线，不产生用户编辑通知，不重置正在运行的预算。嵌套字段按原合并契约处理。

**已复现：环境限制写回偏好。** 独立进程 `PI_FORGE_SCHEDULE_ENABLED=0`，调用 `setSchedulingEnabled(true)` → `buildSettingsSnapshot` → `saveAndEmitChanged`（scheduling、隔离可信项目），收到成功提示但落盘 false。`agent-registry.ts:86` 返回受环境约束的实际值；`ui/settings-schema.ts:764` 用它反转，`ui/settings-snapshot.ts:32` 又以它保存。改为编辑并窄写偏好，另显实际值和受限原因；环境禁用时不得启动调度。`extension-main.ts:1519,1541` 先以全局状态建工具，项目在 session_start 才应用；`tools/agent.ts:520,750` 声明与运行分别取值，需核对项目覆盖在约定生效时点是否一致。

**需对照，不预判为故障。** 角色 `max_turns: 0` 在角色快照被归一化，执行端 `agent-runner.ts:1603` 仍能取原配置；对照普通 Agent、斜杠与排队后的实际轮次，不把 0 误判成继承，也不能突破上层硬限制。压缩界面显示尽量复用缓存，但空配置会跳过 Forge 捕获，核对 Pi 原生路径与显式偏好是否符合各自说明。语言、Computer Use、工作流预确认、渐进披露、权限和子代理模型分别按原规则重算或按需读取；未见同类残留，不增加开关、不强开实验功能。仅对发现差异的项增补针对性用例。

## Risks / Trade-offs

这会改变原本隐式继承 Pi 预留量的行为。256 Ki 窗口下 88% 的临界为 230686，Pi 预留 16384 时为 245760；较小窗口可能反而更晚。明确告知用户如何切回预留策略。回退只需选择预留或撤回本次代码，不写迁移、不改历史记录。