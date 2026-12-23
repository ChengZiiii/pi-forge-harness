## 1. 实现全局开关与移除会话授权

- [x] 1.1 在 agent registry/settings/UI schema/snapshot 中增加全局 `computerUse` 设置；加载时强制取全局文件，保存时只写全局文件且从项目快照删除；设置页第一项可切换并通知。证据：`test/settings.test.ts`、`test/settings-snapshot.test.ts`、`test/agents-overview-menu.test.ts`、`test/settings-menu-coordination.test.ts` 全绿。
- [x] 1.2 删除 `/forge computer-use` 命令、会话授权存储、审计与授权状态字段；`registerDesktop` 改为读取全局开关回调，状态输出 `settingEnabled`/`enabled`/拒绝原因。证据：`src/extension-main.ts`、`src/forge/desktop/index.ts`、`src/forge/desktop/tool.ts`。
- [x] 1.3 移除主控与 Worker 对项目信任和交互 UI 的授权门槛；保留会话身份、规划模式、驱动身份/非标准路径确认、独占锁、危险输入阻断、Worker 角色和工具有限。证据：`src/forge/desktop/index.ts`、`src/agent-manager.ts`。
- [x] 1.4 更新工具说明、Skill、README 与当前设计文档，明确全局开关、无会话授权、无动作弹窗及保留边界。证据：`src/forge/desktop/tool.ts`、`skills/computer-use/SKILL.md`、`README.md`、`docs/forge-integration-design.md`、`docs/legacy-entry-mapping.md`。

## 2. 单测与离线真实宿主验证

- [x] 2.1 重写 `tests/desktop.test.mjs` 与 `tests/desktop-grant.test.mjs` 覆盖默认关闭、开启零弹窗、禁用即时拒绝、不可信项目/无 UI 可用、项目文件不能覆盖全局设置、危险输入和会话边界仍生效；补充 Worker 开关单测。证据：`node --test tests/desktop.test.mjs tests/desktop-grant.test.mjs` 31/31，`test/agent-manager-desktop.test.ts` 9/9，受影响 Vitest 全绿。
- [x] 2.2 重写 `tests/offline/desktop-real.mjs` 并通过真实 Pi 1.10.0 RPC 驱动真实 `/agents` 设置菜单开启/关闭开关，验证默认拒绝、全局文件写入、七动作零弹窗、AX/图像/缩放/文本保存/锁释放/脱敏/零 token/零外联。证据：本次运行 EXIT 0，`archive/2026-12-19-computer-use-global-setting/evidence/desktop-real.json`。
- [x] 2.3 重写 `tests/offline/desktop-worker.mjs` 并通过真实 Worker 验证：全局开启时默认 Worker 七动作零弹窗；`computer_use:false` 角色无桌面工具；设置关闭后默认 Worker 只保留 `computer_status`。证据：本次运行 EXIT 0，`archive/2026-12-19-computer-use-global-setting/evidence/desktop-worker.json`。
- [x] 2.4 更新 `tests/offline/native-desktop-rpc.mjs` 并删除过时的授权矩阵与旧 provider；真实宿主验证默认关闭拒绝、Skill 展开、禁用环境变量和工具排除。证据：本次运行 EXIT 0，`archive/2026-12-19-computer-use-global-setting/evidence/native-desktop-rpc.json`。
- [x] 2.5 执行 typecheck、build、node 桌面单测、受影响 Vitest 与全量验证；记录结果与语言/环境限制。证据：`npm run typecheck` EXIT 0，`npm run build` EXIT 0，桌面单测 31/31，全部 node 单测 119/119，全量 Vitest 155 个文件 / 2266 通过 / 6 跳过 / 0 失败，`openspec validate --all` 6/6 通过；汇总见 `archive/2026-12-19-computer-use-global-setting/evidence/verification.md`。
- [x] 2.6 经用户授权发布并终验：0.2.1 发布到官方 npm（shasum `d3a1bff5…0628f55`，dist-tags.latest=0.2.1），隔离 HOME 内 `pi install npm:pi-forge-harness@0.2.1` 安装链路验证通过；真实 Pi 从 0.1.1 升级（旧副本改名隔离、settings/lock 备份），安装副本与本地产物 352 文件逐字节一致，真实安装副本 RPC 默认关闭态正确。用户重启实测确认仍是最终闭环门槛。证据：`archive/2026-12-19-computer-use-global-setting/evidence/release-0.2.1.md`。
