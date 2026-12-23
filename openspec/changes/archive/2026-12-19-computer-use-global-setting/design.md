## Context

2026-12-19，`feat/unify-forge-workflow-execution`，Pi 1.10.0，`pi-forge-harness` 0.1.1。此前的 `native-computer-use` 采用了逐会话授权：主控要执行 `/forge computer-use allow|limit|revoke` 并在确认框确认，动作还要按权限逐项弹窗；Worker 通过所属主会话继续询问用户。用户 2026-12-19 明确否决了这套方案，要求改成设置页一次开关，开启后任何会话都直接使用。

## Goals / Non-Goals

**目标**：设置页一个全局 **Computer use** 开关决定桌面能力是否开放；关闭时明确拒绝且零副作用；开启后任何会话无需会话授权、无需动作弹窗。

**不做**：不删除硬安全边界、驱动身份核验、非标准路径确认、独占锁和目标复核；不改驱动协议、动作集合、锁表或工作流验收规则；不解除 Worker 角色 `computer_use: false`、工具/席位限制或规划模式限制。

## Decisions

### D1. 唯一授权来源是全局设置开关

新增全局持久化布尔设置 `computerUse`，默认 `false`。只接受从全局设置文件（`PI_CODING_AGENT_DIR` 下的 `subagents.json`）读取或写入；项目 `.pi/subagents.json` 中的 `computerUse` 一律忽略。设置页 `/agents -> 设置与定时任务 -> 设置` 的第一项是 `Computer use (current: enabled|disabled)`，点击切换后立即生效、发出通知并持久化全局设置。

不再提供 `/forge computer-use` 命令，不保存会话授权、范围或审计回执。聊天文本、模型、子代理消息、项目配置都不能制造或改变授权；只有用户在设置页切换开关可以。

### D2. 开启后任意会话直接使用

开启时，主控 `computer` 工具不再检查项目信任、交互 UI 或会话级授权，直接进入准备/执行流程；已有驱动直接复用。Worker 在全局开关开启且角色未关闭 `computer_use` 时获得 `computer` 和 `computer_status`，不弹任何动作确认框，也不要求主会话有确认 UI；标准路径无需路径确认，非标准驱动路径仍在执行前单独确认（主会话存在交互 UI 时转发，否则拒绝该非标准路径）。

关闭时，主控和 Worker 的桌面动作在探测驱动、创建锁或任何桌面副作用之前失败，错误文案包含 `computer use is disabled in settings; enable it in /agents -> Settings -> Computer use`。`computer_status` 保持只读并可显示 `settingEnabled: false`；`/forge status` 同步显示开关值。`PI_FORGE_DESKTOP_ENABLED=0` 仍是环境级禁用，隐藏 `computer`。

### D3. 仍然保留的边界

- 危险组合键、危险 `type`/`set_value` 文本在任何开关状态下硬拦截。
- 规划模式（`plan`）和损坏会话模式（`corrupt`）仍禁止桌面操作。
- 会话身份仍用于目标隔离和发现会话切换/关闭；驱动身份、manifest 绑定、独占锁、目标窗口复核和未决输入声明不变。
- Worker 角色 `computer_use: false`、只读/严格范围/固定工具清单、席位限制仍会移除或拒绝桌面工具。
- 非标准驱动路径在执行前仍需单独确认；这是驱动信任确认，不是逐动作授权。

### D4. 验证要求

用隔离环境验证：
1. 默认无设置文件时状态为关闭，动作在探测/锁/弹窗前拒绝。
2. 通过真实 `/agents` RPC 菜单切换开关，确认通知、全局文件变为 `true`，项目文件不含 `computerUse`，且菜单操作零模型调用。
3. 开启后在自有 WinForms 窗口用真实 cua-driver 完成七个动作，确认零弹窗、文本保存正确、图像/缩放正确、锁行释放、临时文件与账本脱敏、零真实 token、零外联。
4. 再次通过菜单关闭开关，确认后续动作立即拒绝且状态显示关闭；Worker 验证开启时七动作零弹窗、`computer_use:false` 无工具、全局关闭后仅保留 `computer_status`。
5. 单测覆盖不可信项目/无 UI 会话可直接使用、项目文件不能覆盖全局设置、危险输入与会话切换边界。
