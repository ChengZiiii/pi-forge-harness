# 基线记录 — 任务 1.2 真实 Pi RPC 隔离 HOME 连续 grep/find/read/ls

- 日期：2026-12-21
- 变更：`openspec/changes/unify-tools-and-permission-modes`
- 分支基线：`e8194db`（docs(runtime): record isolated delivery branch verification）
- 环境约束：隔离 HOME、离线、零真实模型流量、无外网、不触真实配置（红线 3/4 不适用：无安装动作）

## 1. 固定的独立基线副本

- `baseline/dist-e8194db/`：分支 `e8194db` 的 `dist/` 完整副本，390 个文件。
  - 与 `git diff HEAD -- dist` 对照为空（工作树 dist 与提交一致后复制）。
  - `index.js` sha256 = `f6587e3070d78da380b99d808dfb6cc02277c9c7e2feb3e1d846f3e9bb72254d`
  - `index.d.ts` sha256 = `1935723069e1c818cf10f6fad66c61eb151f083cb3ac3eb29d65e8b10131a3b7`
- 后续所有探针都以 `PI_FORGE_DIST` 方式显式加载该副本，不加载工作树 dist。

## 2. 驱动与复跑方式

- 驱动：`baseline/permission-probe.mjs`（本目录，可复跑）。
  - 隔离环境：HOME/USERPROFILE/APPDATA/LOCALAPPDATA/XDG_* 全部指向临时根；
    PI_CODING_AGENT_DIR、PI_FORGE_DATA_DIR 独立；network-guard 预加载拦截一切
    非环回 socket 并记录；仅允许 127.0.0.1 的脚本化 provider 端口。
  - 真实宿主：本机已安装 Pi 1.10.0（`%USERPROFILE%\.pi\agent\bin\pi.cmd`，
    managed install current-version=1.10.0），`--mode rpc --offline --approve
    --no-extensions --tools read,grep,find,ls --extension <基线dist>`。
  - 零模型流量：环回 OpenAI 兼容脚本 provider（offline-script/script），
    按 scenario 顺序下发 grep→find→read→ls 工具调用后停止；usage 全 0。
  - UI 策略：`autoDenyAll`（全部拒绝并记录）| `autoApproveExternal`（仅放行
    "Allow external search?" 的 confirm，其余拒绝）。
  - 复跑命令（每组一条）：
    ```
    node permission-probe.mjs --scenario internal --out runs/A-internal
    node permission-probe.mjs --scenario external-link --ui autoDenyAll --out runs/B1-external-deny
    node permission-probe.mjs --scenario external-link --ui autoApproveExternal --out runs/B2-external-approve
    node permission-probe.mjs --scenario git-excludes --out runs/C1-git-deny
    node permission-probe.mjs --scenario git-excludes --ui autoApproveExternal --out runs/C2-git-approve
    ```
  - 每轮落盘：`events.jsonl`（全部 RPC 事件带时间戳）、`summary.json`、
    `provider-requests.json`（工具声明 + 完整消息转录）、`stderr.txt`。

## 3. 审批来源区分（谁产生的提示）

实测确认的来源分类（1.10.0 宿主 + 基线 Forge 扩展）：

1. **Forge 扩展 confirm（唯一的确认弹窗来源）**：只在外部目标（工作区外）
   被搜索/读配置触碰时出现，走 `ctx.ui.confirm("Allow external search?",
   "Read external target: <资源>")`（src/forge/tools/index.ts:153 主会话；
   agent-manager.ts:1935 → agent-runner.ts:1115 Worker 转发同文案）。RPC 模式
   下以 `extension_ui_request {method:"confirm"}` 送达。
2. **Pi 宿主**：RPC 模式下对 read/grep/find/ls 的普通项目内访问不产生任何
   工具级审批事件（宿主 `--approve` 只影响项目本地文件信任；本探针
   settings.json `defaultProjectTrust: always` + `--approve`，无 trust 弹窗）。
3. **Web 客户端**：本腿不可达（无 Pi Web 实例），按 D6 记账——Web 端弹窗
   归属留待任务 4.2 用真实 RPC 客户端核对；本记录不声称关闭第三方弹窗。
4. **Forge notify（非确认）**：一条与权限无关的
   "Todo entry conflict: the Forge todo tool is missing after registration"
   ——由 `--tools read,grep,find,ls` 白名单排除 todo 工具所致，属探针环境的
   已知杂音，不属权限链路；真实面板带全工具时不出现。

## 4. 实测矩阵（每轮：确认次数 / 实际读数）

"实际读数"两层口径，均落在证据里：
- Forge 搜索内部读计数：`tool_execution_end` 结果 metadata 的
  `read/visited/scanned/external`（grep/find 为 Forge 接管工具时携带）。
- 模型视角读数：`provider-requests.json` 转录中每个文件内容实际到达模型的
  次数（重复调用会在后续请求里重复出现，与搜索内部计数分开看）。

### 组 A — 无外链（隔离 HOME，项目内连续工具）

脚本：grep(src) ×2 → find(src) → read(alpha.txt) ×2 → ls(src) ×2。策略 autoDenyAll。

