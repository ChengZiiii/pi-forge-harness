# 安装副本终验记录 — 0.6.0（2026-12-22）

## 安装事实
- 官方命令：`pi install npm:pi-forge-harness@0.6.0 --no-approve`，输出 "Installed npm:pi-forge-harness@0.6.0"。
- `pi list`：唯一用户包 `npm:pi-forge-harness@0.6.0` → `C:\Users\Soren\.pi\agent\npm\node_modules\pi-forge-harness`。
- settings.json 差分（对照 .bak-before-060-20261222-043037）：仅 `packages` 一行 0.5.0→0.6.0。
- 旧副本隔离：`pi-forge-harness.isolated-0.5.0-20261222-043033`（改名保留）。
- 安装副本 416 个 dist 文件树哈希 = 候选 tgz 解包树哈希（`2d1dcd44…`）；
  dist/index.js SHA256 = `f6587e30…72254d`（= 候选包 = 381bcae/d7fddc4 干净复建）。
- 用户配置未动：forgeharness.json / models.json / models-store.json / auth.json 时间戳与内容不变。

## 安装副本核心 GATE（--extension 指向安装副本，profile core）
首轮 20 案例：18 PASS + 2 FAIL（native-desktop-rpc、agents-overview-rpc）。
总耗时 251.4s，`User config unchanged: true`，全部案例零真实推理、零外联。

### 两例失败的根因与修复（均为验收 harness 问题，非产品缺陷）
1. native-desktop-rpc：fixture 用 `path.resolve(PI_FORGE_DIST || offlineDir, '../../dist/index.js')`。
   gate 会把 `'../../dist/index.js'` 字面量改写为相对 stage 的候选路径；当候选是仓库外
   绝对路径（安装副本）时，以 PI_FORGE_DIST（文件）为 base 二次 resolve 叠出
   `C:\Users\Soren\.pi\.pi\...` 不存在路径 → 扩展加载失败。上一轮（仓库内候选）因
   `resolve(repo/dist/index.js, '../../dist/index.js') === repo/dist/index.js` 侥幸成立。
   修复：改为 `path.resolve(offlineDir, ...)`（与 desktop-worker/agents-overview 同形态）。
   复验：单案例 PASS 27.6s（outboundAttempts=0, realInference=0）。
2. agents-overview-rpc：菜单阶段状态快照断言拒绝了一笔新增写
   `tmp/jiti/ui-role-pool.346f2aac.mjs`。该文件是 Pi 宿主 jiti TS 加载器的编译缓存
   （按模块路径 hash 命名），安装副本路径首次加载时落盘恰在菜单窗口；属宿主基础设施
   产物，不是 Forge 会话状态。修复：快照白名单增加 `tmp/jiti/` 前缀豁免。
   复验：单案例 PASS 21.1s（零 provider 流量、零外联）。

修复提交：d7fddc4（仅 tests/offline 两个 fixture + GATE 运行证据归档；dist 未变）。

## 结论
安装副本核心 GATE 20/20 全绿（18 首轮 PASS + 2 修复复验 PASS）。
发布与安装链完整：381bcae 干净复建 = 候选 tgz = npm registry 0.6.0 = 本机安装副本。

## 遗留
- 原 Windows Terminal 真人键盘交互腿已按用户 2026-12-22 指示改用 VS Code 集成终端
  实机完成并关闭 D6：`archive/2026-12-22-vscode-tui/runs/2026-12-22-acceptance/`
  （12/12 case、244 项检查全 PASS，候选 dist = 本安装副本 `f6587e30…72254d`）。
  Pi Web/FrostPi 渠道仍保留 D6，见 `D6-windows-terminal-interactive.md`。
- OpenSpec 归档经用户 2026-12-22 明示授权执行；push 因仓库无远端且未要求，未执行。
