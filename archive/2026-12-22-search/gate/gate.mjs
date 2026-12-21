#!/usr/bin/env node
/**
 * unify-worker-harness-runtime 3.1/3.3 acceptance gate driver.
 *
 * This script ONLY orchestrates existing real-Pi RPC regressions from
 * tests/offline. It never builds and never edits repository files:
 *  - copies tests/offline into a temporary shadow stage under the repo root,
 *  - rewrites every fixture's src/dist extension literal to the selected
 *    candidate extension (and sets PI_FORGE_DIST as a second lock),
 *  - runs selected fixtures sequentially with a whitelist environment,
 *    loopback-only offline provider isolation, a Node network-guard preload on
 *    the fixture process, per-case timeout plus Windows process-tree kill,
 *  - captures stdout/stderr logs, request-count summaries and a JSON report,
 *  - reports actual coverage and known gaps instead of pretending missing
 *    legs passed.
 *
 * Usage:
 *   node archive/2026-12-21-runtime/gate/gate.mjs --list
 *   node archive/2026-12-21-runtime/gate/gate.mjs --extension dist/index.js
 *   node archive/2026-12-21-runtime/gate/gate.mjs --profile core
 *   node archive/2026-12-21-runtime/gate/gate.mjs --category plan,goal
 *   node archive/2026-12-21-runtime/gate/gate.mjs --case runtime-core-e2e,desktop-real
 *
 * Default profile is full. `--profile core` runs a representative suite across
 * every requested category, including runtime-core-e2e; `full` adds the
 * extended stage/matrix regressions. Nothing is run by `--list`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const offlineSource = path.join(repoRoot, 'tests', 'offline');
const defaultExtension = path.join(repoRoot, 'dist', 'index.js');
const sourceExtension = path.join(repoRoot, 'src', 'index.ts');
const defaultPi = process.env.PI_CMD
  ? path.resolve(process.env.PI_CMD)
  : path.join(process.env.USERPROFILE || '', '.pi', 'agent', 'bin', 'pi.cmd');
const expectedPiVersion = '1.10.0';

// ---------------------------------------------------------------------------
// Case manifest. Every case is an existing tests/offline real-Pi RPC fixture.
// ---------------------------------------------------------------------------
const CASES = [
  {
    id: 'runtime-core-e2e',
    script: 'runtime-core-e2e.mjs',
    args: [],
    tier: 'core',
    categories: ['runtime-core', 'normal-readonly', 'controller-registration'],
    timeoutMs: 180000,
    coverage: '共享核心注入主子会话；禁用外部扩展时压缩钩子主/Worker 各一次；主/只读/普通 Worker 工具声明与重复项为零；Bash 限时与 grep 边界；扩展命令唯一；零真实推理、仅回环。',
  },
  {
    id: 'empty-session',
    script: 'empty-session.mjs',
    args: [],
    tier: 'core',
    categories: ['isolation'],
    timeoutMs: 90000,
    coverage: '隔离空会话冒烟：真实 ~/.pi/agent/settings.json 哈希不变、零外联、零真实 token、无扩展错误。',
  },
  {
    id: 'plan-rpc',
    script: 'plan-rpc.mjs',
    args: [],
    tier: 'core',
    categories: ['plan'],
    timeoutMs: 120000,
    coverage: '真实 Pi RPC Plan：draft/edit/approve/run/exit/show/tick/close、未批准 bash 拦截、工具调用顺序、请求数。',
  },
  {
    id: 'goal-rpc',
    script: 'goal-rpc.mjs',
    args: [],
    tier: 'core',
    categories: ['goal'],
    timeoutMs: 90000,
    coverage: '真实 Pi RPC Goal：goal_write/approve/show/complete 到 complete 状态、请求数、零外联。',
  },
  {
    id: 'swarm-rpc-swarm',
    script: 'swarm-rpc.mjs',
    args: [],
    tier: 'core',
    categories: ['crew-swarm'],
    timeoutMs: 90000,
    coverage: '真实 Pi RPC Swarm：begin/confirm/只读探索 Worker、attempt/receipt/claim/workflow、依赖接受与证据哈希。',
  },
  {
    id: 'swarm-rpc-crew',
    script: 'swarm-rpc.mjs',
    args: ['--crew'],
    tier: 'core',
    categories: ['crew-swarm'],
    timeoutMs: 90000,
    coverage: '同上，Crew 模式。',
  },
  {
    id: 'dispatch-reader',
    script: 'dispatch.mjs',
    args: [],
    tier: 'core',
    categories: ['normal-readonly'],
    timeoutMs: 90000,
    coverage: '真实 Pi RPC 普通/只读派工：两任务、只读 fixture-reader、父消费结果、ledger、真实 SDK 执行、请求数。',
  },
  {
    id: 'dispatch-explore',
    script: 'dispatch.mjs',
    args: ['--explore'],
    tier: 'core',
    categories: ['normal-readonly'],
    timeoutMs: 90000,
    coverage: '同上，内置 Explore 只读路径。',
  },
  {
    id: 'write-dispatch',
    script: 'write-dispatch.mjs',
    args: [],
    tier: 'core',
    categories: ['normal-readonly'],
    timeoutMs: 120000,
    coverage: '真实 Pi RPC 可写普通 Worker：写文件、冲突/观察、SDK 执行与 ledger。',
  },
  {
    id: 'stage2-recovery',
    script: 'stage2-recovery.mjs',
    args: [],
    tier: 'core',
    categories: ['resume'],
    timeoutMs: 180000,
    coverage: '真实 Pi 持久化恢复：R01 就绪任务一次派工/回执/校验；R02 重启不重复 attempt/receipt/request、锁定启动零派工；R03 handoff 采用历史 attempt 且拒绝过期来源。',
  },
  {
    id: 'restart',
    script: 'restart.mjs',
    args: [],
    tier: 'core',
    categories: ['resume', 'background'],
    timeoutMs: 180000,
    coverage: '真实 Pi 持久化重启：取消 new_session、未消费后台回执、崩溃/旧主控阻止、手动恢复被拒、正常重载、排除 Agent 工具拒绝伪造派工。',
  },
  {
    id: 'runtime-faults',
    script: 'runtime-faults.mjs',
    args: [],
    tier: 'core',
    categories: ['controller-registration', 'normal-readonly'],
    timeoutMs: 180000,
    coverage: '真实 Pi 总开关/故障关闭：关闭时零命令/零 ledger/零网络；桌面禁用零探测/锁；存储不可用降级且拒绝派工；旧 owner 不抢占；正常启动单 owner 并释放。',
  },
  {
    id: 'messaging-e2e',
    script: 'messaging-e2e.mjs',
    args: [],
    tier: 'core',
    categories: ['messaging'],
    timeoutMs: 180000,
    coverage: '真实 Pi 消息 E2E：父子 send_subagent_message/respond_to_coordinator、steer 队列、自定义回复探针、消息 ledger 不存正文、wait/query、仅回环。',
  },
  {
    id: 'messaging-lifecycle-e2e',
    script: 'messaging-lifecycle-e2e.mjs',
    args: [],
    tier: 'core',
    categories: ['messaging', 'resume'],
    timeoutMs: 240000,
    coverage: '真实 Pi 消息生命周期：容量排队交付、resume_if_ended 后台延续 successor fork/resumed_background、停止对账 submitted/steered -> unknown 不重投、ledger 脱敏。',
  },
  {
    id: 'native-desktop-rpc',
    script: 'native-desktop-rpc.mjs',
    args: [],
    tier: 'core',
    categories: ['desktop'],
    requires: ['cua-driver'],
    timeoutMs: 180000,
    coverage: '真实 Pi 原生桌面 RPC：默认声明、/skill:computer-use 展开、默认禁用零探测/锁/对话框、危险键阻止、环境禁用隐藏 computer、显式 --tools 排除保持。',
  },
  {
    id: 'desktop-real',
    script: 'desktop-real.mjs',
    args: [],
    tier: 'core',
    categories: ['desktop'],
    requires: ['cua-driver', 'powershell'],
    timeoutMs: 300000,
    coverage: '真实 cua-driver 0.28.2 + 自建 WinForms 窗口：真实 /agents 设置开关、七项桌面动作零确认、截图/缩放载荷校验、锁行/epoch、临时/ledger 脱敏、无残留进程/图片文件。',
  },
  {
    id: 'desktop-worker',
    script: 'desktop-worker.mjs',
    args: [],
    tier: 'core',
    categories: ['desktop', 'normal-readonly'],
    requires: ['cua-driver', 'powershell'],
    timeoutMs: 300000,
    coverage: '真实 Pi 桌面 Worker：默认角色七项动作零确认、computer_use:false 角色无桌面工具、全局关闭仅剩 status、锁释放与进程/文件清理。',
  },
  {
    id: 'bounded-shell-bg-runs',
    script: 'bounded-shell-bg-runs.mjs',
    args: [],
    tier: 'core',
    categories: ['background', 'controller-registration'],
    requires: ['npm'],
    timeoutMs: 300000,
    coverage: '真实 Pi RPC 后台命令管理：npm run build 后台启动一次 START、TICK 推进、/agents -> Runs -> Background commands 查看输出/停止、停止后冻结、单次完成通知、无额外模型请求。',
  },
  {
    id: 'surface',
    script: 'surface.mjs',
    args: [],
    tier: 'core',
    categories: ['controller-registration', 'plan'],
    timeoutMs: 120000,
    coverage: '真实 Pi 主控注册与表面：恰好 9 个扩展命令无重复/无旧命令、/agents Roles/Role Pool 菜单零模型调用、业务提示与搜索/桌面表面、5 次 provider 流、零外联。',
  },
  {
    id: 'agents-overview-rpc',
    script: 'agents-overview-rpc.mjs',
    args: [],
    tier: 'core',
    categories: ['controller-registration', 'background'],
    timeoutMs: 240000,
    coverage: '真实 Pi /agents 总览与菜单：精确 9 命令/来源、严格 select 载荷与取消/超时/重复/单待答守卫、Runs/后台任务、Roles、workflows、设置/调度、诊断、top widget；菜单阶段零推理/网络/状态写。',
  },

  // ---- full-profile extended regressions --------------------------------
  {
    id: 'scoped-rpc-swarm',
    script: 'scoped-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 120000,
    coverage: '真实 Pi Scoped Swarm：两写任务、范围外文件不动、scoped 文件包装、写声明/接受回执、8 个子请求。',
  },
  {
    id: 'scoped-rpc-crew',
    script: 'scoped-rpc.mjs',
    args: ['--crew'],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 120000,
    coverage: '同上，Crew 模式。',
  },
  {
    id: 'six-task-rpc-swarm',
    script: 'six-task-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 150000,
    coverage: '真实 Pi 六任务依赖/波次/失败重试：7 个子请求、6 个接受、只读 Worker、启动顺序与依赖校验。',
  },
  {
    id: 'six-task-rpc-crew',
    script: 'six-task-rpc.mjs',
    args: ['--crew'],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 150000,
    coverage: '同上，Crew 模式。',
  },
  {
    id: 'stage3-integration',
    script: 'stage3-integration.mjs',
    args: [],
    tier: 'full',
    categories: ['normal-readonly', 'resume', 'crew-swarm'],
    timeoutMs: 180000,
    coverage: '真实 Pi 持久化集成：A01 五种旧编排模式单次派工/配置不变；A02 两可写+一只读并发边界；A05 容量3排队第4峰值3；A06 种子 workflow 自定义角色与有界提示/角色快照。',
  },
  {
    id: 'dispatch-resolution',
    script: 'dispatch-resolution-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['normal-readonly'],
    timeoutMs: 150000,
    coverage: '真实 Pi 派工模型/推理强度解析：父模型、subagentModel 设置/继承、/agent 预览、ledger 角色快照与子请求一致、不可用模型阻止零子请求。',
  },
  {
    id: 'dispatch-background',
    script: 'dispatch.mjs',
    args: ['--background'],
    tier: 'full',
    categories: ['normal-readonly', 'background'],
    timeoutMs: 120000,
    coverage: '真实 Pi 后台只读派工：Agent run_in_background、等待结果、请求数 5。',
  },
  {
    id: 'write-dispatch-shell',
    script: 'write-dispatch.mjs',
    args: ['--shell'],
    tier: 'full',
    categories: ['normal-readonly', 'background'],
    timeoutMs: 150000,
    coverage: '真实 Pi 可写 Worker 含 shell 边界、冲突/观察、SDK 与 ledger。',
  },
  {
    id: 'bounded-shell-rpc',
    script: 'bounded-shell-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['background', 'normal-readonly'],
    timeoutMs: 360000,
    coverage: '真实 Pi 主会话 Bash 限时/中止/进度 widget/工具描述/手动 bash/grep/观察字段与工具声明。',
  },
  {
    id: 'bounded-shell-worker',
    script: 'bounded-shell-worker.mjs',
    args: [],
    tier: 'full',
    categories: ['background', 'normal-readonly'],
    timeoutMs: 360000,
    coverage: '真实 Pi Worker Bash 限时/静默预算/父中止终止叶子、拒绝面（reader/探索角色/Plan Mode）、后台授权确认与单次启动。',
  },
  {
    id: 'role-config-rpc',
    script: 'role-config-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['controller-registration'],
    timeoutMs: 240000,
    coverage: '真实 Pi 角色配置菜单：本地化 /agents Roles、9 命令/来源、Role Pool 新建/编辑/模型/thinking 选择器、菜单阶段零推理/网络。',
  },
  {
    id: 'settings-migration-rpc',
    script: 'settings-migration-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['controller-registration'],
    timeoutMs: 240000,
    coverage: '真实 Pi 设置迁移：旧 subagents.json 字节迁移到 forgeharness.json、双语设置/编辑、重启持久化。',
  },
  {
    id: 'plan-stage4-p01',
    script: 'stage4-p01.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'resume'],
    timeoutMs: 300000,
    coverage: '真实 Pi Plan 会话隔离与恢复：草稿独立、未批准/跨会话拒绝、批准运行/关闭、重载后普通行为恢复。',
  },
  {
    id: 'plan-stage4-p02',
    script: 'stage4-p02.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'normal-readonly'],
    timeoutMs: 360000,
    coverage: '真实 Pi Plan Mode 只读约束：草稿/退出/重启后 bash/write/Agent/rpc/调度子代理全部阻断，保留只读调查与只读状态。',
  },
  {
    id: 'plan-stage4-p03',
    script: 'stage4-p03.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'crew-swarm'],
    timeoutMs: 360000,
    coverage: '真实 Pi Plan 审批语义：批准/授权/范围再批准分离，与 swarm 对象绑定。',
  },
  {
    id: 'matrix-rpc',
    script: 'matrix-rpc.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'crew-swarm', 'goal'],
    timeoutMs: 240000,
    coverage: '真实 Pi 12 组合（Plan×Solo/Crew/Swarm×Goal）工具调用顺序、确认次数、零错误、零真实 token、零出站（setup-only 性质见缺口说明）。',
  },
  {
    id: 'matrix-isolation',
    script: 'matrix-isolation.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'isolation', 'controller-registration'],
    timeoutMs: 180000,
    coverage: '真实 Pi 多会话隔离：外部 skill 共存、Plan 不跨会话/伪造批准/只读边界、可信批准、持久 handoff 与旧会话 fencing、旧 .opencode 材料忽略。',
  },
  {
    id: 'completion-matrix',
    script: 'completion-matrix.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'crew-swarm', 'goal'],
    timeoutMs: 480000,
    coverage: '真实 Pi 12 组合完成矩阵：计划 tick/关闭、swarm/crew 关闭、goal 完成、校验与接受状态、零真实 token/出站。',
  },
  {
    id: 'stage5-f01-swarm',
    script: 'stage5-f01.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 240000,
    coverage: '真实 Pi 六任务依赖矩阵（Swarm）：A/B 起始、依赖接受后启动、波次与同波依赖等待、两席位并发上限、完整接受状态。',
  },
  {
    id: 'stage5-f01-crew',
    script: 'stage5-f01.mjs',
    args: ['--crew'],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 240000,
    coverage: '同上，Crew 模式。',
  },
  {
    id: 'stage5-f01-rework',
    script: 'stage5-f01-rework.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 240000,
    coverage: '真实 Pi 返工分支：已接受任务不重跑、失败报告不自动接受、受信 /swarm rework 有界尝试、预算耗尽阻止、最新证据接受、旧失败保留。',
  },
  {
    id: 'stage5-f02',
    script: 'stage5-f02.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 240000,
    coverage: '真实 Pi 统一接受：空执行/预存文本/失败冻结检查/预算中止拒绝；有界自动重试；/swarm accept 受信无修改接受。',
  },
  {
    id: 'stage5-f02-budget',
    script: 'stage5-f02-budget.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm'],
    timeoutMs: 180000,
    coverage: '真实 Pi 预算中止：静默 Worker 被回合上限截断，回执 blocked_budget、reconcile 标失败、接受被拒。',
  },
  {
    id: 'stage5-controls',
    script: 'stage5-controls.mjs',
    args: [],
    tier: 'full',
    categories: ['crew-swarm', 'model-controls'],
    timeoutMs: 300000,
    coverage: '真实 Pi 控制命令：/swarm pause|resume|stop 与 /crew pause 归属拒绝、暂停不派新/不自动接受、恢复不重跑、停止撤销授权并阻止迟到批准、错误关闭报告缺口的合法顺序。',
  },
  {
    id: 'stage6-g01-queue',
    script: 'stage6-g01-queue.mjs',
    args: [],
    tier: 'full',
    categories: ['goal', 'resume'],
    timeoutMs: 240000,
    coverage: '真实 Pi Goal 队列/重启：Goal 监督队列、预算/回合保留、执行暂停优先、重启后 head 与暂停状态持久、独立执行恢复。',
  },
  {
    id: 'stage6-g02-progress',
    script: 'stage6-g02-progress.mjs',
    args: [],
    tier: 'full',
    categories: ['goal', 'resume'],
    timeoutMs: 240000,
    coverage: '真实 Pi Goal 进度/唤醒：回执持久、无进展计数、预算耗尽不排队 resume wake、显式恢复保留预算。',
  },
  {
    id: 'stage6-g03-zero',
    script: 'stage6-g03-zero.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'goal', 'resume'],
    timeoutMs: 240000,
    coverage: '真实 Pi 零推理/唤醒关闭边界：Goal 回执与自动唤醒开关、暂停时不唤醒、合法 resume 事件、零真实 token/出站。',
  },
  {
    id: 'stage6-g04-exceptions',
    script: 'stage6-g04-exceptions.mjs',
    args: [],
    tier: 'full',
    categories: ['plan', 'crew-swarm', 'goal', 'resume'],
    timeoutMs: 600000,
    coverage: '真实 Pi 12 组合异常矩阵：提前关闭拒绝、持久中断/重启恢复、恢复后合法关闭顺序；仅回环、零真实 token。',
  },
];

const CATEGORY_DESCRIPTIONS = {
  'runtime-core': '共享核心注入与核事件单次执行（3.1 新增重点）',
  isolation: '隔离与真实用户配置不污染',
  plan: 'Plan 模式/审批/隔离/只读',
  goal: 'Goal 监督/完成/预算/唤醒',
  'crew-swarm': 'Crew 与 Swarm 派工、依赖、写声明、接受、返工、控制',
  'normal-readonly': '普通/只读 Worker、工具边界与 Bounded Bash',
  resume: '持久化、崩溃/重启、handoff、fork/恢复',
  messaging: '父子消息、steer、生命周期与续行',
  desktop: '原生桌面权限、全局开关、真实 cua-driver 动作',
  background: '后台命令/任务、持久回执、后台管理 UI 与注册',
  'controller-registration': '主控命令/菜单/设置注册与去重',
  'model-controls': '执行控制命令与 ownership',
};

const GAPS = [
  '截图交付缺口：现有真实 Pi RPC 夹具不落盘截图文件。desktop-real/desktop-worker 在内存中校验真实 capture/vision/zoom 图像尺寸、内容与脱敏但不保存 PNG/JPEG；tui-* 是终端文本/模型模拟而非 OS 截图。3.1 的“记录截图”仍需另取真实 Windows Terminal 截图或补充专门截屏探针。',
  '只读 inMemory / 普通持久化 / fork 存储语义未直接断言：现有夹具覆盖只读角色工具边界、--no-session 主会话、stage2/restart 持久化工作流恢复、messaging-lifecycle 的 successor fork；但没有夹具直接检查 PI_FORGE_DATA_DIR/sessions 下只读 Worker 无 JSONL、普通 Worker 有 JSONL、恢复会话从既有 session 文件 fork。需要补充会话落盘/不落盘探针。',
  'Worker 不重复加载主控界面/命令/派工器/调度器缺少直接探针：runtime-core-e2e 验证了共享压缩钩子主/Worker 各一次、工具声明精确、扩展命令唯一；Worker 夹具也验证无 Agent/治理/桌面工具；但没有直接枚举 Worker 侧 UI/命令/调度器注册数。若要求逐项“零重复注册”证据，需要新增 Worker 注册 introspection 探针。',
  '无重复后台注册为间接覆盖：surface/agents-overview 断言主会话恰好 9 个扩展命令且无重复，runtime-core-e2e 断言命令与每请求工具声明唯一，restart/stage2 断言无重复 dispatch/attempt/receipt；但没有直接的后台 hook/scheduler 注册计数（尤其重载/resume 后）。',
  '零外网是 Node 层最佳努力而非 OS 防火墙：夹具使用白名单环境、回环脚本 provider、零真实 token 断言与 network-guard.cjs（Node TCP/DNS preload）；gate 额外给夹具父进程加 preload 并记录父进程网络日志。cua-driver/PowerShell/npm 等非 Node 子进程不经过该 preload，不能据此宣称 OS 级网络隔离。',
  '桌面夹具环境要求：native-desktop-rpc/desktop-real/desktop-worker 需要 cua-driver 0.28.2 位于 %LOCALAPPDATA%\\Programs\\Cua\\cua-driver\\bin 以及可交互 Windows 桌面会话；缺失时 gate 将 blocked/fail，不伪造通过。',
  '矩阵与阶段夹具语义边界：matrix-rpc 是 setup-only（验证调用顺序/确认/零错误），完整完成与异常矩阵由 completion-matrix、stage6-g04 覆盖；swarm-authorization.mjs 是 node:test 单元测试而非真实 Pi，未纳入本 gate。',
  '本 gate 只覆盖 3.1 列出的相关真实 Pi RPC 回归，不替代 3.3 的 typecheck/build/全量单测/严格校验/安装验证；tasks.md 中 2.1、2.3–2.6 的运行时/外部扩展信任契约也未由本 gate 完整覆盖。core profile 会省略 full 中的 stage/matrix 扩展用例（--list 可查看）。',
];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function usage() {
  return [
    'Usage: node archive/2026-12-21-runtime/gate/gate.mjs [options]',
    '',
    'Options:',
    '  --list                  List cases, categories, coverage and known gaps; run nothing',
    '  --profile <full|core>   Case set (default: full). core is representative across all categories',
    '  --category <a,b>        Only cases matching any category (e.g. plan,goal,desktop)',
    '  --case <id,id>          Only exact case ids from --list',
    '  --extension <path>      Candidate extension file to load (default: PI_FORGE_DIST, else dist/index.js, else src/index.ts)',
    '  --out <dir>             Evidence directory (default: archive/2026-12-21-runtime/gate/runs/<timestamp>)',
    '  --timeout-scale <n>     Multiply per-case timeout (default 1; e.g. 1.5 on a slow machine)',
    '  --keep-stage            Keep the temporary shadow stage even on all-pass',
    '  --help                  Show this help and the case list',
    '',
    'The gate never runs npm build and never edits repository source files.',
    'It can be pointed at a built candidate with --extension dist/index.js or another file.',
  ].join('\n');
}

function parseCli(argv) {
  const opts = {
    profile: 'full',
    categories: null,
    cases: null,
    extension: null,
    out: null,
    timeoutScale: 1,
    keepStage: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const key = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${key}`);
      return next;
    };
    if (key === '--list') opts.list = true;
    else if (key === '--help' || key === '-h') opts.help = true;
    else if (key === '--keep-stage') opts.keepStage = true;
    else if (key === '--profile') opts.profile = value();
    else if (key === '--category') opts.categories = value().split(',').map(v => v.trim()).filter(Boolean);
    else if (key === '--case') opts.cases = value().split(',').map(v => v.trim()).filter(Boolean);
    else if (key === '--extension') opts.extension = value();
    else if (key === '--out') opts.out = value();
    else if (key === '--timeout-scale') opts.timeoutScale = Number(value());
    else throw new Error(`unknown option: ${raw}`);
  }
  if (!['full', 'core'].includes(opts.profile)) throw new Error(`unknown profile: ${opts.profile}`);
  if (!(opts.timeoutScale > 0.05 && opts.timeoutScale <= 20)) throw new Error('timeout-scale must be between 0.05 and 20');
  return opts;
}

function printCoverageAndGaps() {
  console.log('\n=== Cases ===');
  for (const tier of ['core', 'full']) {
    console.log(`\n[${tier}]`);
    for (const c of CASES.filter(item => item.tier === tier)) {
      const req = c.requires?.length ? ` requires=${c.requires.join(',')}` : '';
      const args = c.args?.length ? ` ${c.args.join(' ')}` : '';
      console.log(`  ${c.id.padEnd(28)} ${String(c.timeoutMs / 1000).padStart(3)}s  [${c.categories.join(', ')}]  ${c.script}${args}${req}`);
      console.log(`    ${c.coverage}`);
    }
  }
  console.log('\n=== Category index ===');
  for (const [category, description] of Object.entries(CATEGORY_DESCRIPTIONS)) {
    const coreIds = CASES.filter(c => c.tier === 'core' && c.categories.includes(category)).map(c => c.id);
    const fullIds = CASES.filter(c => c.tier === 'full' && c.categories.includes(category)).map(c => c.id);
    console.log(`  ${category}: ${description}`);
    console.log(`    core: ${coreIds.length ? coreIds.join(', ') : '(none)'}`);
    console.log(`    full adds: ${fullIds.length ? fullIds.join(', ') : '(none)'}`);
  }
  console.log('\n=== Known gaps / limitations ===');
  GAPS.forEach((gap, i) => console.log(`  ${i + 1}. ${gap}`));
  console.log('\n=== Launch examples ===');
  console.log('  node archive/2026-12-21-runtime/gate/gate.mjs --list');
  console.log('  node archive/2026-12-21-runtime/gate/gate.mjs --extension dist/index.js --profile full');
  console.log('  node archive/2026-12-21-runtime/gate/gate.mjs --profile core');
  console.log('  node archive/2026-12-21-runtime/gate/gate.mjs --category plan,goal,crew-swarm --extension dist/index.js');
  console.log('  node archive/2026-12-21-runtime/gate/gate.mjs --case runtime-core-e2e,desktop-real --extension dist/index.js');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

function toPosix(value) {
  return value.replaceAll('\\', '/');
}

function jsStringEscape(value) {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('"', '\\"');
}

function readJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readJsonlRows(file) {
  if (!file || !existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { rows.push({ malformed: line }); }
  }
  return rows;
}

function findOnPath(command) {
  const pathValue = process.env.PATH || process.env.Path || '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function checkRequirements(requires = []) {
  const checks = [];
  for (const requirement of requires) {
    if (requirement === 'cua-driver') {
      const file = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
      checks.push({
        requirement,
        ok: existsSync(file),
        detail: existsSync(file) ? file : `missing cua-driver: ${file}`,
      });
    } else if (requirement === 'powershell') {
      const file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      checks.push({
        requirement,
        ok: existsSync(file),
        detail: existsSync(file) ? file : `missing powershell: ${file}`,
      });
    } else if (requirement === 'npm') {
      const file = findOnPath('npm.cmd') || findOnPath('npm');
      checks.push({
        requirement,
        ok: Boolean(file),
        detail: file || 'npm not found on PATH',
      });
    } else {
      checks.push({ requirement, ok: false, detail: `unknown requirement: ${requirement}` });
    }
  }
  return checks;
}

function userConfigSnapshot() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const files = [
    path.join(home, '.pi', 'agent', 'settings.json'),
    path.join(home, '.pi', 'agent', 'forgeharness.json'),
  ];
  const snapshot = {};
  for (const file of files) {
    try {
      if (existsSync(file)) {
        const st = statSync(file);
        snapshot[file] = { exists: true, size: st.size, mtimeMs: st.mtimeMs, sha256: sha256File(file) };
      } else {
        snapshot[file] = { exists: false };
      }
    } catch (error) {
      snapshot[file] = { exists: false, error: String(error?.message || error) };
    }
  }
  return snapshot;
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function extractJsonObjects(text) {
  const objects = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) break;
    try {
      objects.push(JSON.parse(text.slice(start, end + 1)));
      cursor = end + 1;
    } catch {
      cursor = start + 1;
    }
  }
  return objects;
}

const METRIC_KEYS = [
  'requestCounts', 'streams', 'children', 'childRequests', 'parentRequests', 'dispatches',
  'requests', 'requestCount', 'requestTotal', 'totalRequests', 'providerRequests',
  'providerCalls', 'loopbackRequests', 'loopbackConnections', 'localConnections',
  'blockedOutboundAttempts', 'outboundAttempts', 'outboundNonLoopback', 'tokens',
  'reportedParentTokens', 'realInference', 'realModelTokens', 'realModelRequests',
  'passed', 'extensionCommands',
];

function extractMetrics(stdoutText, stderrText) {
  const tail = `${stdoutText.slice(-500000)}\n${stderrText.slice(-100000)}`;
  const objects = extractJsonObjects(tail);
  const metrics = {};
  for (const obj of objects.slice().reverse()) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const key of METRIC_KEYS) {
      if (key in obj && !(key in metrics)) {
        const value = obj[key];
        if (key === 'requestCounts' && value && typeof value === 'object' && !Array.isArray(value)) {
          metrics[key] = value;
        } else if (['number', 'string', 'boolean'].includes(typeof value) || value === null) {
          metrics[key] = value;
        }
      }
    }
  }
  const last = objects.at(-1);
  return {
    metrics,
    lastJsonKeys: last && typeof last === 'object' && !Array.isArray(last) ? Object.keys(last).slice(0, 60) : [],
  };
}

function detectOutputViolations(combinedText) {
  const violations = [];
  const patterns = [
    // Numeric counters > 0 are definitive; array-valued rows from
    // desktop-real ("network": [...loopback rows...]) are allowed-loopback
    // records, so they are checked structurally in the metrics extraction
    // instead of flagged here.
    { label: 'blockedOutboundAttempts>0', re: /"(?:blockedOutboundAttempts|outboundAttempts)"\s*:\s*([1-9]\d*)/g },
    { label: 'blockedOutboundAttempts non-empty array', re: /"blockedOutboundAttempts"\s*:\s*\[(?!\s*\])/g },
    { label: 'outboundNonLoopback>0', re: /"outboundNonLoopback"\s*:\s*([1-9]\d*)/g },
    { label: 'realInference>0', re: /"(?:realInference|realModelTokens|realModelRequests)"\s*:\s*([1-9]\d*)/g },
  ];
  for (const { label, re } of patterns) {
    re.lastIndex = 0;
    if (re.test(combinedText)) violations.push(label);
  }
  if (/\bDRIVER_FAILED\b/.test(combinedText)) violations.push('DRIVER_FAILED marker in output');
  return violations;
}

function killProcessTree(pid) {
  if (!pid) return { ok: false, detail: 'no pid' };
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    return {
      ok: result.status === 0,
      status: result.status,
      stdout: String(result.stdout || '').slice(0, 500),
      stderr: String(result.stderr || '').slice(0, 500),
      error: result.error ? String(result.error) : undefined,
    };
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return { ok: true, signal: 'SIGKILL', group: true };
  } catch (groupError) {
    try {
      process.kill(pid, 'SIGKILL');
      return { ok: true, signal: 'SIGKILL', group: false };
    } catch (error) {
      return { ok: false, detail: String(error || groupError) };
    }
  }
}

const BASE_ENV_KEYS = [
  'SystemRoot', 'WINDIR', 'ComSpec', 'SystemDrive', 'PATH', 'PATHEXT',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'CommonProgramFiles(x86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432', 'OS',
];

function makeParentEnvRoot(base, label) {
  const root = path.join(base, label);
  mkdirSync(root, { recursive: true });
  for (const dir of ['tmp', 'appdata', 'xdg-config', 'xdg-data', 'xdg-state', 'xdg-cache', 'npm-cache']) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  writeFileSync(path.join(root, 'npmrc'), [
    'offline=true',
    'update-notifier=false',
    'audit=false',
    'fund=false',
    '',
  ].join('\n'), 'utf8');
  return root;
}

function buildChildEnv({ parentRoot, piPath, extensionPath, guardPath, networkLog }) {
  const env = {};
  for (const key of BASE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // Real LOCALAPPDATA is kept only so desktop fixtures can locate and COPY the
  // installed cua-driver into their own isolated fixture LOCALAPPDATA. Every
  // fixture still constructs its own isolated env for the real Pi child.
  if (process.env.LOCALAPPDATA) env.LOCALAPPDATA = process.env.LOCALAPPDATA;
  // Real HOME/USERPROFILE are kept only so empty-session can hash-compare the
  // real ~/.pi config (the fixture child itself still gets a fully isolated
  // env). Everything credential-like stays out: the whitelist above is
  // exhaustive; no API key/token/provider variable is ever copied.
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
  env.APPDATA = path.join(parentRoot, 'appdata');
  env.TEMP = path.join(parentRoot, 'tmp');
  env.TMP = env.TEMP;
  env.XDG_CONFIG_HOME = path.join(parentRoot, 'xdg-config');
  env.XDG_DATA_HOME = path.join(parentRoot, 'xdg-data');
  env.XDG_STATE_HOME = path.join(parentRoot, 'xdg-state');
  env.XDG_CACHE_HOME = path.join(parentRoot, 'xdg-cache');
  env.PI_CMD = piPath;
  env.PI_FORGE_DIST = extensionPath;
  env.PI_OFFLINE = '1';
  env.NO_UPDATE_NOTIFIER = '1';
  env.NPM_CONFIG_OFFLINE = 'true';
  env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  env.NPM_CONFIG_AUDIT = 'false';
  env.NPM_CONFIG_FUND = 'false';
  env.NPM_CONFIG_CACHE = path.join(parentRoot, 'npm-cache');
  env.NPM_CONFIG_USERCONFIG = path.join(parentRoot, 'npmrc');
  env.OFFLINE_PARENT_GUARD = '1';
  if (guardPath) env.NODE_OPTIONS = `--require="${toPosix(guardPath)}"`;
  if (networkLog) env.OFFLINE_NETWORK_LOG = networkLog;
  return env;
}

function copyShadowStage(candidatePath) {
  if (!existsSync(offlineSource)) throw new Error(`tests/offline not found: ${offlineSource}`);
  const stageRoot = mkdtempSync(path.join(repoRoot, '.pi-forge-runtime-gate-stage-'));
  const stageOffline = path.join(stageRoot, 'offline');
  cpSync(offlineSource, stageOffline, {
    recursive: true,
    dereference: true,
    filter(source) {
      if (path.resolve(source) === path.resolve(offlineSource)) return true;
      return !path.basename(source).startsWith('.');
    },
  });
  // tests/offline/network-guard.cjs normally preloads the Pi child, so it only
  // exempts literal dns.lookup('127.0.0.1') when PI_INTERACTIVE_PROVIDER_PORT is
  // set. Gate also preloads the fixture parent, whose own server.listen(...,
  // '127.0.0.1') makes Node call dns.lookup for the literal address. Patch only
  // this disposable stage copy, gated by OFFLINE_PARENT_GUARD set in buildChildEnv.
  const stagedGuard = path.join(stageOffline, 'network-guard.cjs');
  if (existsSync(stagedGuard)) {
    const guardBefore = readFileSync(stagedGuard, 'utf8');
    const guardNeedle = "if (key === 'lookup' && host === '127.0.0.1' && process.env.PI_INTERACTIVE_PROVIDER_PORT) {";
    if (!guardBefore.includes(guardNeedle)) {
      throw new Error('network-guard.cjs lookup allow rule changed; update gate parent-guard patch');
    }
    writeFileSync(stagedGuard, guardBefore.replace(
      guardNeedle,
      "if (key === 'lookup' && host === '127.0.0.1' && (process.env.PI_INTERACTIVE_PROVIDER_PORT || process.env.OFFLINE_PARENT_GUARD === '1')) {",
    ), 'utf8');
  }
  const relativeCandidate = toPosix(path.relative(stageOffline, candidatePath));
  const escapedCandidate = jsStringEscape(relativeCandidate);
  let filesRewritten = 0;
  let replacements = 0;
  for (const name of readdirSync(stageOffline)) {
    if (!/\.(?:mjs|js|cjs)$/.test(name)) continue;
    const file = path.join(stageOffline, name);
    if (!statSync(file).isFile()) continue;
    const before = readFileSync(file, 'utf8');
    let after = before;
    const pairs = [
      ["'../../src/index.ts'", `'${escapedCandidate}'`],
      ["'../../dist/index.js'", `'${escapedCandidate}'`],
      ['"../../src/index.ts"', `"${escapedCandidate}"`],
      ['"../../dist/index.js"', `"${escapedCandidate}"`],
    ];
    for (const [from, to] of pairs) {
      const count = after.split(from).length - 1;
      if (count > 0) {
        after = after.split(from).join(to);
        replacements += count;
      }
    }
    if (after !== before) {
      writeFileSync(file, after, 'utf8');
      filesRewritten += 1;
    }
  }
  return { stageRoot, stageOffline, relativeCandidate, filesRewritten, replacements };
}

function runOneCase({ testCase, stageOffline, parentBase, runDir, piPath, extensionPath, guardPath, timeoutMs }) {
  return new Promise((resolve) => {
    const scriptPath = path.join(stageOffline, testCase.script);
    if (!existsSync(scriptPath)) {
      resolve({
        id: testCase.id,
        status: 'fail',
        exitCode: null,
        timedOut: false,
        elapsedMs: 0,
        stdoutLog: null,
        stderrLog: null,
        parentNetworkLog: null,
        parentNetworkRows: [],
        violations: [`staged fixture missing: ${scriptPath}`],
        metrics: {},
        lastJsonKeys: [],
      });
      return;
    }
    const parentRoot = makeParentEnvRoot(parentBase, testCase.id);
    const stdoutLog = path.join(runDir, `${testCase.id}.stdout.log`);
    const stderrLog = path.join(runDir, `${testCase.id}.stderr.log`);
    const parentNetworkLog = path.join(runDir, `${testCase.id}.parent-network.jsonl`);
    const env = buildChildEnv({
      parentRoot,
      piPath,
      extensionPath,
      guardPath,
      networkLog: parentNetworkLog,
    });
    const started = Date.now();
    const outFd = openSync(stdoutLog, 'w');
    const errFd = openSync(stderrLog, 'w');
    let outTail = '';
    let errTail = '';
    let timedOut = false;
    let settled = false;
    let spawnError = null;
    const killAttempts = [];
    const child = spawn(process.execPath, [scriptPath, ...(testCase.args || [])], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    activeChild = child;
    child.stdout.on('data', chunk => {
      try { writeSync(outFd, chunk); } catch { /* best effort */ }
      outTail = `${outTail}${chunk.toString()}`.slice(-500000);
    });
    child.stderr.on('data', chunk => {
      try { writeSync(errFd, chunk); } catch { /* best effort */ }
      errTail = `${errTail}${chunk.toString()}`.slice(-150000);
    });
    child.on('error', error => { spawnError = String(error?.stack || error); });
    const timer = setTimeout(() => {
      timedOut = true;
      const killed = killProcessTree(child.pid);
      killAttempts.push(killed);
      setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGKILL'); } catch { /* best effort */ }
        }
      }, 5000).unref?.();
    }, timeoutMs);
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { closeSync(outFd); } catch { /* best effort */ }
      try { closeSync(errFd); } catch { /* best effort */ }
      if (activeChild === child) activeChild = null;
      const elapsedMs = Date.now() - started;
      const parentNetworkRows = readJsonlRows(parentNetworkLog);
      const violations = detectOutputViolations(`${outTail}\n${errTail}`);
      if (spawnError) violations.push(`spawn error: ${spawnError.split('\n')[0]}`);
      if (parentNetworkRows.length > 0) violations.push(`parent network guard recorded ${parentNetworkRows.length} event(s)`);
      if (timedOut) violations.push(`timeout after ${timeoutMs}ms; process tree kill attempted`);
      let status = 'pass';
      if (timedOut) status = 'timeout';
      else if (code !== 0 || spawnError) status = 'fail';
      else if (violations.length > 0) status = 'fail';
      const { metrics, lastJsonKeys } = extractMetrics(outTail, errTail);
      resolve({
        id: testCase.id,
        status,
        exitCode: code,
        signal: signal || null,
        timedOut,
        elapsedMs,
        timeoutMs,
        stdoutLog,
        stderrLog,
        parentNetworkLog,
        parentNetworkRows,
        killAttempts,
        violations,
        metrics,
        lastJsonKeys,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
let activeChild = null;
process.once('SIGINT', () => {
  if (activeChild?.pid) killProcessTree(activeChild.pid);
  console.error('\nInterrupted; killed active case process tree.');
  process.exit(130);
});

async function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`Argument error: ${error.message}\n`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    console.log(usage());
    console.log('');
    printCoverageAndGaps();
    return;
  }
  if (opts.list) {
    console.log(`Repository: ${repoRoot}`);
    console.log(`Offline fixtures: ${offlineSource}`);
    printCoverageAndGaps();
    return;
  }

  const allCategories = Object.keys(CATEGORY_DESCRIPTIONS);
  if (opts.categories) {
    const unknown = opts.categories.filter(category => !allCategories.includes(category));
    if (unknown.length) {
      console.error(`Unknown categories: ${unknown.join(', ')}\nAvailable: ${allCategories.join(', ')}`);
      process.exitCode = 2;
      return;
    }
  }
  if (opts.cases) {
    const knownIds = new Set(CASES.map(item => item.id));
    const unknown = opts.cases.filter(id => !knownIds.has(id));
    if (unknown.length) {
      console.error(`Unknown cases: ${unknown.join(', ')}\nUse --list to see valid case ids.`);
      process.exitCode = 2;
      return;
    }
  }

  let selected = CASES.filter(item => opts.profile === 'full' || item.tier === 'core');
  if (opts.categories) {
    selected = selected.filter(item => item.categories.some(category => opts.categories.includes(category)));
  }
  if (opts.cases) {
    selected = selected.filter(item => opts.cases.includes(item.id));
  }
  if (selected.length === 0) {
    console.error('No cases selected. Use --list to inspect profiles/categories.');
    process.exitCode = 2;
    return;
  }

  // Resolve candidate. Never build.
  let extensionPath;
  let extensionSourceKind;
  if (opts.extension) {
    extensionPath = path.isAbsolute(opts.extension) ? opts.extension : path.resolve(repoRoot, opts.extension);
    extensionSourceKind = 'explicit';
  } else if (process.env.PI_FORGE_DIST) {
    extensionPath = path.isAbsolute(process.env.PI_FORGE_DIST)
      ? process.env.PI_FORGE_DIST
      : path.resolve(repoRoot, process.env.PI_FORGE_DIST);
    extensionSourceKind = 'env:PI_FORGE_DIST';
  } else if (existsSync(defaultExtension)) {
    extensionPath = defaultExtension;
    extensionSourceKind = 'dist-default';
  } else {
    extensionPath = sourceExtension;
    extensionSourceKind = 'src-fallback';
  }
  extensionPath = path.resolve(extensionPath);
  if (!existsSync(extensionPath) || !statSync(extensionPath).isFile()) {
    console.error(`Candidate extension not found: ${extensionPath}`);
    console.error('The gate never builds. Build first or pass --extension <file> (for source: src/index.ts).');
    process.exitCode = 2;
    return;
  }

  if (!existsSync(piPathForPreflight())) {
    console.error(`Pi launcher not found: ${piPathForPreflight()}`);
    process.exitCode = 2;
    return;
  }
  const nodeParts = process.versions.node.split('.').map(Number);
  if (nodeParts[0] < 22 || (nodeParts[0] === 22 && nodeParts[1] < 5)) {
    console.error(`Node >= 22.5 required (node:sqlite); current ${process.versions.node}`);
    process.exitCode = 2;
    return;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.resolve(opts.out || path.join(here, 'runs', timestamp));
  const parentBase = path.join(runDir, '.parent-env');
  mkdirSync(parentBase, { recursive: true });

  const userConfigBefore = userConfigSnapshot();
  const preflightParent = makeParentEnvRoot(parentBase, 'preflight');
  const preflightNetworkLog = path.join(runDir, 'preflight-network.jsonl');
  const guardSource = path.join(offlineSource, 'network-guard.cjs');
  const preflightEnv = buildChildEnv({
    parentRoot: preflightParent,
    piPath: piPathForPreflight(),
    extensionPath,
    guardPath: guardSource,
    networkLog: preflightNetworkLog,
  });

  // Pi and local SDK version preflight (host check, not a build/candidate run).
  const sdkPackage = path.join(repoRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
  let sdkVersion = null;
  if (existsSync(sdkPackage)) {
    try { sdkVersion = readJsonFile(sdkPackage).version; } catch { /* handled below */ }
  }
  const versionCheck = spawnSync(
    process.env.ComSpec || 'cmd.exe',
    ['/d', '/s', '/c', `""${piPathForPreflight().replaceAll('"', '""')}" --version"`],
    {
      cwd: repoRoot,
      env: preflightEnv,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  );
  const hostPiVersion = String(versionCheck.stdout || '').trim();
  const preflightNetworkRows = readJsonlRows(preflightNetworkLog);
  const preflightErrors = [];
  if (sdkVersion !== expectedPiVersion) preflightErrors.push(`local SDK version is ${sdkVersion}, expected ${expectedPiVersion} (${sdkPackage})`);
  if (versionCheck.status !== 0) preflightErrors.push(`Pi --version failed: ${String(versionCheck.stderr || versionCheck.error || '').slice(0, 400)}`);
  else if (hostPiVersion !== expectedPiVersion) preflightErrors.push(`Pi --version returned "${hostPiVersion}", expected ${expectedPiVersion}`);
  if (preflightNetworkRows.length > 0) preflightErrors.push(`preflight Pi --version triggered network guard rows: ${JSON.stringify(preflightNetworkRows.slice(0, 5))}`);
  if (preflightErrors.length > 0) {
    console.error('Preflight failed:');
    for (const message of preflightErrors) console.error(`  - ${message}`);
    process.exitCode = 2;
    return;
  }

  const requirementChecks = checkRequirements([...new Set(selected.flatMap(item => item.requires || []))]);

  let stage;
  try {
    stage = copyShadowStage(extensionPath);
  } catch (error) {
    console.error(`Shadow staging failed: ${error?.stack || error}`);
    process.exitCode = 2;
    return;
  }
  const guardPath = path.join(stage.stageOffline, 'network-guard.cjs');

  const extensionStat = statSync(extensionPath);
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    profile: opts.profile,
    selection: {
      categories: opts.categories,
      caseIds: selected.map(item => item.id),
      notSelectedCaseIds: CASES.filter(item => !selected.some(chosen => chosen.id === item.id)).map(item => item.id),
    },
    extension: {
      path: extensionPath,
      sourceKind: extensionSourceKind,
      size: extensionStat.size,
      mtimeMs: extensionStat.mtimeMs,
      sha256: sha256File(extensionPath),
      rewrittenRelativeFromStage: stage.relativeCandidate,
      stagedFilesRewritten: stage.filesRewritten,
      stagedLiteralReplacements: stage.replacements,
    },
    pi: {
      path: piPathForPreflight(),
      version: hostPiVersion,
      localSdkVersion: sdkVersion,
    },
    node: process.version,
    platform: process.platform,
    timeoutScale: opts.timeoutScale,
    outDir: runDir,
    stageRoot: stage.stageRoot,
    stageKept: null,
    requirements: requirementChecks,
    isolation: {
      mode: 'whitelist child env + Node network-guard preload on fixture process + loopback-only scripted providers + zero real token assertions',
      parentGuardPreflight: true,
      parentNetworkGuardLogs: true,
      localAppDataKeptForDriverCopyLookup: true,
      userConfigBefore,
      userConfigAfter: null,
      userConfigUnchanged: null,
      limitation: 'Node preload guard is best-effort; native/PowerShell/npm child processes are outside the preload.',
    },
    cases: [],
    coverage: [],
    gaps: GAPS,
    passed: false,
  };

  console.log(`Repository: ${repoRoot}`);
  console.log(`Candidate:  ${extensionPath}`);
  console.log(`            (${extensionSourceKind}; sha256=${report.extension.sha256.slice(0, 16)}…, ${report.extension.size} bytes)`);
  if (extensionSourceKind === 'src-fallback') {
    console.log('NOTE: dist/index.js is absent; using src/index.ts. The gate did not build anything.');
  }
  console.log(`Pi host:    ${report.pi.path} (${hostPiVersion}), local SDK ${sdkVersion}, Node ${process.version}`);
  console.log(`Profile:    ${opts.profile} (${selected.length}/${CASES.length} cases selected)`);
  console.log(`Evidence:   ${runDir}`);
  console.log(`Shadow:     ${stage.stageRoot} (rewrote ${stage.filesRewritten} files / ${stage.replacements} literals)`);
  if (stage.relativeCandidate !== '../../src/index.ts' && stage.relativeCandidate !== '../../dist/index.js') {
    console.log(`Stage relative candidate: ${stage.relativeCandidate}`);
  }
  const where = opts.cases ? ` --case ${opts.cases.join(',')}` : opts.categories ? ` --category ${opts.categories.join(',')}` : ` --profile ${opts.profile}`;
  console.log(`Repro:      node archive/2026-12-21-runtime/gate/gate.mjs${where} --extension "${extensionPath}" --out "${runDir}"`);
  console.log('');

  const startedAll = Date.now();
  let index = 0;
  for (const testCase of selected) {
    index += 1;
    const label = `[${String(index).padStart(2, '0')}/${String(selected.length).padStart(2, '0')}] ${testCase.id}`;
    const missing = checkRequirements(testCase.requires || []).filter(check => !check.ok);
    if (missing.length > 0) {
      const reason = missing.map(check => check.detail).join('; ');
      const result = {
        id: testCase.id,
        status: 'blocked',
        reason,
        exitCode: null,
        timedOut: false,
        elapsedMs: 0,
        timeoutMs: Math.round(testCase.timeoutMs * opts.timeoutScale),
        stdoutLog: null,
        stderrLog: null,
        parentNetworkLog: null,
        parentNetworkRows: [],
        violations: [`blocked: ${reason}`],
        metrics: {},
        lastJsonKeys: [],
      };
      report.cases.push(result);
      console.log(`${label}  BLOCKED  ${reason}`);
      continue;
    }
    const timeoutMs = Math.max(1000, Math.round(testCase.timeoutMs * opts.timeoutScale));
    process.stdout.write(`${label}  RUN      timeout=${Math.round(timeoutMs / 1000)}s ... `);
    const localResult = await runOneCase({
      testCase,
      stageOffline: stage.stageOffline,
      parentBase,
      runDir,
      piPath: piPathForPreflight(),
      extensionPath,
      guardPath,
      timeoutMs,
    });
    const requestHint = summarizeMetrics(localResult.metrics);
    localResult.coverage = testCase.coverage;
    localResult.categories = testCase.categories;
    report.cases.push(localResult);
    const statusLabel = localResult.status.toUpperCase().padEnd(7);
    // Re-print status on the same line as RUN prefix (avoid interleaving).
    process.stdout.write(`\r${label}  ${statusLabel}  ${(localResult.elapsedMs / 1000).toFixed(1)}s${requestHint ? `  ${requestHint}` : ''}\n`);
    if (localResult.status !== 'pass') {
      console.log(`         logs: ${localResult.stdoutLog} | ${localResult.stderrLog}`);
      if (localResult.violations.length) console.log(`         reason: ${localResult.violations.slice(0, 4).join(' | ')}`);
    }
  }

  const failed = report.cases.filter(item => item.status !== 'pass');
  const userConfigAfter = userConfigSnapshot();
  const userConfigUnchanged = sameJson(userConfigBefore, userConfigAfter);
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedAll;
  report.isolation.userConfigAfter = userConfigAfter;
  report.isolation.userConfigUnchanged = userConfigUnchanged;
  report.coverage = allCategories
    .map(category => ({
      category,
      description: CATEGORY_DESCRIPTIONS[category],
      selectedCases: selected.filter(item => item.categories.includes(category)).map(item => item.id),
      passedCases: report.cases.filter(item => item.status === 'pass' && item.categories.includes(category)).map(item => item.id),
      notSelectedCases: CASES.filter(item => item.categories.includes(category) && !selected.some(chosen => chosen.id === item.id)).map(item => item.id),
    }))
    .filter(entry => entry.selectedCases.length > 0);
  report.passed = failed.length === 0 && userConfigUnchanged;
  if (!userConfigUnchanged) {
    report.isolationWarning = 'Real user ~/.pi/agent config snapshot changed during the run';
  }

  // Clean shadow stage on all-pass unless asked to keep; preserve on failure.
  const keepStage = opts.keepStage || !report.passed;
  if (!keepStage) {
    try { rmSync(stage.stageRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  report.stageKept = keepStage;
  // Parent-env temp roots are disposable and never evidence.
  try { rmSync(parentBase, { recursive: true, force: true }); } catch { /* best effort */ }

  const reportPath = path.join(runDir, 'report.json');
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('');
  console.log('=== Summary ===');
  for (const item of report.cases) {
    const hint = summarizeMetrics(item.metrics);
    console.log(`  ${item.status.toUpperCase().padEnd(7)} ${item.id.padEnd(28)} ${(item.elapsedMs / 1000).toFixed(1).padStart(6)}s${hint ? `  ${hint}` : ''}`);
    if (item.status !== 'pass') console.log(`          ${(item.violations || []).slice(0, 4).join(' | ')}`);
  }
  console.log(`  Total: ${report.cases.length} cases, ${report.cases.filter(c => c.status === 'pass').length} passed, ${failed.length} failed/blocked/timeout in ${(report.durationMs / 1000).toFixed(1)}s`);
  console.log(`  User config unchanged: ${userConfigUnchanged}`);
  console.log(`  Report: ${reportPath}`);
  console.log(`  Logs:   ${runDir}`);
  console.log(`  Stage:  ${keepStage ? `kept at ${stage.stageRoot}` : 'removed (all pass)'}`);
  console.log('');
  console.log('=== Coverage / gaps ===');
  for (const entry of report.coverage) {
    console.log(`  ${entry.category}: ${entry.passedCases.length}/${entry.selectedCases.length} passed` +
      (entry.notSelectedCases.length ? `; not selected: ${entry.notSelectedCases.length}` : ''));
  }
  console.log('  Known gaps:');
  GAPS.forEach((gap, i) => console.log(`    ${i + 1}. ${gap}`));
  if (stage.stageRoot && keepStage) {
    console.log(`\n  Failure/keep-stage evidence: ${stage.stageRoot}`);
  }
  process.exitCode = report.passed ? 0 : 1;
}

function piPathForPreflight() {
  return defaultPi;
}

function summarizeMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return '';
  const bits = [];
  if (metrics.requestCounts && typeof metrics.requestCounts === 'object') {
    const rc = metrics.requestCounts;
    bits.push(`requests(total=${rc.total ?? '?'},main=${rc.main ?? '?'},reader=${rc.reader ?? '?'},worker=${rc.worker ?? '?'},summary=${rc.summary ?? '?'})`);
  }
  for (const key of ['streams', 'children', 'dispatches', 'parentRequests', 'childRequests', 'requests', 'requestCount', 'loopbackRequests', 'loopbackConnections', 'localConnections', 'blockedOutboundAttempts', 'outboundAttempts', 'tokens', 'reportedParentTokens', 'realInference']) {
    if (metrics[key] !== undefined) bits.push(`${key}=${metrics[key]}`);
  }
  return bits.slice(0, 6).join(' ');
}

await main();