| 项 | 实测 |
| --- | --- |
| Forge confirm（弹窗） | **0 次** |
| 其它 extension_ui_request | 1 条 notify（todo 冲突杂音，见上） |
| grep #1 / #2 | 成功，3 命中；metadata read=3 visited=3 scanned=3 external=0；两次独立执行均整树重扫（read=3, read=3） |
| find | 成功，2 文件；read=0（glob 不读内容） |
| read ×2 | 成功，两次均返回全文（模型视角 alpha.txt 内容到达 2 次） |
| ls ×2 | 成功，两次均列 3 项 |
| 网络日志 | 仅 allowed-loopback |

结论：项目内连续 grep/find/read/ls 在标准模式下 **零确认**—— proposal 所述
"原本不提示的项目内正常访问" 在基线即成立；重复 grep 每次都重读文件
（授权集合按次重建，但对外部目标才有授权记忆语义，见组 B/C）。

### 组 B — 有外链（工作区 junction → 工作区外目录）

脚本：grep(link-out) → read(link-out/secret.txt) → ls(link-out)。

**B1（全部拒绝）**：

| 项 | 实测 |
| --- | --- |
| Forge confirm | **1 次**："Allow external search? / Read external target: …/outside-target/*" |
| grep 结果 | isError=true："External search denied: …/outside-target/*"；metadata read=0 visited=0（**拒绝时目标正文零读取**） |
| read（直接路径穿越 junction） | 成功返回外部文件内容 —— **read 工具不询问**（基线行为：宿主 read 无外链审批；这是 0.5.1 要收敛的差异点，非本腿新增） |
| ls（同上） | 成功列出外部目录，同样零询问 |

**B2（放行外部 confirm）**：

| 项 | 实测 |
| --- | --- |
| Forge confirm | 1 次，同上资源串；approved |
| grep | 成功 1 命中；metadata read=1 scanned=1 external=1 |

结论：Forge 搜索的外部目标确认 **每次搜索调用一轮、按外部目录粒度**；
拒绝在读任何字节前生效。同会话 read/ls 直穿 junction 不经 Forge 确认
（基线差异，记账给 1.3/3.x 设计，不在本腿扩权或收权）。

### 组 C — Git 配置 + excludesFile（隔离 HOME，工作区是 .git 仓库）

环境：work/.git 标记 + work/.gitignore；HOME/.gitconfig 设
`core.excludesFile = ~/.config/git/ignore`；HOME/.config/git/ignore 内一条
全局忽略 `.perm-global-ignore/`；work 下有 ignored-dir/、*.ignored、
.perm-global-ignore/deep.txt（含 needle）。

**C1（全部拒绝）**：

| 项 | 实测 |
| --- | --- |
| Forge confirm | **1 次**："Read external target: …/home/*"（HOME 侧 .gitconfig 的目录粒度授权） |
| grep | isError=true，read=0 visited=0（**拒绝后零读取**，全局忽略源未读、规则未生效） |
| find | 成功（glob 不走忽略源授权），visited=12 read=0 |

**C2（放行外部 confirm）**：

| 项 | 实测 |
| --- | --- |
| Forge confirm | **2 次**：`…/home/*` 与 `…/home/.config/git/*`（config 读取与 excludesFile 读取各一个外部目录） |
| grep | 成功 4 命中（keep.txt、src/alpha、src/beta、src/note.md）；**ignored-dir 与 *.ignored 未命中 = .gitignore 生效；.perm-global-ignore/deep.txt 未命中 = HOME excludesFile 全局忽略生效**；metadata read=5 visited=10 external=2（5 次 read = 4 个命中文件 + keep 等，含被忽略前拦截的部分，细目在 events.jsonl） |
| find | 仍列全部 12 项（glob 语义不做忽略源授权） |

结论：全局 Git 忽略元数据的读取也走 Forge `external_directory` 授权
（HOME 在工作区外时），每个外部源目录一次确认；拒绝则整个全局忽略链路
不生效且零字节读取。连续 grep 的相同外部目录在同一次搜索内复用已授权集合
（`checked` Set）；跨搜索调用是否复用属 3.3/3.4 的会话授权范围，本腿记录
基线为"每次搜索调用各自询问一次"。

## 5. 汇总（确认次数对照表）

| 轮 | 场景 | Forge confirm | 目标 | 实际读取 |
| --- | --- | --- | --- | --- |
| A | 项目内连续工具 | 0 | — | grep 3+3, find 0, read 2×全文, ls 2×列表 |
| B1 | 外链·拒绝 | 1 | outside-target/* | 拒绝后 0 |
| B2 | 外链·放行 | 1 | outside-target/* | 1 |
| C1 | Git 配置·拒绝 | 1 | home/* | 拒绝后 0 |
| C2 | Git 配置·放行 | 2 | home/* + home/.config/git/* | read=5, external=2 |

## 6. D6 记账（沙盒到不了的腿）

- **Pi Web 客户端弹窗归属**：本环境无 Pi Web 实例，无法实测 Web 端确认
  来源与样式。补跑方式：任务 4.2 用真实 RPC 客户端 + 可访问的 Pi Web 复验；
  本记录不冒充 Web 体验。
- **TUI 实机弹窗观感**：RPC 事件流只证明弹窗请求由扩展发出；TUI 渲染层
  归属任务 4.1 实机截图验证。

## 7. 证据文件

- `runs/A-internal|B1-external-deny|B2-external-approve|C1-git-deny|C2-git-approve/`
  各含 `events.jsonl` / `summary.json` / `provider-requests.json` / `stderr.txt`
- `runs/*.stdout.json`：每轮驱动 stdout 汇总（counts + toolCalls + ui）
- 驱动本体：`permission-probe.mjs`（本目录）
