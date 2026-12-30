> 第 5 轮更新（下列旧轮记录仅作历史，最新以各项末条为准），历轮证据相对目录：`archive/2026-12-29-unified/`。交接结果按场景记录，未通过的驱动仅作观测。

## 1. 统一操作位置

- [x] 1.1 在隔离 Pi 复现长 Plan、顶部预览及聊天 JSON，核查终端尺寸、按键和 RPC 实际能力。
  - 前轮证据 / 缺口：`p3-check.log:1–73`、`p3-main.log:1–172` 长审批、翻页与取消，`team3/status` 标准 RPC；旧版顶部预览和聊天 JSON 对照仍缺。
  - 第四轮：`plan4/r2plan.log` 长计划、`team4/pty-status` 尺寸对照；未补旧顶部预览与聊天 JSON。
  - 第五轮：`plan5/delay-r2plan.log:1–25,172` 长计划；旧顶部预览与聊天 JSON 对照仍缺。
  - 收尾逐项：`close-evidence/界面1/active-en old.log:238–250,605` 旧版长计划正文、JSON 与审批顶部，输入拼接不能算五命令导航；`r2plan-base.log:1–24` 旧长计划。
  - 第二次收尾：`close-evidence/界面1/active-en old.log:238–250,605` 原版历史记录，未重跑旧版，不将拼接输入当作五命令导航。
  - 第三次收尾：按累计证据：`close-evidence/界面1/active-en old.log:238–250,605` 原版长正文 JSON、顶部审批，旧长 Plan 见 r2plan-base.log:1–24；`界面3/{en,zh}.log:471–543,705–808` 终端尺寸及按键、`界面3/rpc.log:1–14` 标准 RPC。原版为历史复核，非本轮重跑，拼接输入不计导航。
  - 第四次逐项：`close-evidence/界面1/active-en old.log:238–250,605` 原版历史复核，非本轮重跑；拼接输入不计导航。
- [x] 1.2 五类工作流共用居中布局、固定标题和操作栏、正文滚动及双语键盘提示；覆盖缩放、长路径、首屏、空态、返回、焦点、迟到刷新和会话隔离。
  - 前轮证据 / 缺口：`team3/retry-*.log` 修正信任后双语 48/80/120×24 五类空态、方向键及 Esc 为 PTY 观察，非自动断言；活动态、运行中缩放、长路径、焦点、历史对象及迟到更新隔离未齐。
  - 第四轮：`team4/{zh,en}-{48,80,120}.log` 五类空态及方向键、Esc 画面；非活动态断言，缩放、长路径、焦点、跨会话迟到更新未齐。
  - 第五轮：`team5/pty-en-48.log:52–66,127–141` 空态与提示；无活动布局断言，长路径、缩放、焦点、迟到刷新及会话隔离待验。
  - 收尾逐项：`close-evidence/界面1/keys-{en,zh}.log:466–495` 窄屏焦点消失；修复后 `close1/fixed-{en,zh}.log:466–543` 80→48→120→80 选中项均可见，PTY；`close1/green.log:2–8` 定向 25 通过。五类活动态、长路径和旧预览仍待补。
  - 第二次收尾：`close-evidence/界面2/{en,zh}.log:471–808` close2 双语 PTY 缩放、末项及退出编辑器；`status.log:1–49` 组件切会话/迟到选择与 widget 清理，非真实宿主切会话；五类活动态和长路径待补。
  - 第三次收尾：`close-evidence/界面3/{en,zh}.log:471–543,705–908` 双语 Plan PTY 缩放焦点与退出，未单记子进程退出码；`status-final.log:17,30,49–50` 组件跨会话与迟到选择。真实打开面板切换、五类活动态与长路径仍缺，/new 断言不计。
  - 第四次逐项：`close-evidence/界面4/{en,zh}.log:471–1042` 双语 Plan PTY 缩放、末项、退出；`stale-active.log:1–7,101–107` 真 Pi RPC 活动 Plan 旧选择在切会话后无效；`layout4.log:1–8` 四类组件长路径，非真实活动宿主。Dynamic、全类真实活动与固定栏仍待补。
  - 最终轮：`final-evidence/界面 1.2/3.1-1/` 下 `layout.log:1–8`、`dynamic-layout.log:1–2` 双语五类组件覆盖长路径滚动、缩放、焦点、返回与迟到刷新；共用居中及标题/操作栏在正文切片外，见 `src/ui/workflow-panel.ts:3–35`、`src/ui/workflow-status.ts:393–415,608`。真实 Pi PTY `{en,zh}.log:471–910` Plan 详情、翻页、缩放、退出，标题与操作提示跨页保留（550/576、572/598）；`stale-active.log:101–107` RPC 切会话旧选择失效。非五类活动详情逐屏实机断言。

