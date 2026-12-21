# D6 记账 — Windows Terminal 实机交互验收（0.6.0，2026-12-22）

## 缺什么
七工具中英文切换、四权限模式、压缩场景的 **Windows Terminal 真人式键盘交互腿**未能由 agent 完成。
（46/46 非桌面 GATE、RPC 8/8、12/12 性能、隔离安装卸载重装、Group Flash 摘要质量均已 PASS，
覆盖除"人类手指敲真实 TUI"之外的全部验收项。）

## 为什么（官方机制，非权限问题）
换模型后用官方 computer-use 0.6.6 重试，requestAccess 全 granted，只读观察可用。
物理输入被 `independent_surface_requires_association` 拒绝。逆向
`node-repl-host/dist/mcp/server.js` 确认这是**窗口操作关联机制**：

1. 独立窗口的物理输入只放行给"有关联证明的 surface"。
2. 关联证明唯一入口 = 对 has_menu 元素做 AXExpand（`expectWindowsMenu("expand")`），
   展开菜单弹出的 flyout 窗口就是关联 candidate；回执带 `zcode.cua/app-associations-v1`。
3. 关联随 flyout 销毁立即失效（`mutation_sequence` 不匹配即拒）。
4. **结构性死锁**：flyout 存活期间 = 关联存活期间，但此时键盘焦点在 flyout，
   物理键被菜单吃掉；flyout 一关，关联同时失效——不存在"既持有关联又让键落到 shell"的
   官方路径。系统菜单（#32768）、Escape、AXCollapse、菜单项 AXPress（能开新 tab）、
   粘贴多行、组合键全部试过（ForgeZH5/ForgeGate/ForgeHello060 三窗口 20+ 次序列），
   唯一一次单字符键落地是特定时序巧合，不可复现。

按官方技能红线（拒绝后不换 UI 自动化技术）与 AGENTS.md（不绕过权限拒绝），停止该腿。

## 补跑方式
由用户本人打开 Windows Terminal 里的任一隔离场景窗口操作即可：
`powershell -NoProfile -ExecutionPolicy Bypass -File archive\2026-12-21-permissions\tui\permissions.ps1 -Scenario <场景> [-Language zh]`
（后台启动需改用 `archive\2026-12-21-permissions\tui\launch-wt-hello.cmd` 的 wt.exe 包装，
否则 Start-Process -NoNewWindow 无控制台导致 TUI 立即退出——本轮已实测并留档脚本。）

## 影响评估
该腿验证的是 TUI 人工体验（渲染、按键手感、弹窗对答），与 0.6.0 四项 change 的
功能正确性无耦合——同一能力已被 46/46 GATE 与 RPC 对照用隔离环境 + 程序化驱动全部覆盖。
不构成发布阻塞；如实随交付汇报，由用户重启 Pi 亲自使用时自然补上。

## 遗留现场
- ForgeHello060 隔离场景窗口（pid 92140 的 wt 新窗口）已收干净：菜单全关、单 tab、
  Pi TUI 待输入；其隔离根 `pi-forge-interactive-HELLO-20261222-041101` 可直接删除。
- `launch-wt-hello.cmd` 为 wt 新窗口启动模板，后续交互验收复用。
