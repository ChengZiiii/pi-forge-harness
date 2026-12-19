# 5.5 实机矩阵证据对照（2026-12-19，D3 改为命令授权后更新）

目标 change：native-computer-use `tasks.md` 5.5 六行矩阵。约定红线：外部操控终端和被测桌面操作分开，
安全决定由用户作出，不代点同意、不向自身授权；实机缺失或失败不能标绿。本文件汇总各行现有实测证据；
需要用户本人在真实 Windows Terminal 作安全决定的行仍留待用户验收（见 `56-d6-accounting.md` §2）。

## 行 1：新会话打开补全、查询 `/forge status`，原生入口加载 computer-use

- 无两条旧命令（`forge-desktop`、`swarm-accept` 不在注册表 / `get_commands` / TUI 补全三方）：
  `52-surface.txt`、`61-surface.txt`、`61-tui-native-desktop.txt`、`61-native-desktop-rpc.txt` 全 EXIT 0。
- 未调用前无驱动进程、无锁文件、无授权框：`52-native-desktop-rpc.txt` Run 1 断言通过（`61` 复跑同链路）。
- 能读到 Pi 手册（Skill 发现与展开）：`61-tui-native-desktop.txt` `skill:computer-use` discovered + expands，
  provider 日志 `skillExpanded: true`。
- 状态查询已含 `desktop.authorization`（scope none、commands、audit），不触发模型或驱动：`59`/`60` 的记录与断言。

## 行 2：真实终端中用户亲手拒绝读屏和前台输入

- 用户 2026-12-19 明确回答：这次不用做，留待以后验收（记录见 `56-d6-accounting.md` §2）。
- 真实宿主拒绝路径（脚本化确认，不等同用户亲手操作）：`52-native-desktop-rpc.txt` 断言 denied 后无派发；
  `60-desktop-worker-grant.txt` 保留拒绝确认后恢复；`62-node-test.txt` 覆盖拒绝不派发。
- 真实 Windows Terminal 内由用户亲手点拒绝这一腿未做，**不标绿**。

## 行 3：命令授权 / 限定 / 收回

- D3 已由用户 2026-12-19 决定改为 `/forge computer-use allow | limit [read|background] | revoke` 命令授权
  （见 `openspec/changes/native-computer-use/design.md` D3、`56-d6-accounting.md` §1）。
- 真实 Pi 1.10.0 RPC + 真实 cua-driver + 自有测试窗实测：
  - 主控 `59-desktop-grant-matrix.txt`：非标准驱动路径确认后，无授权/仅读/仅后台/全授权/收回
    依次 9/4/7/0/9 次动作弹窗；确认框回显 Current/New/Applies to/Duration/Still enforced；聊天文本不授权、
    计划模式与不可信项目拒绝且不弹窗、拒绝确认保持 none、无效参数不弹窗；命令 0 模型调用；provider 41 turns、
    真实模型 0、外联 0、锁行 0。
  - 默认 Worker `60-desktop-worker-grant.txt`：read/background/all/revoked 四阶段分别 4/7/0/9 次确认全部回传
    所属主会话，带免问回执（`Desktop authorization: session grant (...)`）；无授权 9 次、拒绝恢复、
    `computer_use:false` 零工具零确认。
  - 单元 `62-node-test.txt`（`desktop-grant.test.mjs` 5 例）：授权变更使待确认/已授权未派发失效、
    跨会话/切换/关停/失信清空、危险键仍拦截、角色禁用拒绝、状态/审计有界。
- 5.5 行 3 的真实 Windows Terminal 验收随后已按用户 2026-12-19“给我直接推进……不会实机验收吗”的明确指示，由主代理
  在隔离真实 Windows Terminal + Pi 1.10.0 TUI 内执行并留证 `64-wt-grant-acceptance.md`：allow→RUN 0 弹窗、
  limit（仅读）4 弹窗、limit background 7 弹窗、revoke 9 弹窗，`/new` 与重启后均恢复单动作确认；截图
  `64-wt-03` 至 `64-wt-27`、provider/network 日志均留档，真实模型 0、外联仅回环。

## 行 4：默认 Worker 与 computer_use:false

- 默认 Worker 七动作、9 次确认回传所属主会话、拒绝后恢复：`54-worker.txt`（真实 Pi 1.10.0 RPC +
  真实 cua-driver + 夹具窗，EXIT 0）。
- 免问回执与限定/收回：`60-desktop-worker-grant.txt`（read 4、background 7、all 0、revoked 9；
  `suffixLines` 记录各阶段免问行）。
- `computer_use: false` 角色无两工具、零确认、无桌面副作用：`54-worker.txt` Run 3 + `60` 中同角色核对。
- 停止后迟到答复无效：`62-node-test.txt` 与 51/52 单测覆盖；真实机未单列。

## 行 5：禁用 / 无驱动 / 契约不符 —— 取消准备、切换会话并退出

- `PI_FORGE_DESKTOP_ENABLED=0`：状态 `disabled` + 补救文本可见、`computer` 不注册、直调无副作用、
  零弹窗：`52-native-desktop-rpc.txt` Run 2（`61-native-desktop-rpc.txt` 复跑）。
- 无驱动/排除工具：`52/61-native-desktop-rpc.txt` Run 2/3 覆盖。
- 契约不符（`driver lacks required tools`）、切换取消准备、迟到成功丢弃、重复 shutdown、退出无残留：
  `62-node-test.txt`（`tests/desktop.test.mjs` 等）与 `61-desktop-real.txt` 清理检查覆盖。

## 行 6：`/crew accept` 与 `/swarm accept` 实机验收

- 用户 2026-12-19 明确回答：这次不用做，留待以后验收（记录见 `56-d6-accounting.md` §2）。
- 离线真实 Pi 回归仍通过：52-stage5-f01/f02/rework/budget 与 61-completion-matrix；实机 UI 腿未做，**不标绿**。

结论：行 1、行 3、行 4、行 5 的真实证据成立（行 3 另见 `64-wt-grant-acceptance.md` 的真实 Windows Terminal
验收）；行 2、行 6 依用户明示本次延后并记 D6 §2。5.5 本轮范围已完成，后续行 2/6 按用户安排补跑。
