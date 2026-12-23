## 1. 基线

- [x] 1.1 隔离 Pi 探测中英文 TUI/RPC 菜单、group 读写、全局继承及不可信项目行为，保存文件差分和现有用例索引。
- [x] 1.2 核对所有免费模式入口、JOIN 消费点及当前规范，确认不动运行器和显式工作流。

## 2. 设置界面

- [x] 2.1 按设计分组十九项，复用编辑器，补齐双语作用域（同版联验含会话、项目、全局）、返回、取消、失效响应和切换语言后的刷新。
- [x] 2.2 改成三种后台代理结果汇报方式，兼容 group 原值，避免无关写回、继承值复制与旧 ORCH 复活。
- [x] 2.3 隐藏免费开关及入口附注，改名内置代理指令精简程度，说明静态范围、Token 预警及空闲刷新；更新 README。

## 3. 验证

- [x] 3.1 全局/项目/不可信、旧配置/缺失值、陈旧响应、模型选择和单次派工回归；执行类型检查、构建、相关测试及 OpenSpec 严格校验。
- [x] 3.2 在隔离真实 Pi TUI 与标准 RPC 双语遍历各项，验证三种汇报选择、旧值、重启读回、文件差分、取消无副作用与受限宿主反馈；记录证据，不用脚本冒充 Pi Web 实机验证。

## W3 实测记录（field realities）

### 1.1 基线与文件差分

- 隔离真实 Pi RPC：`node tests/offline/settings-migration-rpc.mjs`（Pi 1.10.0，本地 SDK 1.10.0，XDG/HOME/agent/session/forge 全隔离，离线 script provider + network-guard）。三次进程退出码均 0；`networkEvents: 0`、`providerTurns: 0`、`limitNoticeEvents: 0`。
  - 进程 1（可信，`defaultProjectTrust=always` + `--approve`）：全局合法旧 `subagents.json` 首次加载逐字节复制到 `forgeharness.json`（SHA256 `dfcaf872…` 与旧文件一致）；项目启动不复制，项目旧文件与全局旧文件字节不变。语言 `en→zh`、Computer use `off→on` 仅改全局键；项目 JOIN `group→swarm` 首次写项目规范文件 `{maxConcurrent:4,defaultJoinMode:"swarm"}`，未复制全局继承值（全局 `maxConcurrent:8`、`language`、`computerUse` 均未进入项目）。重启读回中文总览标题 `Pi Forge · work\n子代理 运行0 排队0 | …`；再切回 `en` 只改全局 `language`，项目文件字节不变。
  - 进程 3（不可信，`defaultProjectTrust=never` + `--no-approve`，本次 W3 补入该脚本）：全局旧值 `defaultJoinMode:"group"` 在菜单显示 `smart`，不列出 group/ORCH；陈旧 `Background agent reporting: group — Legacy` 响应触发 `Unexpected reporting option` 警告且不写文件；不可信项目编辑 `Max concurrency` 显示 `session only; failed to persist` 警告，全局与项目四个文件 SHA256 全程不变。
- 隔离真实 Pi TUI：`@xterm/headless` + `tui-pipe.cjs` + `network-guard.cjs` 驱动真实 `pi.cmd` 1.10.0 交互 TUI（同版隔离环境），六分类 × 中英文共 19 项逐项遍历，64 个屏幕快照；`providerRequests: 0`、`networkEvents: 0`；全局旧文件与项目旧文件 `unchanged=true`，全局规范仅新增 `language:"zh"` 且保留 `defaultJoinMode:"group"`，项目规范仅 `{maxConcurrent:4,defaultJoinMode:"smart"}`。
- 现有用例索引（定向集）：`test/settings-grouped-menu.test.ts`、`test/settings-migration.test.ts`、`test/settings-menu-coordination.test.ts`、`test/language-settings.test.ts`、`test/agent-wizards.test.ts`、`test/agents-overview-menu.test.ts` 六文件共 95 项全过；另 `test/orchestration-dispatch-integration.test.ts` 17 项全过。

### 1.2 免费开关与 JOIN 消费点

