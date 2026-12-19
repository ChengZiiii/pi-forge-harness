## Why

> **Depends on**：`add-subagent-bidirectional-messaging` 优先于本 change。须先完成该 change 的 A 双向消息及 B `/agent` 发现与选择两批实现和本地验收，复核其工具面及角色身份基线，再由用户另行批准本 TUI change 开工。OpenSpec 不自动执行此依赖；两个 change 各自 archive 前人工复核顺序、验收证据及 `pi-execution` 合并结果，归档仍需用户明示。本说明不改变下述 TUI 范围、行为或既有决策门槛。

Pi Forge 已具有基本的子代理角色配置 TUI，但角色副本身份、配置草稿、有效权限、模型能力、文件操作和生效反馈没有统一的行为契约：同名双副本会改错文件、正则修改 YAML 会损坏配置、向导取消丢失草稿、冲突后可能直接覆盖、保存成功被误认为配置已生效。需要在保持 Pi 原生交互习惯与现有 Markdown + YAML 角色格式兼容的前提下，建立可信、可恢复、可审查的角色配置流程。

## What Changes

- 引入明确绑定作用域、真实路径、存在状态、项目信任和原始字节版本的 `RoleTarget`，内置、项目、全局副本身份分离，所有手动操作不再按角色名称重新选择目标。
- 建立结构化、保守、可复验的 YAML frontmatter 读写：保留未知合法字段、正文、BOM、换行与注释，拒绝重复键、坏 YAML、非映射等不安全写入，候选内容经 Pi 原生解析器与角色校验复验。
- 所有手动变更（Create/Edit/Enable/Disable/Eject/Delete/Reset）统一走受保护写入协议：排他创建、同目录安全替换、版本复核、删除/重置检查、重复提交保护；外部修改进入冲突恢复，禁止直接覆盖。
- 对齐工具权限、Extensions、Skills、模型与 thinking 语义：修复缺省工具显示、`tools: all` 非法 Eject、Read-only 缺少 `extensions: false`，统一使用宿主真实模型能力规则，区分继承、显式关闭、支持、不可用和未验证。
- 新建与已有角色编辑共用内存 `RoleDraft` 与结构化配置页，支持逐字段独立编辑、上一步、取消保留、脏草稿保护、高级 Markdown 编辑双向同步。
- 所有手动提交提供 Summary / Diff / Full content 预览，确认绑定目标、基线与候选内容；长文本可滚动或分页，并可返回修改任意字段。
- 分离并报告文件操作、重载、实际生效来源、目标状态与模型可用性，提供仅重试重载与查看生效副本等恢复操作。
- 改造角色列表的搜索、刷新、稳定选中、多选、长文本与窄终端显示，详情和菜单始终依据选中副本；`/agents` 与 `/forge-pool` 共用同一套配置流程与术语。
- 不包含第三批“统一配置中心”，不修改工作流、审批、调度、权限上限、角色文件格式或引入远程服务。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `pi-execution`: 扩展角色副本管理与受保护文件操作、角色文档兼容编辑、角色配置与实际能力一致、可恢复的角色配置草稿、变更预览与冲突恢复及保存回执、可导航与可刷新的角色列表等要求。

## Impact

- 角色池命令与入口：`src/commands/agents.ts`、`src/output-handler.ts`、`src/forge/pool/index.ts`。
- 角色配置 TUI：`src/ui/agent-list-views.ts`、`agent-detail.ts`、`agent-wizards.ts`、`agent-actions.ts`、`agent-file-helpers.ts`、`agent-blueprint.ts`、`agent-dashboard.ts`、`tui-shim.ts`、`theme.ts`。
- 配置加载、校验与生效：`src/custom-agents.ts`、`src/agent-registry.ts`、`src/agent-types.ts`、`src/project-trust.ts`、`src/model-resolver.ts`、`src/forge/pool/validation.ts`、`src/forge/role-resolution.ts`、`src/readonly-helpers.ts`、`src/skill-loader.ts`，并核对 `agent-manager.ts`/`agent-runner.ts` 解析一致性。
- 新增角色目标、角色文档、角色存储、草稿、模型能力适配、预览与回执等纯函数模块；若引入支持文档级编辑的 YAML 直接依赖，需核对运行时依赖与隔离安装可用性。
- 回归：现有单测、离线 Pi TUI 夹具与真实 Windows Terminal + Pi 1.10.0 验收；配置路径零模型推理请求，真实派发验证按授权与凭据边界单独执行。
- 不修改真实 `~/.pi` 安装与配置，不发布、不推送、不归档；发布与安装闭环另行授权。
