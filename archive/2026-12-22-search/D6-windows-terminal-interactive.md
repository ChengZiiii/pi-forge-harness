# D6 记账 — Windows Terminal 实机交互验收（0.6.0，2026-12-22）

## 状态：已关闭（改用 VS Code 集成终端实机验收）
原 D6 欠账为七工具中英文切换、四权限模式、压缩场景的 **Windows Terminal 真人式键盘交互腿**。
2026-12-22 用户明示指示：遗留 1 可改用 VS Code 的 shell（集成终端）测试，通过后提交并归档。
已按该指示完成真实 Pi 1.10.0 交互 TUI 实机验收，证据见
`archive/2026-12-22-vscode-tui/runs/2026-12-22-acceptance/`，驱动与说明见
`archive/2026-12-22-vscode-tui/README.md`。

### 已覆盖并全绿
12/12 case、244 项检查，被测 `dist/index.js` SHA256 `f6587e30…72254d` 与已安装 0.6.0 副本一致：
- **七工具中英文**（`tools-zh` / `tools-en` 各 42 项）：真实 TUI 逐项勾选七项、预览保存、
  重启读回角色池配置、经 Agent 工具真实派遣；Worker 每次请求工具面恰为
  `bash, edit, find, grep, ls, read, write`（无编排工具），`read` 实际返回夹具内容；
  中英文真实截图与 provider 审计齐全。
- **四权限模式中英文**（`perm-zh` / `perm-en` 各 39 项）：standard → session → readOnly →
  yolo → standard → yolo 逐次保存、通知与当前标记、未知字段保留、重启后 yolo 读回，
  零模型请求与零外联；中英文截图齐全。
- **压缩原生/增强对照**（`compact-enhanced-*` / `compact-native-*` 共 8 case）：
  手动、自动、取消、失败与恢复逐一在真实 TUI 执行并重放；增强成功提交带结构化锚点的
  单条压缩记录，原生成功消耗 2 次摘要请求且无结构化锚点；取消（含迟到响应）与失败均
  0 提交；成功后下一请求 `summary:true, original:false`，取消/失败后 `original:true,
  summary:false`；零外联。

### 执行方式与边界
- 使用隔离 VS Code 1.151.1 配置打开集成终端（真实 ConPTY PowerShell + xterm.js 渲染），
  经 Chromium DevTools Protocol 发送与真实键盘同路径的输入事件；不向操作系统注入全局键鼠。
- 因此关闭的是 **Windows Terminal 窗口**这一入场的 D6 欠账，而不是继续挂账；按用户当次
  明示授权改用用户点名的 VS Code shell 完成验收，未绕过任何权限拒绝。

## 原 D6 原因（历史留档）
此前尝试 Windows Terminal + 官方 computer-use 0.6.6 时，requestAccess 全 granted、只读
观察可用，但物理输入被 `independent_surface_requires_association` 拒绝。逆向
`node-repl-host/dist/mcp/server.js` 确认这是**窗口操作关联机制**的结构性死锁：

1. 独立窗口的物理输入只放行给"有关联证明的 surface"。
2. 关联证明唯一入口 = 对 has_menu 元素做 AXExpand，展开菜单弹出的 flyout 窗口即
   candidate；关联随 flyout 销毁立即失效。
3. flyout 存活期间键盘焦点在 flyout，物理键被菜单吃掉；flyout 一关关联同时失效，
   不存在"既持有关联又让键落到 shell"的官方路径。

## 仍保留的 D6（非本腿）
- **Pi Web / FrostPi 渠道**未在 PATH、工作区顶层或本地 Programs 定位到可隔离测试入口，
  未验证客户端加载/弹窗归属（见 `unify-tools-and-permission-modes` 4.2、
  `enhance-context-compaction-and-recall` 4.1）。补测方式：在独立配置启动对应客户端，
  核实相同扩展路径、弹窗归属与原生 compact 请求、会话重开回查；不连接生产 Paseo。

## 遗留现场
- ForgeHello060 隔离场景窗口已收干净；其隔离根 `pi-forge-interactive-HELLO-20261222-041101`
  可直接删除。
- `launch-wt-hello.cmd` 为旧 wt 新窗口启动模板，保留作历史参考。
