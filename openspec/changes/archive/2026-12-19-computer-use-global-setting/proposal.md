## Why

用户 2026-12-19 明确否决了逐会话命令授权和逐动作确认弹窗：主流桌面 Agent 在设置里打开一次 Computer use，之后任何会话都可直接使用，不需要每次让用户点同意，也不需要按会话再授权一次。

## What Changes

- 在 `/agents -> 设置与定时任务 -> 设置` 增加全局 **Computer use** 开关，默认关闭；只保存到全局设置文件，项目设置文件不能开启或关闭它。
- 开启后，主控和合格 Worker 在任意会话（包括不可信项目或无交互 UI 的会话）都可直接调用桌面工具；没有任何逐会话授权、逐动作确认弹窗或 `/forge computer-use` 命令。
- 关闭时，`computer` 在探测驱动、创建桌面锁或弹窗之前直接拒绝；`computer_status` 仍只读可用。`PI_FORGE_DESKTOP_ENABLED=0` 仍隐藏 `computer`。
- 保留真正的安全边界：危险键和危险输入文本硬拦截、规划模式限制、驱动身份/非标准路径确认、独占锁与目标复核、Worker 角色 `computer_use: false` 的关闭能力和工具/席位限制。
- 删除旧的会话授权存储、命令和审计回执，更新 Skill、工具说明、README 和离线真实宿主探针。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `desktop-use`：用全局设置开关取代逐会话预授权和逐动作权限弹窗，并更新禁用态、Worker 和读取/输入规则。

## Impact

- 涉及 `src/settings.ts`、`src/ui/settings-schema.ts`、`src/ui/settings-snapshot.ts`、`src/agent-registry.ts`、`src/extension-main.ts`、`src/forge/desktop/index.ts`、`src/forge/desktop/tool.ts`、`src/agent-manager.ts`、`skills/computer-use/SKILL.md`、README/docs 与相关单测/离线探针。
- 不新增依赖，不调用真实模型，不修改驱动协议或锁表，不安装、发布、提交或归档。
