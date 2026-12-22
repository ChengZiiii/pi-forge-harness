# VS Code 集成终端实机 TUI 验收（2026-12-22）

用户指示：遗留的 Windows Terminal 真人交互腿可以改用 VS Code 的 shell（集成终端）测试。
本目录是这次实机验收的驱动、一次性编排脚本和结果证据；它驱动的是 **真实 Pi 1.10.0
交互 TUI**（真实 ConPTY PowerShell 终端、xterm.js 渲染、真实按键事件路径），不是 RPC 替身。

## 被测对象
- 候选 `dist/index.js` SHA256：`f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d`
- 与用户本机已安装 0.6.0 副本 `C:\Users\Soren\.pi\agent\npm\node_modules\pi-forge-harness\dist\index.js` 完全一致（每个 case 都校验，见各 `result.json` 的 `distMatchesInstalled`）。
- 宿主：VS Code 1.151.1（隔离 `--user-data-dir` / `--extensions-dir`）、Pi 1.10.0、Node 24。

## 驱动方式
- `vscode-terminal.mjs`：启动隔离 VS Code，Ctrl+` 打开集成终端并最大化面板，经 Chromium DevTools Protocol 发送 `Input.dispatchKeyEvent`（字符键 + Shift 映射、方向键/Enter/Esc/Tab），从 `.xterm-rows` 读取渲染屏幕并用 `Page.captureScreenshot` 留存真实截图。不向操作系统注入全局键鼠。
- `launch-pi.mjs`：在集成终端 PowerShell 中启动隔离环境的 `pi.cmd`，用与既有 TUI 夹具相同的 `cmd /d /s /c` 引号形状，继承真实控制台。
- `acceptance-provider.mjs`：回环 HTTP（`openai-completions`）确定性 provider，供主会话与 `extensions:false` 的 Worker 子会话共用；审计每条请求的 `route`、`toolNames` 与工具调用。
- `run.mjs`：12 个 case 的编排与断言；每个 case 的临时隔离根在通过后删除，失败则保留并在 `result.json` 记 `tmpRoot`。

## 复跑命令
```bash
OUT=archive/2026-12-22-vscode-tui/runs/2026-12-22-acceptance
node archive/2026-12-22-vscode-tui/run.mjs --group=perm --out=$OUT
node archive/2026-12-22-vscode-tui/run.mjs --group=tools --out=$OUT
node archive/2026-12-22-vscode-tui/run.mjs --group=compact-enhanced --out=$OUT
node archive/2026-12-22-vscode-tui/run.mjs --group=compact-native --out=$OUT
```
每个 case 独占一个隔离 VS Code 配置与隔离 Pi HOME/agent/session/forge 目录；`pi` 桩与夹具只读复用仓库 `tests/offline/`（`todo-provider.js`、`network-guard.cjs`）。

## 最终结果（`runs/2026-12-22-acceptance/`，12/12 case 全 PASS，244 项检查）
| 组 | Case | 检查数 | 关键证据 |
| --- | --- | --- | --- |
| perm | `perm-zh` / `perm-en` | 39 / 39 | 初始 standard 标记；session → readOnly → yolo → standard → yolo 五次保存，每次文件读回、通知、当前标记一致；`language` 与 `unknownTopLevel` 全程保留；重启后 yolo 仍为 current；0 模型请求、0 外联 |
| tools | `tools-zh` / `tools-en` | 42 / 42 | 工具多选逐项勾选七项并保存，角色文件 frontmatter `tools: bash, edit, find, grep, ls, read, write`；重启打开角色池读回七项；真实 Agent 工具派遣该角色，provider 审计显示每条 Worker 请求工具面恰为七项内置、无编排工具；Worker `read` 返回 `SEVEN_PROOF_42`，Worker 回复 `WORKER_SEVEN_DONE`，主会话回复 `SEVEN_TOOLS_DONE`；外联仅允许的回环 provider 端口 |
| compact-enhanced | `compact-enhanced-manual/automatic/cancel/failure` | 11/11/10/9 | 增强手动与自动各 1 次摘要请求并提交 1 条带 `details.anchors` 的结构化摘要；取消（4500ms 迟到响应）与失败均 0 提交；后续请求成功后 `summary:true, original:false`，取消/失败后 `original:true, summary:false`；恢复回复 `RECOVERED`；零外联 |
| compact-native | `compact-native-manual/automatic/cancel/failure` | 11/11/10/9 | 原生手动/自动各消耗 2 次摘要请求并提交 1 条无结构化锚点的压缩记录；取消/失败各 1 次摘要请求、0 提交；后续请求与恢复断言同增强；零外联 |

证据布局：`runs/2026-12-22-acceptance/<case>/result.json`（逐项检查）、`screens/*.png` + `screens/*.txt`（74 张真实渲染截图与屏幕文本）、`role-saved-*.md`、`provider-audit*.jsonl`、`session-evidence.json`、`network-summary.json`、`provider.jsonl` 等；`summary.json` 汇总四组与候选/安装副本哈希。

## 边界说明
- 本验收使用 VS Code 集成终端而非 Windows Terminal 窗口；按键经 Chromium 输入管线送达 xterm.js 与真实 ConPTY，不是操作系统级物理键盘。它按用户 2026-12-22 指示关闭了原 D6 交互腿（见 `archive/2026-12-22-search/D6-windows-terminal-interactive.md`）。
- Pi Web / FrostPi 渠道仍无经确认的隔离实例入口，对应 D6 记录保持不变，未由本验收替代。
