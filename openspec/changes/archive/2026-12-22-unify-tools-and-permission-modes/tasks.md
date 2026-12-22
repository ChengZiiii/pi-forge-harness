## 1. 固定基线与审批来源

- [x] 1.1 核对 Git 在途改动、已安装 0.5.0、宿主公开工具定义与主子实际工具表，留存默认/显式/通配/none 对照。
  - tools/baseline.md、tools/{old,new}-3.json：分别加载实装 0.5.0 和候选 dist，主子工具表各测搜索开关 1/0。默认及通配增加 find/ls，回复端口不变；旧五项不补权，none 为空，显式禁用 find/ls 后仅 grep/read。
- [x] 1.2 隔离 HOME 复现项目内连续 grep、find、read、ls，含 Git 配置、有无外链两组；记录请求来源、确认次数、目标及实际读取次数，区分 Forge、Pi 和 Web 客户端，无法复现不臆断。
  - 隔离 Pi 1.10.0 RPC：archive/2026-12-21-permissions/baseline/RECORD.md（e8194db 为第一项候选，并非正式 0.5.0）。项目内七次操作零确认；外链 grep 一次，原生 read/ls 零次。Web 未验，见 4.2。
- [x] 1.3 清点所有 Forge 确认和父子转发入口，在本任务附可代批及不可代批清单、模式差异和依据；无非只读代批点则明确记录，不新增权限点。
  - `src/forge/tools/index.ts` 和 `agent-runner.ts → agent-manager.ts` 只把受管 grep/find 的外部目录、文件及精确 Git 配置/忽略文件读取交给 `permission-policy.ts`。standard 按次询问（同会话同主体的 Git 元数据肯定答复可复用），session 另复用同键搜索批准，readOnly 和 yolo 仅代批以上读操作；未发现可代批的非只读操作，两者覆盖相同。原生 read/ls 和客户端自有弹窗不接管。
  - `agent-manager.ts` 的桌面转发及 `forge/desktop/index.ts`、`forge/shell/background.ts` 当次执行、`forge/workflows/{commands,accept-review}.ts` 审批、`extension-main.ts` 恢复确认、`ui/{agent-wizards,schedule-menu}.ts` 覆盖与定时取消均独立；角色删除、冲突、设置及桌面开关仍须用户操作。`forge/scoped-files.ts` 的 confirm 是文件身份复核，不是 UI。未知动作不代批，不改写宿主 confirm。

## 2. 七项工具配置

- [x] 2.1 合并内置目录与默认、通配展开，测试七项无重复，未知扩展名和旧显式列表原样保留。
  - role-resolution.ts 唯一目录，agent-types 导出副本；原生 Node 20/20，Vitest 角色目录及禁止项通过。
- [x] 2.2 接通双语面板、预览、向导与保存；逐项选择后重开核实，覆盖取消、none、默认、通配及显式全选。
  - test/role-seven-roundtrip.test.ts：修正夹具自身断言和变量遮蔽后 10/10。进程内驱动配置器、预览和新建向导，经 RoleStore 写盘并重开，覆盖七项逐选、默认、none、通配、显式全选、取消及中英文；非 Windows Terminal。recheck/roundtrip-final.log：与 permission-settings 合跑 --retry=0，26/26 通过。
- [x] 2.3 核对真实 Worker 最终声明和执行；仅四项只读工具完成目录到文件内容的检索，精确 reader、禁止列表、严格范围、Plan 和搜索开关不得扩权。
  - main/scoped-rpc-check.out、dispatch-resolution-rpc-check.out、tools/new-3.json 同时验证严格范围、精确 reader、禁用优先和搜索开关；Plan 限制见 plan-policy 测试及 stage6-g03-zero-dist2.out。
  - main/browse3.json：双引擎真实派遣 ls → find → grep → read，全程仅四项声明；严格 reader 仅 read。首轮夹具漏配 ls，次轮 find 跟随外链被拒，修订为 follow:false，外链允许和拒绝继续独立验证。

## 3. 权限模式与重复确认

