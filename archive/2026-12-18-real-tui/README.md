# 2026-12-18 真实终端 TUI 验证（Group Flash）

## 范围与环境

- 宿主：本机真实 Windows Terminal 窗口 + `pi.cmd` 1.10.0 全屏 TUI（非离线壳、非 xterm 模拟）。
- 隔离 HOME：`%TEMP%\pi-forge-real-tui`，`--agent-dir` 指向隔离 `agent/`，复制用户 `~/.pi/agent/{models,auth,settings}.json` 供真实模型调用；未改动真实 `~/.pi` 配置/安装源/缓存。验证结束后临时目录（含复制的凭据文件）已删除。
- 模型：`magpie/group/flash`（Group Flash，真实调用）；其余配置流程走本地真实 host 交互，零模型 token。
- 扩展：仓库构建产物 `dist/index.js`；验证期间发现并修复三处阶段 7 TUI 缺陷后重新构建复验。

## 截图（`screenshots/`）

| 编号 | 内容 |
| --- | --- |
| 01 | 隔离环境启动画面 |
| 02–06 | `/agents` 仪表盘菜单、Agent types 列表、`/forge-pool` 菜单与返回 |
| 07–16 | 手工角色向导：名称/描述/Tools/Provider/Model/Thinking/Skills/提示词/预览/保存 |
| 17–21 | 角色列表与详情、编辑、外部修改冲突检测与拒绝覆盖 |
| 22–26 | 命令面板、真实模型对话（Group Flash PONG）、`Agent` 工具派发（首次因 `thinking: off` 失败） |
| 27–29 | 修复角色 thinking 为 `low` 后重载角色、真实派发成功（Read proof.txt，thinking: low） |
| 30–36 | 真实模型 `plan_write`、`/plan show demo` 面板、`/plan approve demo` 确认对话框、Enter 确认批准、批准后面板（generation 1, approved, digest `6c7dbca06599…`） |
| 37–49 | 修复后重启复验：Thinking 选项对 Group Flash 标记 `off/minimal/medium/xhigh (unsupported by magpie/group/flash)`；选择不支持的 `off` 被拒且零写入；预览显示完整内容（路径+frontmatter+提示词）；`Edit again` 返回预填编辑器；再次预览并保存 `flash-worker2.md`（`thinking: low`，中文提示词落盘） |

## 真实终端发现并修复的问题

1. **向导允许保存模型不支持的 `thinking: off`**：`selectThinkingForRole` 无条件把 `off` 加入 supported 并强制列入选项；对 `thinkingLevelMap.off = null` 的模型（Group Flash）保存后派发失败（`Thinking level off is unavailable ... (actual: low)` / `Role ... requires thinking level off`）。修复：不再无条件加入 `off`，所有等级按模型能力映射显示并标记 `(unsupported by provider/model)`，选中不支持等级时 warning 拒绝、零写入。涉及 `src/ui/agent-wizards.ts` 与 `test/agent-wizards.test.ts`。
2. **预览步骤只显示标题，未展示内容**：`preview` 变量计算后未使用。修复：预览对话框标题包含路径、frontmatter 与提示词正文（49 号截图可见完整内容）。
3. **`Edit again` 未实现编辑回跳**：选择后直接落入保存路径。修复：`Edit again` 重新打开预填当前提示词的编辑器并循环回预览；保存/取消语义保持不变。

修复后重建 `dist/`，补充单测（20/20），复跑 `tui-agents`、`tui-u02`、`tui-u-edge` 与真实终端复验全部通过；全量 §20 回归与打包验证日志见 `/tmp/stage8c/SUMMARY.txt`（本轮记录于 tasks.md 8.2/8.3 修订）。