## 2. 计划和运行控制

- [x] 2.1 接入计划审批所有实际入口，验证三屏以上计划首屏批准、取消、全文核对、过期版本和不自动执行。
  - 前轮证据 / 缺口：`fix3/p3-command.log` 实际组合批准后决定被消费且执行授权绑定本会话；`p3-{check,stale,ttl}.log` 第三轮取消、版本和自然过期；最终候选需复测。
  - 第四轮：`plan4/{plan-check,r2plan,stale,p3-command}.log` 观察到 90 项滚动、取消、版本变化拒绝、单独批准不执行及联合授权；四项均关闭 Pi 超时 exit=1，末尾断言未齐，本轮未重测 TTL。
  - 第五轮：`plan5/{plan-check,r2plan,stale,p3-command}.log` 原驱动均退出超时；改在 /quit 前等待 1.5 秒，保留退出和网络断言（`plan5-r2plan.mjs:143–147`）。`plan5/delay-r2plan.log:1–25,172,197–199` 脚本模型首屏选择、90 项翻页、仅批不执行；`delay-stale.log:179–199` 改版拒批，`ttl.log:173–200` 实等 302003 ms 过期无决定，`delay-p3-command.log:172–395` 命令及组合入口取消、单批不启动、联合独立授权。复测退出 0，不推断原超时根因。
- [x] 2.2 提供独立进度编辑，验证勾选、取消勾选、保存重开、放弃、只读、冲突及失败，不代签验收或修改无关内容。
  - 前轮证据 / 缺口：`fix3/r2plan.log:273–281` 独占写锁占用时拒写，原件字节与执行授权不变；第三轮 `p3-check.log` 勾选、反勾、重开和放弃，`p3-main.log` 冲突、只读。最终候选与其他失败形式待验。
  - 第四轮：`plan4/{plan-check,r2plan}.log` 保存重开、反勾、放弃、冲突、写锁、只读及状态入口均在退出超时之前；需完整退出及最终原件核验。
  - 第五轮：`plan5/final8.log:1–125`、`plan5-final.mjs:135–157` 双勾保存重开、放弃、反勾再保存，全文精确比对仅任务 2 保持勾选及对应进度元数据；`plan5/delay-r2plan.log:248–542` 原件冲突、写锁、保存时撤权、只读均未覆盖，状态页可进入编辑。两驱动退出 0，网络为空；调试失败 final 至 final7 不计。
