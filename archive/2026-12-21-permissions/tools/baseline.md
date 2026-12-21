# 1.1 基线对照（2026-12-21，pi-forge-release @ feat/pi-forge-release-060，HEAD e8194db）

## Git 在途改动（git status --porcelain）
- M src/agent-manager.ts          — searchApproval 增加 purpose 透传 + searchPrompt（本项 3.x 前置）
- M src/agent-runner.ts           — Worker 搜索接入 searchPermission（会话授权/代次键）
- M src/extension-main.ts         — 会话关闭时 clearSessionGrants
- M src/forge/tools/index.ts      — 主入口 grep/find 注册改走 searchPermission
- M src/forge/tools/search-authorized.ts — Git 元数据按精确文件、独立用途授权
- ?? src/forge/permission-policy.ts — 新增：会话授权缓存/并发确认/模式判定
- ?? archive/2026-12-21-permissions/ — 本项证据目录
- 已知红点：permission-policy.ts 引用 `./permission-settings.js`（尚未创建，属 3.1 范围），
  `npm run typecheck` 当前因此 1 条 TS2307 报错；其余编译面干净。

## 已安装版本
- 本仓库 package.json version = 0.5.0（npm ls：pi-forge-harness@0.5.0，link 本地）。
- Pi SDK peer：@earendil-works/pi-coding-agent 1.10.0（node_modules 实装 1.10.0）。

## 宿主（Pi 1.10.0）公开工具定义（dist/core/tools/index.js）
- allToolNames = { read, bash, powershell, edit, write, grep, find, ls }
- createAllToolDefinitions/createAllTools 按 8 名注册；`find`/`ls` 为真实 Pi 内置工具
  （find: glob 文件名搜索、尊重 .gitignore；ls: 列目录）。design 提到的"优先用 Pi SDK
  公开定义核验七项"成立：七项（read/bash/edit/write/grep/find/ls）全部有宿主工厂。
- 宿主 DEFAULT_TOOL_NAMES（settings-manager.js）= ["read","bash","edit","write"]（宿主自身默认，不等于 Forge 目录）。
- 会话 tools allowlist：_refreshToolRegistry 先建内置注册表（按 allowlist 过滤），
  customTools 同名覆盖内置（Map.set 顺序）→ Forge 的 worker grep/find customTools 覆盖宿主同名内置。

## Forge 端工具目录现状（0.5.0 五项，缺 find/ls）
1. src/agent-types.ts:83 `BUILTIN_TOOL_NAMES = ["read","bash","edit","write","grep"]`
   - normalizeBuiltinToolNames：`*` → 展开 BUILTIN_TOOL_NAMES ∪ 显式非 `*` 项（去重保序）
   - getToolNamesForType：omit → 全量五项；getConfig：readOnlyRole(explore/plan/analysis) 过滤 READ_ONLY_TOOLS
   - getConfig 兜底（未知/禁用类型）：SAFE_FALLBACK = READ_ONLY_TOOLS = ["read","grep"]
2. src/role-targets.ts:77-83 `basicTools`：omit → 五项；`*` → 五项 ∪ 显式；denied 过滤 + sort
3. src/forge/role-resolution.ts:27 `BUILTIN_TOOL_NAMES`（镜像，零运行时依赖副本）= 五项
   - toolsExplicit：none/`*`/显式三分；READ_ONLY_TOOL_NAMES = ["read","grep","find","ls"]（已含 find/ls）
   - computeTools：omit → 全目录 ∪ host.extensionTools；extensions=false 剔除非内置；
     readOnly 地板过滤 READ_ONLY_TOOL_SET
4. src/forge/pool/validation.ts validateToolsValue：合法 = `*` ∪ BUILTIN_TOOL_NAMES ∪ extensionTools；
   未知名报 invalid（错误信息列出当前合法清单）
5. src/forge/pool/role-effective.ts evaluatePermissions：default → BUILTIN_TOOL_NAMES；
   `*` → BUILTIN ∪ 显式扩展工具；readOnlyPreset → READ_ONLY_TOOLS 过滤
6. src/ui/role-multiselect.ts toolsPickerRows/runToolsPicker：直接消费 BUILTIN_TOOL_NAMES（面板行）
7. src/ui/agent-blueprint.ts:227 knownTools = Set(BUILTIN_TOOL_NAMES)
8. src/custom-agents.ts parseCsvList(fm.tools, BUILTIN_TOOL_NAMES)：omit → 五项；unknown 仅 telemetry 不阻断
9. src/agent-manager.ts:481 rawTools = cfg.builtinToolNames ?? base…；1528/1737 生效集 = builtinToolNames − denied
10. src/forge/worker-extensions.ts:220 RESERVED_TOOL_NAMES 已含全部七项（find/ls 不冲突）

## 默认/显式/通配/none 对照（当前行为）
| 角色 | tools 声明 | 生效工具（0.5.0） |
| --- | --- | --- |
| general-purpose | omit | read,bash,edit,write,grep |
| Explore/Plan/Analysis | READ_ONLY_TOOLS=["read","grep"] + readOnlyPreset 地板 | read,grep |
| 自定义 omit | omit | 五项全量 |
| tools: '*' | 通配 | 五项 ∪ 显式非`*` 项（normalize）|
| tools: none | none | [] |
| tools: "read, grep" 等显式 | list | 原样（未知名 invalid，经 validation）|
| tools: reader（精确 reader 场景）| list=["read"] | 仅 read |

## 主会话与 Worker 实际工具表链路
- 主会话：registerForgeTools 注册 Forge grep/find customTools（覆盖宿主同名）；
  Forge 搜索开关 PI_FORGE_SEARCH_ENABLED=0 时回退宿主原生 grep/find。
- Worker：runAgent 以 getToolNamesForType → 内存/父级过滤/ctx 注入/scopedFiles 收窄 →
  permitted = toolNames − deniedTools；customTools = [scopedFileTools?, 子 grep/find（仅当
  permitted 含 grep/find 且 Forge 搜索开）, boundedBash（permitted 含 bash）, replyPort?, desktopTools]。
  isReadOnly 判定集合 = ["read","grep","find","ls"]（已含 find/ls）。
- reply 端口资格：isReadOnly ∨ toolsSpecified ∨ scopedFiles ∨ denied("*"|reply) 任一成立则不注入。

## 结论（供 2.1-2.3 执行）
- 单一目录改造点 = agent-types.BUILTIN_TOOL_NAMES（唯一权威），role-targets.basicTools、
  role-resolution.BUILTIN_TOOL_NAMES（镜像常量）同步为七项；role-multiselect/agent-blueprint/
  validation/role-effective 自动随目录展开。
- 未知扩展名（validation/role-effective）与旧显式列表路径不动，天然满足"原样保留"。
- READ_ONLY_TOOLS 保持 ["read","grep"]（只读预设地板语义不变；find/ls 属 READ_ONLY_TOOL_NAMES
  的搜索别名集，由 role-resolution readOnly 地板与 runner isReadOnly 集合覆盖）。