- `src/agent-registry.ts:122-131`（`freeModelsOnly` 状态）、`src/agent-runner.ts:1148,1769,1800`、`src/health-report.ts:158,250,336` 为后端/诊断消费点；`src/ui/settings-schema.ts` 与 `src/ui/settings-menu.ts` 无免费开关或入口附注，`test/settings-grouped-menu.test.ts:121` 断言 `freeModelsOnly` 条目为 0，`README.md:13` 明示前端无开关且后端状态不变。
- JOIN 消费点：`src/ui/settings-schema.ts:135-148`（三值 `smart/async/swarm`、`group→smart` 仅显示）、`src/ui/settings-menu.ts:169-229`、`src/invocation-config.ts:272-273`、`src/tools/agent.ts:979`、`src/settings.ts:154,311-312,1110`、`src/health-report.ts:152,329`、`src/orchestration-dispatch.ts:310-320`。旧 `orchestrationMode` 仅只读兼容，普通 Agent 派发固定单次；显式 `/crew`、`/swarm`、`/plan`、`/goal` 工作流不改。

### 3.1 已执行与未完成门槛

- 已执行：`npx tsc --noEmit` → 仅 4 个 W5 归属类型错误（`src/forge/workflows/index.ts:153` TS2554；`:157` 两处 TS2345；`src/messaging/service.ts:229` TS2304 `resolveProjectTrust`），W3 归属文件零错误。
- 已执行：`npm test -- test/settings-grouped-menu.test.ts test/settings-migration.test.ts test/settings-menu-coordination.test.ts test/language-settings.test.ts test/agent-wizards.test.ts test/agents-overview-menu.test.ts` → 6 files / 95 passed；`npm test -- test/orchestration-dispatch-integration.test.ts` → 17 passed；`npx openspec validate organize-agents-settings --strict` → `Change 'organize-agents-settings' is valid`。
- 已执行：`node tests/offline/role-config-rpc.mjs` → 3 flows（15/7/34 selects），`roleWrites: 0`、`dispatchCount: 0`、`providerTurns: 0`、`networkEvents: 0`；宿主可用模型与思考档位、取消零写入均通过。
- 未完成：`npm run build` 会写 `dist/`（不在 W3 写入清单，属 W5 重建职责）；`npx tsc --noEmit` 全局未绿系 W5 两文件 4 个类型错误。3.1 待 W5 修复并重建 dist 后复验勾选。

### 3.2 双语遍历与重启读回

- 标准 RPC 双语遍历与三值汇报：`node tests/offline/settings-migration-rpc.mjs`（3 进程 36 selects，退出码 0）与 `node tests/offline/role-config-rpc.mjs`（英文/中文分类、`smart/async/swarm` 仅三值、无 `group`/ORCH）。
- 隔离真实 Pi TUI 双语逐项遍历（19 项）：英文与中文六分类页均逐项呈现且无免费开关；英文 `Background agent reporting` 三值 `Automatic grouping / Individual notifications / Dynamic group`、中文 `后台代理结果汇报方式` 三值 `自动汇总 / 逐个通知 / 动态协作组`；旧 `group` 在两语均显示 `smart`；依次实选 `async`、`swarm`、重启后中文与 `swarm` 读回一致，再选 `smart`；取消与返回不写无关文件。受限宿主（标准 RPC 无自定义组件）由 `test/agents-overview-menu.test.ts` 与上述真实 RPC 进程验证。
- 边界：本项未接生产 daemon，也未以脚本冒充 Pi Web / FrostPi 实机验收；该渠道仍无隔离入口。

### W5 收尾复核（候选 714b5142，2026-12-23）

- 外层 `npm run typecheck` 与 `npm run build` 均已通过（dist 07:22 重建）；候选包 SHA256 `714b5142da33bf4793d1906d6eaf1d917096b4e61908042129da8da104fd0178`。
- `npm test -- --no-file-parallelism --maxWorkers=1`（脚本含 `--retry=2`）退出码 0：197/197 文件、3273 通过/8 跳过（3281），369.12s；`openspec status --all` 四 change 均 4/4，`openspec validate --all --strict` 9/9 通过。原 3.1 的 W5 类型错误与 dist 滞后前提已解除，3.1 勾选，W3 7/7。