- [x] 2.3 完善 Crew 波次和 Swarm 任务依赖详情及明确操作入口；用真实回执、阻塞、暂停继续、停止、并发调整和跨会话对照后端。
  - 前轮证据 / 缺口：`fix3/{team,stop}-{crew,swarm}.log` 本轮真实 RPC 面板与取消通过；取消后 stopped=0、unknown、claims retained，不冒称 Worker 已终止；跨会话、历史对象与时间线待验。
  - 第四轮：`team4/status` 六项 RPC 退出 0，依赖、Wave 2、回执、暂停继续和调限；`team4/stop.mjs-swarm.log:120–128` 仍 stopped=0、保留 claims，未证 Worker 停止和跨会话。
  - 第五轮：`team5/status` 六项 RPC，`team5/controls.mjs-swarm.log:91–117` 暂停、恢复、来源切换；`team5/stop.mjs-swarm.log:120–128` 取消后仍保留占用，未证 Worker 停止。3→3 不证吞吐，跨会话待验。
  - 收尾逐项：`close-evidence/团队1/{complete-crew.2,complete-swarm.2,cancel-crew.3,cancel-swarm.3}.log` 真实 Pi RPC、回执、波次/依赖、暂停、调限、历史跨会话；停止未确认，claims 保留，不称已停。调限不证明吞吐。
  - 第二次收尾：`close-evidence/团队2/{complete-crew.local,complete-swarm.local,cancel-crew.local,cancel-swarm.local}.log` 旧候选真实回执、波次、暂停、调限与跨会话；停止未确认、保留 claims，不推断吞吐；新包须复验。
  - 第三次收尾：`close-evidence/团队3/live-{complete,cancel}-{crew,swarm}.log:117–125,206–214` 真实 Pi 暂停继续、阻塞、调限、回执及 A→B→A 只读；取消后停止未确认且保留 claims。首次 complete-swarm.log:113–131 在 Worker 提示前暂停、旧选择被拒；后续同步 HTTP 开始再暂停，未断言首次竞态为产品错误。
  - 第四次逐项：`close-evidence/团队4/*.{local.log}` 真实 Pi 四组回执、暂停与拒绝、调限、A→B→A；停止未确认保留 claims。产品摘要修复后候选需复验。
- [x] 2.4 统一 Goal 和 Dynamic 展示，保留轮次、预算、来源与启动决定；折叠工作流工具输出并可展开，核对错误和 Widget 共存。
  - 前轮证据 / 缺口：`team3/swarm-rpc.mjs-{crew,swarm}.log` 三个 Widget 更新清除；`team3/unit.log` 25 项组件测试。Goal/Dynamic 活动详情、启动决定、摘要展开与错误保留未齐。
  - 第四轮：`admit4/{owner-goal,roots}.log:3` 后端场景不代替活动面板、启动决定和错误展开验证。
  - 第五轮：`team5/unit.log:5–6` 25 项组件测试；`admit5/{owner-goal,roots}.log` 非活动面板决定与摘要展开、错误共存证据。
  - 收尾逐项：`close-evidence/展示1/probe.log:1–11` 组件预算和错误展开，`tui-preview.log:3–7` 真实 Pi 取消；`tui-{goal,switch}.log` 重启等待失败，恢复假设待核，非产品缺陷定论；真实错误展开按键与活动来源待验。
  - 第二次收尾：`close-evidence/展示2/active.log:7–11` Dynamic/Todo/Worker PTY，`component.log:1–14` 展开组件；goal 与 switch 驱动重开失败，身份未核实不能归因产品；真实错误展开按键待验。
  - 第三次收尾：`close-evidence/展示3/{goal-switch,preview}.log:6–9` 真实启动确认、取消与邻近 Widget；`component.log:1–15` 组件错误展开。`active.log:76–84` hole 等待 body/inspect 超时，夹具阶段不同，待修正驱动；真实 Ctrl+O 和活动详情来源未齐。
  - 审查补测：针对 hole 实际节点调整驱动 `close-evidence/review3/{hole,inspector-hole}.mjs`；`hole3.log:7–10` 真实 Pi 显示启动确认、body/next 待填详情键盘进出且 SQLite 不变、等待填充 Widget。前两次驱动选错节点而超时（`hole.log`、`hole2.log`）；真实错误 Ctrl+O 展开及来源字段仍待测。
  - 第四次逐项：`close-evidence/展示4/entry.final.log:6–13,27–36` 真实错误折叠和 Ctrl+O；`goal-switch.final.log:15–126` Goal 确认和 Widget，`hole.final.log:16–135` 待填详情；真实含下一步错误未测。定向探针发现长 JSON 错误裁剪会丢 nextStep、多行文本只取首行；`close4/red-summary2.log` 3 失败，源码修复后 `green-summary.log:5–6` 三文件 28 通过。须在新包真实 Pi 复验多行下一步和 Widget 共存。
  - 最终轮：`final-evidence/展示 2.4-1/entry.log:5–20,27–44` 真实 Pi 同次 draft.badProbe 错误折叠、Ctrl+O 展开原错，前后 Todo、Worker 邻栏在场；`goal-switch.log:33,99–126` Goal 及来源、`hole.log:32,105–134` Dynamic 等待与邻栏、`preview.log:26` 取消账本不变。轮次预算投影另见 `close-evidence/展示3/component.log:1–3`。候选 `summary-boundary.log:1–8` 长错误下一步与原文对照仅组件，真实错误本身不含下一步，未把不同会话合并为一次。

