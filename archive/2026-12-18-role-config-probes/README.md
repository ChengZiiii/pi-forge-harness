# refine-pi-forge-role-config-tui — 基线与探针（2026-12-18）

> 归档位置：`archive/2026-12-18-role-config-probes/`。
> 全部在隔离临时目录 + 本机已安装 Pi 1.10.0 / 离线 provider 上执行；未触碰正式 `~/.pi`，未产生模型请求或网络请求。
> 证据 JSON 在 `evidence/`，脚本可单独重跑（仓库根目录执行）。

## 运行清单

| 任务 | 脚本 | 证据 | 结果 |
|---|---|---|---|
| 0.1 基线/授权/映射 | `probe-0.1-baseline.mjs` | `evidence/probe-0.1-baseline.json` | 退出码 0 |
| 0.2 真实 Pi UI 原语 | `probe-0.2-ui-primitives.mjs` + `ui-probe-extension.mjs` | `evidence/probe-0.2-ui-primitives.json` | 退出码 0，provider=0，network=0 |
| 0.3 解析/加载基线 | `probe-0.3-parsing-baseline.mjs` | `evidence/probe-0.3-parsing-baseline.json` | 退出码 0 |
| 0.4 Windows 竞争边界 | `probe-0.4-windows-races.mjs` | `evidence/probe-0.4-windows-races.json` | 退出码 0，临时文件遗留 0 |
| 0.5 两个 P0 最小复现 | `probe-0.5-p0-repros.mjs` | `evidence/probe-0.5-p0-repros.json` | 退出码 0，基线全部失败、结构化路径全部通过 |

重跑命令（仓库根目录）：

```text
node archive/2026-12-18-role-config-probes/probe-0.1-baseline.mjs
node archive/2026-12-18-role-config-probes/probe-0.2-ui-primitives.mjs
node archive/2026-12-18-role-config-probes/probe-0.3-parsing-baseline.mjs
node archive/2026-12-18-role-config-probes/probe-0.4-windows-races.mjs
node archive/2026-12-18-role-config-probes/probe-0.5-p0-repros.mjs
```

## 0.1 基线与授权/映射

- 分支 `feat/unify-forge-workflow-execution`；HEAD `dc791dd7121fc040e4b2a6ef6a023e2f4325325c`；工作树 83 项预存变更（未 reset/覆盖）。
- 候选包 `pi-forge-harness@0.1.1`；本机只读核对官方安装 `%USERPROFILE%/.pi/agent/npm/node_modules/pi-forge-harness/package.json` 为 `0.1.1`；`pi.cmd --version` = `1.10.0`（退出码 0）。
- 授权依据：当前活动目标要求按约定完成两项 change（顺序：`add-subagent-bidirectional-messaging` → `refine-pi-forge-role-config-tui`）；本 change 仅批次 A+B，不含第三批统一配置中心；archive/publish/install/commit/push 需另行授权，本探针均未执行。
- P0/P1/P2 到任务/场景矩阵已写入证据 JSON `mapping`（P0-1 A1/A3→T02/T03；P0-2 A2/A3→T04/T05；P1-1..P1-9 及 P2 逐项映射）。

## 0.2 真实 Pi 1.10.0 `ctx.ui` 原语观测

真实宿主命令 `/ui-probe` 依次调用 `ctx.ui.select/input/editor/custom`，驱动按键与记录均来自实际 TUI 输出：

| 调用 | 实际返回值/行为 |
|---|---|
| `select` + Esc | `undefined` |
| `select` 下移选 beta + Enter | `"beta"` |
| `input` + Esc | `undefined` |
| `input("Probe input value", "prefill")` | 第二参数未作为预填显示/输入（`inputPlaceholderVisible=false`）；Ctrl+U 后键入并 Enter 返回 `"input-value"` |
| `editor` + Esc | `undefined` |
| `editor("Probe editor submit", "seed")` | 预填 `seed` 可见；Ctrl+U 后键入并 Enter 返回 `"editor-value"` |
| `custom` + `x` + Esc | 组件内收到 `x` 更新状态；Esc 关闭，返回 `"esc:esc"` |
| `custom` + `x` + 同块写入 `\r\r` | custom 处于挂载时收到 1 个 CR 帧，关闭解析 1 次，返回 `"enter-repeat:enter"`；无重复完成 |
| custom 关闭后焦点恢复 | 后续 `select` 正常接收下移并返回 `"restored"` |
| 资源 | providerCalls=0，networkAttempts=0 |

## 0.3 临时角色解析/运行时基线