- [x] 3.1 增加全局设置和双语选择、影响说明、清除会话授权入口，验证即时切换、重启、非法值、项目覆盖、保存失败及未知字段保留。
  - test/permission-settings.test.ts 与 tests/offline/permission-settings-rpc.mjs：真实 Pi RPC 五轮启动，standard → session → readOnly → yolo → standard，清除会话授权不改文件，未知字段保留，模型请求与外联均为零。证据 main/settings1.out。
- [x] 3.2 主子接入同一策略，按清单逐项测四模式、无 UI、伪造输入及未知动作；原本不提示的项目内正常访问不增加询问。
  - archive/2026-12-21-permissions/main/{search-matrix,stage4-search}-{standard,session,readOnly,yolo}.json：Pi 1.10.0 双引擎共 20 格，前两模式两项不同请求各确认一次，后两模式零确认，外联零；test/permission-policy.test.ts 覆盖无 UI、非法动作及伪造模式。
- [x] 3.3 独立处理全局 Git 元数据，验证标准模式连续和并发搜索每个相同文件至多一次确认，提示精确路径，不放行同目录其他文件或新外部忽略源。
  - 同目录 repeat-probe.mjs、runs/repeat-{old,new}/summary.json：实装 0.5.0 与候选源码各 grep 两次再 find，确认从 4 次目录通配降至 2 次精确文件，两次 grep 各检查 5 文件，工具错误均为 0。test/permission-policy.test.ts 双引擎并发、拒绝及独立忽略源通过。
- [x] 3.4 实现会话授权复用与撤销，测跨项目、会话、角色、重试、路径别名、目标替换、模式切换、迟到批准及并发取消，拒绝目标正文零读取。
  - test/permission-policy.test.ts 14/14，含真实 junction 改向、文件替换、撤销、代次隔离、并发独立取消、超时迟到答复、模式切回；拒绝时正文读取为零。
- [x] 3.5 两种搜索引擎复验全局忽略、链接、慢盘和授权等待；30 秒总预算不延长，未完成结果有原因，不泄漏配置内容。
  - main/slow.json、slow-disconnect.json：35ms 延迟注入，双引擎外链允许读取 23 字节，拒绝及断线均 0 字节；全局忽略、预算耗尽与迟到回答见 permission-policy、search-bounded、extra-search2.log。
- [x] 3.6 全模式回归后台当次批准、工作流审批、角色删除和冲突处理、Computer Use 开关，模拟拒绝及重放均无未批准副作用。
  - main/guard-{standard,session,readOnly,yolo}/{guard2,workflow2}.log：每组 61 项 Vitest、27 项 Node；后台拒绝和重放、角色操作冲突、桌面转发及工作流确认均独立。

## 4. 实机与交付

- [x] 4.1 用真实 Windows Terminal 和隔离 Pi 验证七项勾选、保存、重启、派遣和权限模式切换，保留中英文截图及工具记录。（已按用户 2026-12-22 指示改用 VS Code 集成终端跑真实 Pi 1.10.0 TUI 完成：tools/perm 四 case 各通过，截图、角色文件、provider 审计与重启读回齐全；原 Windows Terminal 交互腿 D6 已关闭，记录见 `archive/2026-12-22-search/D6-windows-terminal-interactive.md`。）
  - 2026-12-22 用户明确批准“先开发，发布前补测”。仅受阻的 Windows Terminal 中英文实机验收后移至 0.6.0 正式发布前；保留 0.5.1 可安装可回退候选，不取消任何验收。新窗口 ForgeSevenEN638b（frame-92c17863）启动后仍拒绝输入，未通过。
  - 中文窗口 ForgeToolsZH 已确认前台，Computer Use 明确拒绝物理输入（independent_surface_requires_association，action_sent=false）。未改用其他自动化方式；恢复关联后需重跑中英文实机验收。
  - 英文隔离窗口 ForgePermissionsEN 启动成功，但 Computer Use 无法原子确认前台焦点，Return 未发送，终端验收仍未完成。
  - 2026-12-22 收尾：换模型后用官方 computer-use 0.6.6 重试（requestAccess 全 granted），逆向 node-repl-host 确认独立窗口物理输入的关联机制结构性限制（flyout 存活期 = 关联存活期，焦点却在 flyout），20+ 序列不可复现单键落地；按 D6 记账收腿，不绕过权限拒绝。
  - 2026-12-22 VS Code 集成终端实车收口（用户指示改用 VSCode 的 shell 测试）：`archive/2026-12-22-vscode-tui/runs/2026-12-22-acceptance/`，`tools-zh`/`tools-en` 各 42 项、`perm-zh`/`perm-en` 各 39 项全 PASS；候选 dist SHA256 `f6587e30…72254d` = 已安装 0.6.0 副本。七工具经真实 TUI 勾选保存、重启读回并真实 Agent 派遣，Worker 请求工具面恰为 `bash, edit, find, grep, ls, read, write` 且 `read` 返回 `SEVEN_PROOF_42`；权限模式中英文五连切换、未知字段保留、重启 yolo 读回且零模型请求/零外联。截图与工具记录见该目录各 case `screens/`、`role-saved-*.md`、`provider-audit*.jsonl`、`session-evidence.json`。