## 3. 交付验证

- [x] 3.1 更新操作说明；用隔离真实 Pi 检查中英文 80×24、48×24、宽屏、键盘控制及标准 RPC 和无 UI 降级，分别记录真实窗口、虚拟终端及未覆盖客户端。
  - 前轮证据 / 缺口：README 已更新；`team3/retry-status` 六组双语 PTY 空态，`team3/status` RPC；`desktop-result.txt:1` 独立原生窗口未关联，输入未发送，需可操作的已关联窗口。PTY 不作桌面证据，活动键盘及无 UI 降级未齐。
  - 第四轮：`team4/{status,pty-status}` 双语六组 PTY 空态与 RPC；`desktop-result.txt:1` 原生窗口未关联，未发输入。待活动键盘、原生及无 UI。
  - 第五轮：`team5/pty-status` 中英文 48/80/120 六次空态 PTY；`desktop-result.txt:1` 原生窗口未关联，待可控独立窗口、活动键盘与无 UI 降级；旧账本只读历史展示另待核对。
  - 收尾逐项：`close-evidence/界面1/{rpc,print-final}.log` 双语 RPC 与无 UI；`close1/fixed-{en,zh}.log` 新源码双语 PTY 缩放；`desktop-result.txt:1` 原生窗口未关联，PTY 不替代桌面；其他客户端未测。
  - 第二次收尾：`close-evidence/界面2/{rpc,print}.log` 双语 RPC 与 print，`{en,zh}.log` PTY 活动 Plan；Windows 桌面及其他客户端未覆盖，不以 PTY 冒充。
  - 第三次收尾：README.md:16 操作说明；`close-evidence/界面3/rpc.log:1–14` 标准 RPC、`print.log:1–5` 无 UI、`{en,zh}.log` 双语 PTY。原生 Windows 窗口 D6 见 desktop-result.txt:1，其他客户端未测。
  - 第四次逐项：`close-evidence/界面4/{rpc,print}.log` 双语 RPC 与无 UI，PTY 为 `{en,zh}.log`，驱动并行未单记退出码；桌面 D6 与其他客户端未覆盖。
  - 最终轮：README.md:16 操作说明；`final-evidence/界面 1.2/3.1-1/` 下 `exits:1–5` 五个驱动退出 0，`{en,zh}.log` 为 80/48/120×24 真实 Pi PTY 键盘、空态与活动 Plan，非 Pi 子进程退出码；`rpc.log:1–14` 标准 RPC 双语五类，`print.log:1–5` 无 UI 正常退出且未调 provider。D6：真实 Windows 窗口未测，`desktop-result.txt:1` 独立窗口未关联，物理输入被拒、action_sent=false；待允许输入的已关联独立终端按 `desktop-launch.txt` 指向最终包复跑双语三宽键盘矩阵。PTY 不替代桌面；其他客户端未覆盖。