- `bom-crlf`：`valid=true`、`bom=true`、`newline="\r\n"`、round-trip 原始字节一致；运行时 `enabled=true`、`tools=list(read)`。
- 缺省 `tools`：解析无错误、`declaredTools=default`、有效工具 `[read,bash,edit,write,grep]`。
- `tools: []`：解析无错误、`declaredTools=none`、`effectiveTools=[]`。
- 重复键：`valid=false`、诊断 `duplicate-key`、round-trip 原字节一致；运行时 `enabled=false`、`parseErrors` 有 `Duplicate frontmatter key`，带诊断不加载为合法角色。
- 未闭合 frontmatter：`valid=false`、诊断 `unclosed-frontmatter`；非映射：诊断 `non-mapping`；均保留原字节。
- `disabled`：`enabled=false`，解析/展示分离。
- 旧兼容/未知字段：`run_in_background`、`memory`、`extensions:false`、`skills:false`、`max_turns:0`、`prompt_mode:replace`、`old_unknown_field` 均保留；结构化更新 `description` 后 `unknownPreserved=true`、`bodyPreserved=true`。
- 正文含 `---` / `enabled: false` 文本：解析 `enabled=true`，正文原样保留；结构化更新启用状态后正文仍字节一致。
- 内置覆盖：项目 `general-purpose.md` 生效（`active=true`），内置 `general-purpose` 为 `shadowed=true` 并带来源诊断。

## 0.4 Windows 临时目录竞争与边界

已实测：

- 同名并发 `createRoleFile`：恰好 1 个写入成功、1 个 `exists`。
- 同基线并发 `updateRoleFile`：锁串行化后恰好 1 个成功、1 个 `version-conflict`。
- 外部修改/原子替换后更新或删除：拒绝并保留外部字节（`version-conflict`）；删除旧版本同样被阻断。
- 文件被另一进程以 `FileShare.None` 占用：`updateRoleFile` 失败，返回 `RoleStoreError`（`unsafe-path`，携带底层 `EBUSY` 读取错误）；锁释放后原文件完好，随后正常写入成功，无 `.tmp` 遗留。
- Junction（PowerShell 创建、`lstat.isSymbolicLink()=true`）：创建与更新均被以 `symlink` 拒绝，真实目录原文件不变。
- 大小写别名：`CaseRole` / `caserole` 生成相同 target key 与 realPath；别名重复创建被 `exists` 拒绝，别名更新同一物理文件成功，目录仅 1 个文件。
- 并发更新+删除：恰好 1 个成功，无损坏/临时遗留。
- 所有场景 `.tmp` 遗留总数：0。

明确边界（已写入证据 JSON `boundaries`）：

- 保证：进程内按规范化 path key 串行化；排他创建 `open('wx')`；更新前后版本/上下文/路径/重解析点复核 + 同目录唯一临时文件 rename + 写后回读；外部变化产生 `version-conflict`；失败清理 `.tmp`。
- 不保证：没有跨进程内核锁或内核 CAS 事务；最后一次版本复核到 rename/unlink 之间仍有极小 TOCTOU 窗口（跨进程依赖版本冲突检测+重试）；未单独强制目录元数据 fsync；不覆盖网络盘/云同步占位语义；Windows 符号链接创建受权限限制（用 junction 作为可用重解析点实测）；最后复核后到 open/rename 前被替换为 reparse point 的窗口无法由纯 Node API 完全消除。

## 0.5 两个 P0 最小失败复现（dc791dd 旧算法 vs 当前结构化路径）

证据 JSON 中每个场景记录原始文件 SHA-256 摘要与结果。旧算法按 `dc791dd:src/ui/agent-actions.ts` + `agent-file-helpers.ts` 复刻（project-first `findAgentFile`、`includes("\nenabled: false\n")`、`/^---\n/` 与 `/^(---\n)enabled: false\n/` 替换）。

| 场景 | 基线失败（已命中目标行为） | 当前结构化路径 |
|---|---|---|
| P0-1 双副本禁用（选 Global，项目 enabled true/全局 enabled false） | `findAgentFile` 选 Project，`write-disable` 把 Project 摘要 `224fe63360ef→15060d23cbbf`，Global 摘要 `92b3f7e2ac98` 不变 | 选 Global → `noop`（已禁用），Project/Global 摘要均不变 |
| P0-1 双副本启用（选 Global，项目 true/全局 false） | 仍写 Project，Global 仍 disabled；`failureObserved=true` | Global 摘要 `92b3f7e2ac98→224fe63360ef` 且 `enabled=true`，Project 不变 |
| P0-2 CRLF 禁用 | 正则不匹配 `---\r\n`，声称禁用但字节未变、仍 `enabled=true` | CRLF 保留，写入 `enabled=false`，body 保留 |
| P0-2 非首行 `enabled: false` 启用 | `^(---\n)enabled: false\n` 不匹配，声称启用但字节未变、仍 `enabled=false` | 写入后 `enabled=true`，body 保留 |
| P0-2 正文含 `enabled: false` 文本禁用 | 整份 `includes` 误判 `already-disabled-no-write`，文件仍 `enabled=true` | 写入后 `enabled=false`，正文原样保留 |

结论：两个 P0 的旧缺陷均已在临时目录真实复现并被当前结构化存储路径修复；失败复现证据与前后 SHA-256 已留档。