- [x] 4.2 用真实 RPC 客户端核对主子确认次数、拒绝和断线；对可访问的 Pi Web 另验实际弹窗归属，缺失按 D6 记录，不用脚本冒充 Web 体验。
  - 按引擎标签独立计数复跑 worker-disconnect/final-verified.out，主子各 1 次请求、各引擎 1 次确认；外部读取 0 字节，断线后 5469/5267 ms 正常退出。Web 仍按下述 D6 记录。
  - worker-disconnect/worker-disconnect-probe.mjs → run.out：Pi 1.10.0 实际 dist、标准模式、初次复核发现第二引擎请求数累计前一轮（主、子各显示 2），不能用作逐轮次数；Worker grep 等待首次确认时关闭 RPC 输入，不发批准，计数器对照读取 32 字节，外部正文 0 字节、0 次读取，未泄漏，进程正常退出。PATH 未找到 pi-web，未操作生产客户端。
  - 真实 RPC 授权断线见 main/slow-disconnect.json，主子四模式与重启见 main/settings1.out 及 stage4-search-*。D6：没有经确认的隔离 Pi Web 实例，未验证 Web 弹窗来源；需在加载同一候选的隔离 Web 会话中对照重复 grep/read/ls 和 RPC 请求。
- [x] 4.3 更新 README 与 0.5.1 说明，列出模式边界、默认扩展及回退；运行 typecheck、build、全量测试、相关离线链路和 openspec validate --all --strict，附首败和复跑证据。
  - eb76ed1：main/final-{type,build,strict}.log、full3.log，179 文件 2850 通过、6 跳过，严格规格 9/9。另跑独立 forge-tools 配置，旧替身缺会话身份而失败，补真实形状后 extra-search2.log 21/21。README 已说明本地里程碑及回退。
  - 恢复后 main/full2.log：179 文件，2850 通过、6 跳过。随后调整模式切换前文案和 RPC，定向 33 项通过；交付前需再跑全量。
- [x] 4.4 验证权限入口已接入第一项核心，禁用扩展 Worker 的读权限与主会话同规则但许可不串用；复核授权范围后本地提交本项，进入搜索。0.5.1 集成包由第三项验证，本项不单独发布、不等待用户确认。
  - 复核：src/forge/tools/index.ts:151 主会话与 src/agent-runner.ts:1115 Worker 共用 searchPermission，主体区分 main 与角色、运行时 ID 和尝试代次；src/extension-main.ts:1029 关闭清理。recheck/stage4-search-*.json（按 realEntry 核实 dist，非安装副本）四模式 × 双引擎，标准/会话各 2 次询问，两个自动模式 0 次，严格 reader 仅 read，四工具按 ls/find/grep/read 实际调用。recheck/vitest-permission-policy.out 14/14，含同目标不同主体与尝试隔离。5dc54c3 补齐选择前敏感文件提示，双语设置专项 16/16。recheck/*-after-en-compression.{out,exit}：typecheck、build、permission-settings-rpc 均 exit 0，Pi 1.10.0 重启四次切换加一次清除，零模型请求、零外联。