- [x] 3.2 与权限并发变更共享最终类型检查、构建、全量测试、严格规范校验、打包和沙箱证据，记录修复复验结果。
  - 前轮证据 / 缺口：`fix3/{full-legacy-retest,tools-legacy,workflows-legacy,node-legacy}.log` 四套无重试分别 4000（跳过8）、21、55、151 通过；`full-legacy.log` 首次打包测试 5 秒超时，完整重跑通过。`fix3/spec-legacy.log` 严格校验 16 项；最终候选打包及真实沙箱仍待验。
  - 第四轮：交接：typecheck、build、npm test（4000 通过、8 跳过）、strict 16 项；`round4-pack/{dry,pack}.json` 1028 文件，SHA-1 `8ff2d75ad9865ccff562f714b960fc386c2da8ad`，`load-rpc.jsonl` Pi 1.10.0 六命令加载安装入口。Plan 退出、JSON 后台标记及完整沙箱仍待复验。
  - 第五轮：交接 typecheck/build、npm test 4000 通过 8 跳过、strict 16 项；`round5-pack/{dry,pack}.json`、`load-rpc.jsonl`：1028 文件、Pi 1.10.0 六命令，SHA-1 `8ff2d75ad9865ccff562f714b960fc386c2da8ad` 与第四轮相同。未替代最终四套无重试回归和完整沙箱。
  - 收尾逐项：`close1/build.log:3–4` 修复后构建，`close1/green.log:2–8` 定向 25 通过；旧 close1 包不含焦点修复，重新打包及全量无重试与沙箱专项待补。
  - 第二次收尾：权限并发空项目覆盖修复改变产品；旧 close2 包非最终候选，重新打包后复跑全量、安装与真实 Pi 专项。
  - 第三次收尾：`close3/check.log:1–8` 安装包及当前构建核对一致；仍待共享最终全量回归与未完成专项。
  - 最终检查：`close3/final-check/typecheck.log:2–3` 本轮 typecheck exit 0；`npm-test.log:196–197` npm test（默认重试）283 文件、4004 通过 8 跳过；`no-retry.log:194–195` 主套无重试同数；`tools.log:5–6` 21、`workflows.log:11–12` 55、`node.log:172–177` 151 项独立套件通过；`strict.log:20` 16 项通过。离线 dry-run 与 close3 包 SHA-1 35e27161e41e8cea9e062bb47e26eba04e6fdfa6 一致，安装清单 1028 文件与当前构建逐字节一致。未覆盖的真实桌面、符号链接、TUI 与无头专项见各任务；未完成专项不得视为通过。 本轮保留当前包、驱动、隔离数据及日志供复测；未发现可安全且不影响复测的自建临时项，未删除其他人员或既有目录。
  - 第四次逐项：错误摘要修复改变源码；旧 close4 候选不再一致，重新打包并跑全量、strict 与真实 Pi 专项。
  - 最终轮（工作流交接输出，非登记时重跑）：`npm run typecheck`、`npm run build`、`openspec validate --all --strict`（16/16）、`npm pack --dry-run` 均 exit 0。四套均 exit 0：`node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0` 283 文件 4007 通过、8 跳过；`node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0` 21 通过；`node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0` 55 通过；`node --test tests/*.test.mjs` 151 通过。
  - `final-check1/{pack,installed-compare,diff}.json`：0.11.0 SHA-1 `40a591009ed12c3a7b042a008a745ccce837a15a`，隔离安装 1028 文件一致，相对 close4 仅 `dist/ui/workflow-tool-summary.js` 内容变化。修复后定向 `close4/green-summary.log:5–6` 28 通过，候选摘要边界和真实展开见 TUI 2.4。`final-evidence/团队 2.3 和 Plan-1/complete-{crew,swarm}.local.log:4` 锁定 Pi/SDK 1.10.0 与候选入口，末尾各验两条回执；取消不推断 Worker 已停。`plan.log:23–198` 长计划审批。已清理本次打包自建的 final-check1/node_modules 与空 npmrc，保留包、安装清单和证据；其他专项数据未动。D6 分见权限 1.5 与 TUI 3.1。
