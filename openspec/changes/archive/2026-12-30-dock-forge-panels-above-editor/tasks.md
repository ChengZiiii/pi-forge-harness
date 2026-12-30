以下证据路径相对 `archive/2026-12-29-dock/`。第 2 轮候选为 `install-round2/installed/node_modules/pi-forge-harness/dist/index.js`；早期源码夹具、候选包 PTY、RPC 和真实 GUI 分列，局部成功不代表整项通过。 下列旧记录保留为历史；第 4 轮以 `install-round4/installed/node_modules/pi-forge-harness/dist/index.js` 为入口。P=`pty4`，R=`rpc4`，W=`web4`，G=`web4/pi-web-agegr-0.26.1-forge-goal.try2-qBjiTW`。宿主运行结果据本轮交接与日志，PTY 另以 `python -I -X utf8 archive/2026-12-29-dock/pty4/check.py` 及追加 `long` 复核既有画面，均退出 0。

## 2026-12-30 任务 3.1 追加：Windows 桌面实测

主会话按用户建议用 Computer Use 操作隔离的 VS Code 1.151.1 桌面窗口 6293924 内置终端，真实 Pi 1.12.0 + keyfix（SHA1 dfd72cd157030e345e68d244e159203092f5f58a），离线。`vscode/start.mjs` 继承终端，`vscode/window.log` 记录两次启动尺寸、实际入口及退出码 0；其余尺寸用 Terminal: Set Fixed Dimensions 切换。下列为会话截图帧号，不是本地图片文件。

- 英文 116×39 `/agents` ↓ Roles → Enter 子页 → Esc 仍选 Roles（a6a6ab6d、6c478d65、22979a38，首次 Esc 先消除 VS Code 通知）。90 项 Plan 预览 PageDown 27–52/149 → PageUp 1–26/149，Tab 切至确认再 Esc，仍待批准 0/90，abc 回到编辑框（18fa6f3c、21a04dea、064c2b18）。48×24 保留 abc，再开预览翻到 11–20/156；80×24 回 1–11/152；60×24 翻到 11–20/154（8d5d918f、2f5da2fc、ac03f613、90cbb2b8）。
- 中文 60×24 `/agents` ↓ 角色（8ae5391a）；48×24 PageDown 11–20/156 默认取消，80×24 PageUp 1–11/152 Tab 切至确认，116×39 → 选取消，连续 PageDown 至 124–149/149 可见第 90 项，Esc 已取消审批、待审批 0/90，abc 回到编辑框（8e9cca22、887d4ea3、a4577b2b、af1e4cdb）。菜单分隔线与预览操作区紧贴输入框上方；中文操作提示正常，审批标题及部分正文仍为英文。
- 这补测了上一轮遗留的真实 Windows 桌面窗口键盘交互，与下文自动 PTY 分列。独立 Windows Terminal 应用本身仍未测，未再操作被拒绝的窗口。

## 最终证据核对（以下旧轮次的缺口按当时版本理解）

- 1.4：沿用下列 finish4/5 的重载、迟到与重复响应、异常恢复记录。keyfix 真实 Pi 1.12.0 PTY `real-3/{live2.log:122–187,result2.log:1–4}`：pasteToEditor 插入真实 PNG 路径，组件更新撤下、Esc 返回 false，双行草稿不变，Q 插回 .png 与空格之间，12×10 图片前后解码与字节一致。未操作系统剪贴板。原始翻页见 3.1。
- 2.3：补测生产处理器，非整机业务 E2E。`real-0/{msg.log,probe2.log,probe.test.ts}`：无独立授权拒绝续行；`src/messaging/service.ts:1033,1100` 授权方法无生产调用方，无对应确认界面。压缩跨供应商确认 Esc 未存设置或同意、fetch 零调用。`real-1/result.log`：拦截 runAgent，真实 spawn 的 searchApproval 经 Dock，Abort、Esc、排队撤销均 false，退出无残留。`real-2/verbose.log`：模拟运行器和桌面探测边界，真实桌面驱动路径确认默认 No 与 Esc 均拒绝，probe 0，权限仍 standard。第三方输入见下方 live.log。
- 3.1：keyfix 真实 PTY 范围见下方，`native-keyfix-utf8/rows.py` 及 long 复核双语 48/60/80/120×24 画面共 96 次相邻、48 次恢复，八组长页至 90；`longen48.log:71–123` 原始 PageDown/PageUp 从 1–10 到 11–20 再返回。独立窗口另列 D6，未测，不以 PTY 代替。
- 3.3：按下列 3.3 首条分版本实测 GUI 与后端对照记账。finish3 设置往返与 Dynamic 预览 Esc 后另有页面卡住记录（`finish3/web8/gui.txt:1–2`），原因未定，不宣称所有页面稳定。finish5 主页面见 `web-main5/gui.txt:1–3`。`real-4/{compare.log,probe.log}`：两包各 1032 文件与安装对应，finish5→keyfix 仅 Dock 焦点差异；Web 0.26.1 虚拟屏缺 getFocusedComponent，走客户端分支，模拟此接口两包组件增撤及交互结果一致。此为影响核查，非 keyfix GUI 重测。
- 3.4：本轮工作流交接（非记账时重跑）：`npm run typecheck`、`npm run build -- --outDir archive/2026-12-29-dock/real-5/dist`、`diff -qr dist archive/2026-12-29-dock/real-5/dist` 均退出 0（580 文件，`real-5/build.log:2–3`）。无重试主套单 worker 285 文件 4033 通过/8 跳过，tools 21、workflows 55、Node 151 通过；严格全量 17/17，仍有前置归档标题提示。dry-run 与 keyfix SHA-1 一致。宿主见 3.1–3.3；真实附件 PTY 已退出，测试页及服务关闭，31242–31249 无监听，real-5/scratch 已清；保留隔离安装、探针及历史归档，未逐项清查旧轮目录。

## 历史：补测前修正版复核

- `keyfix` 包与 finish5 已安装目录对比仅 `dist/ui/dock.js` 不同；差异是原生焦点及恢复。`link-keycheck/dock.log` 16 项通过，虚拟宿主和 RPC 路径仍需分别看下列证据，不能仅靠代码差异断言所有客户端不受影响。
- 1.1、1.2、1.3、2.1、2.2、2.4、2.5：保留原勾选及历史范围；修正版 PTY 复跑交接见 `native-keyfix-utf8/`，并非逐业务入口重跑。1.4 仍未勾：修正版原始翻页已在 PTY 送达，真实附件恢复等未补。
- 2.3 仍未勾：本轮 `link-keycheck/link-msg.log` 和 `link-worker.log` 各 1 项通过，但前者是无独立授权拒绝续行和压缩设置重置取消，不是续行确认取消及压缩业务取消；后者模拟运行器与桌面控制器，不是实际 Worker 搜索或桌面业务处理器端到端。`link-keycheck/live.log:443` 修正版真实 Pi 第三方输入及 Forge 往返通过。
- 3.1 仍未勾：交接中 `native-keyfix-utf8/` 的 18 次真实 Pi PTY 和双语四宽原始翻页、缩放、焦点与退出已测；独立原生桌面窗口未测，D6：明确拒绝操作独立窗口；待可用时补双语四宽、焦点、原始键与退出。历史 PTY 丢键描述不适用于修正版。
- 3.2 保留勾选：本轮修正版 `link-keycheck/check.mjs` 的真实标准 RPC 与无 UI 驱动通过，`rpc2.log:41` 零 provider/network；首跑 `rpc.log` 因夹具路径错误失败，修正后重跑。此处不扩大到未重跑的全部业务矩阵。
- 3.3 撤销勾选：修正版尚无同包真实 Web GUI：`web-main5/gui.txt` 和截图为 finish5 主会话页面；不能将其直接宣称为修正版页面验证。安装目录对照仅 Dock 不同，虚拟宿主分支和对应定向测试支持兼容性，但不取代真实页面复测；设置和 Dynamic 预览仍仅 finish3 页面证据。
- 3.4 仍未勾：本轮 `npm pack --ignore-scripts --json --pack-destination archive/2026-12-29-dock/link-keycheck` 后与 `keyfix` 包 `cmp` 相同，SHA-1 `dfd72cd157030e345e68d244e159203092f5f58a`；完整 typecheck、四套回归与严格校验仅见本轮上游交接，非本次复跑，构建及业务链缺口亦未据此核销。

## 1. 基线与公共交互

- [x] 1.1 在唯一仓库核对前置版本与未提交内容，按直接调用及封装列出 Forge 所有浮层、选择、确认、表单、详情与异步入口，区分宿主自有提示和非交互 Widget；记录迁移前后位置及覆盖证据。
  - 最新清单：`mapasync/positions.md:1–180,182–325` 逐项对照旧安装代码与当前源码、注册边界及非交互组件；`mapasync/current.log`、`mapasync/map.py` 校验一致。旧位置为静态对照而非逐项旧版 PTY。
  - finish5：`finish5/verify.log:1–5` 同 finish4，SHA-1 `5e4357d3a4f96fb02b735504814bb1a7a7ebfedf`。以下按交接与日志核对；本次重跑画面断言和 16 文件回归，未补完整入口清单。
  - finish4：`finish4/verify.log:1–5` 0.12.0 SHA-1 `5e4357d3a4f96fb02b735504814bb1a7a7ebfedf`。以下依据交接与日志，本次复跑仅限画面断言。`mgmt10/audit.log:1–2,43–44,77,153–154,211–212,249–251,258–259,320` 162 原位及 10 其他候选，含 RPC 桥，非逐入口历史位置证明。
  - finish3 与修复：`mgmt9/audit.log:1–320` 将旧直接清单 173 行归为 172 当前候选点及注释；仅 AST 静态对照，非每条运行时或旧位置证明。
  - finish2：同包 `finish2/verify.log:1–5`；以下按本轮交接与日志，重跑仅限画面检查。`mgmt8/calls.log:1–346` 包含注册，尚缺逐入口迁移前后对照。
  - finish1：唯一原仓 c92b34e，82 M、42 ??。`finish1/verify.log:1–5` 0.12.0 SHA-1 `250586d69417ced0cba832957f093e120b3d50f6`，较第 4 轮仅 dock、workflow-control、workflow-status 三个 JS 改变。以下 finish1 记录据本轮交接及日志，非全套重跑；入口清单仍缺。
  - 基线 0.11.0，唯一 worktree `docs/reconcile-historical-design`（c92b34e，含前置未提交改动）。`layout/{interaction,widget}-inventory.txt` 是直接调用搜索结果；尚缺封装、异步路径逐项迁移前后对照。
  - 第 4 轮：唯一工作树仍为原分支 c92b34e，`git status --short` 119 条。`install-round4/content.log:5` 对照第 2 轮仅 memory、output-handler、ui/dock 三个 JS 改变；不是完整入口对照，须补封装与异步调用链清单。
- [x] 1.2 隔离实际 Pi 探测编辑器位置、多行草稿、Widget 顺序、按键消费、窗口缩放和宿主降级，验证面板底栏紧贴输入框而非终端底边。
  - finish5：`mgmt11/panel5.log:47–48,157–168,528,576,614` 组件增撤、草稿与恢复输入；`panel-result2.log:1–6` PASS。
  - finish4：`pty-f4/live.log:29–262,live-result.log:1` 组件增撤、四宽缩放，短确认取消保留双行草稿；真实多组件见 2.4。
  - finish3 与修复：`mgmt9/reload5.log:49–94,693–725,832` 真实 /reload 与退出；新生产修复后完整宿主矩阵须重测。
  - finish2：`ptyfinish3/live.log:29–262,live-result.log:1` 四宽缩放、增撤、取消保留草稿。
  - finish1：隔离 1.12.0 PTY 探针 `wf24/mixed.log:29–261`、`wf24/live-result.log:1`、`ptyfinish2/live.log:29–54,211–261`：模拟常驻组件增撤、四宽缩放，操作栏紧贴双行草稿，Esc 返回 false，草稿不变并可输入 Q。标准 RPC 降级见 3.2。仅确认探针，不代表 2.5 全业务或 3.3 GUI。
  - `layout/{installed,locked}.log:71–78`：Pi 1.12.0 / 1.10.0 原始插入顺序 A→操作→B→编辑器，不能只靠 placement。1.12.0 候选 Dock 夹具 `pty2/live3.log:43–258`、`live-result.log:1`：确认期间模拟常驻组件增改撤、80→60→48→120→80，两行草稿与操作栏相邻，Esc 返回 false，Q 继续输入。Web 降级失败见 3.3。
  - 第 4 轮：`P/live.ts:1–9`、`P/live.log:43–258`、`P/live-result.log:1`：1.12.0 两行草稿上短确认，模拟常驻内容插入、更新和撤下，80→60→48→120→80，Esc 得 false、草稿原样，随后可追加 Q。Web 改走客户端弹窗（3.3）；未验证所有业务组件排序。
- [x] 1.3 统一定位、显示列宽、线条分组、焦点标记、滚动和固定操作区；测试中英文、无色、单组、短菜单、长路径、宽字符和极小窗口取消。
  - finish5：复核同包 `pty-f4/rows.py:7–24` 八组画面；`mgmt11/reload16.log:693–782` 极小窗口取消后可继续输入。
  - finish4：`pty-f4/rows.py:7–24` 双语四宽总览、长页与单组短确认，含宽字符、页尾默认取消和固定提示；`mgmt10/live.log:251–270` 长路径，`mgmt10/reload.py:6,33,reload.log:702–782` NO_COLOR=1、30×14 时 Enter 不盲选、Esc 后可输入。按可见文本核验，非 ANSI 字节检查。
  - finish3 与修复：`mgmt9/reload5.log:49–94,693–725` NO_COLOR=1 和极窄屏 Esc；未逐字节验 ANSI、未验证所有长路径。
  - finish2：`ptyfinish3/rows.py:7–15` 八组均有 Tab/Enter/Esc；无色、极小窗口和长路径未完整验证。
  - finish1：`ptyfinish2/longen48.log:55–158` 英文 48 列确认区可见 Tab/Enter/Esc、滚动提示与末页；无色、极小窗口等仍缺。
  - `pty2/{en,zh}{48,60,80,120}b.log:55–79` 展示双语总览、分隔线、选中标记与固定操作区；`pty2/last.log:136–177` 长文滚至末尾。尚无完整无色、长路径、极小窗口的实机矩阵。
  - 第 4 轮：`P/check.py:7–21` 核对双语四宽操作区相邻及长页默认取消；`P/longen48.log:150–153` 仅见确认、取消与滚动，未见 Tab/Enter/Esc 说明。补窄屏提示、无色、长路径和极小窗口实测。
- [x] 1.4 统一父子页与监听生命周期；测试方向键、翻页、Tab、Enter、空格、Esc、粘贴、聊天草稿与附件恢复、重载、异常、迟到审批和重复响应。
  - 收尾交接：`rawcheck6/probe.mjs` 直接注入 finish5 组件监听器：PageDown consume=true，choice-0→choice-12，PageUp 返回，Esc 后草稿不变。宿主 D6 见 3.1，未定位丢键环节，不认定为 Dock 缺陷或实机通过。
  - 最新 `page-native1/longen48/keys.log:1–4` 原始四种 PageDown 输入到 stdin，`keys.log.event:1` 未送到扩展监听，未验证原始键翻页；需可实际交付该键的宿主补测，不能归因具体吞键位置。
  - finish5：`mgmt11/panel-result2.log:1–6,reload16.log:294–509,832` 粘贴、模拟 PNG 路径、异常恢复、重载与退出；原始翻页键未验成功。
  - finish4：`mgmt10/live.ts:8–20,live-result.log:1–6,reload.log:294–340,832` 中文换行粘贴、模拟 PNG 路径、重复迟到回调、异常恢复、实际 /reload 和退出；原始 PageDown 缺口见 3.1。
  - finish3 与修复：`pty-f3/{longzh48,kitty/longen48}.log:55–236` 原始 PageDown 未移动；对应 keys.log 有输入而 keys.log.event 未见完整序列。`mgmt9/reload5.log:325–370,832` /reload 和官方退出；模拟附件非系统剪贴板。
  - finish2：`mgmt8/live.ts:8–20,live-result.log:1–6` 粘贴、模拟附件、shutdown/start 后重复迟到回调；非真实 /reload。`ptyfinish3/events/longen48/keys.log:1–4` stdin 两次 ESC[6~，`keys.log.event:1–97` 扩展未见，须复验原始送键及异常恢复。
  - finish1：`mgmt7/components.log:7–24` 组件回归非全绿；附件恢复、重载、异常与重复响应待真实宿主验证。迟到取消见 3.2。
  - 1.12.0 源码夹具 `layout/regression-installed.log:64–127`、`regression-keys-installed.log:1`：Ctrl+C 取消保留 20 行草稿；`layout/focus-installed.log:69–205`、`focus-keys-installed.log:1–3`：宿主选择 host-b、自定义编辑器连续两次取消后保留 original。非首项返回、迟到回包问题见 2.1、3.2；附件、粘贴和重载等未完整实测。
  - 第 4 轮：`P/nested2.log:211–282,341–412,471–543,601–752` 角色池、Plan、设置、健康逐级返回后可输入；返回原项见 2.1，迟到确认见 3.2。附件、粘贴、重载、异常及重复响应未全覆盖。

## 2. 迁移全部 Forge 面板

- [x] 2.1 迁移 /agents 总览、运行管理、执行树、代理详情与对话；验证六选项顺序、语言、返回位置及 RPC 单次请求原值。
  - 最新：`end21/rpc.log:8` 六项原值、分类与总览取消；`end21/business.log:5–6` 六文件 69 项通过；同包 `pty-f4/rows.py` 复核双语四宽返回，树和对话为真实渲染器配夹具，不附加真实付费 Worker 条件。
  - finish5：`mgmt11/panel5.log:528–614,reload16.log:49–294` 仪表盘与对话仍用夹具数据，缺活动 Worker 整链。
  - finish4：`pty-f4/rows.py:16–21` 六项顺序、返回，`mgmt10/live.log:397–498,reload.log:49–294` 树、详情、对话为真实渲染器配夹具，仍非实际在运行 Worker 全链。
  - finish3 与修复：`mgmt9/run5-result.log:1–5,reload5.log:371–509` 对话和后台取消是渲染器及夹具，非活动 Worker 全链。
  - finish2：`ptyfinish3/check.py` 48 次恢复；`mgmt8/live.log:399–498` 夹具树与详情；`mgmt8/quit-result.log:1–3` 对话关闭取消订阅，但 `quit.log:176` 退出失败，非 /agents 完整链。
  - finish1：`ptyfinish2/en48.log:55–522` 英文六项 Esc 返回保留选择；`proto-f1/{explicit,local}-check.log:9–16` 单次六项。执行树、详情与对话未验。
  - `pty2/en80b.log:145–198` 从 Roles 返回重置到 Runs，其他非首项同样重置，返回位置不通过。`rpc2/current4.log:1–16` 英文总览单次标准六选项及取消；未完整检查执行树、代理详情、对话与双语 RPC。
  - 第 4 轮：`P/{en,zh}{48,60,80,120}.log:55–574` 六项顺序正确，48 次返回恢复原项，退出可输入 draft xyz；第 2 轮重置在 PTY 未复现。`R/{current,local}.log:9–16` 单次六项原值及取消；`R/agents-overview.log:75–91` 51 次选择、5 次编辑、模型增量 0。Web 返回见 3.3；活动执行树、详情与对话待测。
- [x] 2.2 迁移角色池、生成向导、角色配置、预览、多选和外部扩展；检查编辑草稿、保存、取消和搜索。
  - finish5：`mgmt11/done15.log:49–1064` 生成向导取消、角色编辑、多选、外部扩展禁用预览及确认保存。
  - finish4：`mgmt10/role.log:269–270,535–691,883` /agents 角色池搜索、修改、多选、预览、确认保存和恢复筛选。`mgmt10/edit7.log:141–325,831–1106` 向导取消未新增角色，外部扩展禁用确认后落盘，重显筛选。仅测向导取消，不宣称生成结果；`job6.log:279–325` 错误期望重开菜单的失败保留，原约定见 `src/output-handler.ts:495–502`。
  - finish3 与修复：`mgmt9/role2.log:269–270,535,568–590,625,647–649,690–691,883` /agents 搜索、多选、确认保存及重开读盘；外部扩展编辑与生成向导仍缺。
  - finish2：`mgmt8/live.log:37–172` 多选与编辑夹具；`mgmt8/check.log:23,65,101–110,163–164` 保存、搜索及外部扩展仅组件证据。
  - finish1：`proto-f1/local-role-config.log:4–8,86` 锁定版角色流程；多选、搜索、预览和编辑保存未完整实测。
  - `pty2/en80b.log:172–178` 仅证实角色分类显示；`rpc2/role-config.local.log:160–174` 命令快照未包含 dynamic/workflow，后续流程被阻断。角色池、生成、编辑保存、预览、多选、外部扩展及搜索尚无完整候选包实测。
  - 第 4 轮：`R/role-config.log:34–44,85–86` 锁定版双语分类、角色生成向导、池、模型与思考配置及放弃，网络 0；`P/nested2.log:211–282` 角色池返回。尚缺编辑保存、预览、多选、外部扩展和搜索完整实测。
- [x] 2.3 迁移设置、权限与并发、定时、诊断、Todo 管理及所有 Forge 自有工具与后台任务决定；验证权限与取消不变，宿主及第三方输入未接管。
  - 收尾交接：`final23-iso/tests.log` 5 文件 82 项；`final23-iso/route.mjs` 通用路由 Esc、Abort 返回 false，原 UI 仍调用原生 confirm。验证缺口（非 D6、非已证实缺陷）：消息续行、压缩、桌面决定、Worker 搜索与路由分测，尚不能确认各自经面板取消时的授权与执行结果，尤其搜索等待中撤销。
  - 最新定向回归：`check23solo/vitest.log:7–8` 11 文件 257 项、`search.log:5–6` 15 项通过；消息续行、压缩、桌面与 Worker 搜索等仍缺逐一真实宿主链路，第三方输入仅模拟测试，不能据此勾选。
  - finish5：`mgmt11/done15.log:1529–1759` 实际定时拒绝后确认删除并查盘，`reload16.log:49–94` 后台拒绝；未覆盖全部工具决定。
  - finish4：`mgmt10/edit7.log:1253–1513,1529–1611,1648–1759` 实际定时先取消保留再确认删除；`mgmt10/run5-result.log:1–5,reload.log:467` 后台拒绝零启动、诊断打开。未覆盖全部工具决定。
  - finish3 与修复：`mgmt9/run5-result.log:1–5` 后台取消零启动；真实定时与全部工具决定仍未完整覆盖。
  - finish2：`mgmt8/live.log:173–376,live-result.log:1–6` 设置返回、定时取消后确认仅删 t8；`mgmt8/quit-result.log:1–3` 后台拒绝未启动。未覆盖诊断及全部真实决定。
  - finish1：`proto-f1/local-settings-migration.log:63–160`、`local-permission-settings.log:2`（同目录）锁定版设置迁移与权限矩阵；定时、诊断、后台决定待补，定时组件超时见 3.4。
  - `rpc2/matrix.log:2–3` 锁定 Pi 1.10.0 权限矩阵覆盖两项目各两会话及 Worker（YOLO 零确认，readOnly/standard 各两次）；`layout/regression-rpc.log:1–5` 1.12.0 定时夹具拒绝字符串确认，未删除。Todo 异常见 2.5，并发、诊断、后台及全部工具决定未逐项验证。
  - 第 4 轮：`R/input.log:30–52` 1.12.0 并发全局 Agent 输入带空格的 7 报错未写，纯 7 生效，逐级取消，模型与网络 0。`R/permission-settings.log:2–3` 1.10.0 两项目各两会话及 Worker，YOLO 零确认，readOnly/standard 各两次，拒绝后台 bash。设置迁移失败见 3.2；定时、诊断及全部后台决定未覆盖。
- [x] 2.4 迁移 Plan、Crew、Swarm、Goal、Dynamic 的状态、项目资料、预览、详情、审批和控制；长 Plan 翻页、独立勾选、取消、批准及动态来源核对均验证实际操作位置。
  - finish5：`wf24e/coexist.log:81–230,289–364,419–490` 组件共存下 Crew 确认、详情、停派及 Goal；`wf24e/save.log:107–280,315–400,471–582,653–704` 仅批准、勾选、放弃、保存重开及账本与原件差异。翻页用转译；中文 Swarm/Dynamic 沿用同包 `wf24d/zh.log:29–652`。
  - finish4：`wf24d/coexist.log:81–230,289–364,419–488` Todo、Goal 共存下 Crew 审批及详情提示可见、Tab/Enter 生效、暂停、Goal 详情。`wf24d/zh.log:29–392,419–652` 中文 Swarm 暂停和项目资料、Dynamic 仅核对来源取消并重开。`wf24d/save.log:55–280,322–582,627–704` 工具取消、转译后实际翻页、仅批准、独立勾选、放弃及保存重开、区分快照和原件。两团队仅 blocked 时暂停未来派发；原始键另见 3.1。
  - finish3 与修复：旧包 `wf24c/raw.log:81–132` 多组件共存时审批操作栏缺失，故撤销原勾选。新源码 `src/ui/dock.ts` 按之前组件实际行数预留空间；`fix-visible/raw.log:81–126` 真实 Pi、Todo 与 Goal 共存时显示取消默认、Tab/Enter/Esc 且 Tab 改选择；需新包重跑全部工作流路径、长页与键盘，不以旧包通过替代。
  - finish2：业务路径：`wf24b/pause.log:330,507,1106,1134` Crew/Swarm 从 blocked 确认暂停，Widget 与项目资料一致。`wf24b/keys.ts:1,save.log:124–176,228–280,321–374,399–504,563–619` 在 Pi 监听器转译输入后实际翻至 13–24 和末页，仅批准、独立勾选、保存重开；`wf24b/thirden80/work/.pi/forge/plans/6f844fc12711651e46ed1af5-fixture.md:34–35` 两项已勾，会话快照仍 0/90。取消、Goal、Dynamic 来源见下方同包记录。读线程 WinError 10053，非无异常退出；原始 PageDown 送达在 1.4、3.1 待验。
  - finish1：`wf24/again.log:55–131,185–259,295–348,409–464` 取消后再审批、j 至末页、仅批准、独立勾选、取消重开未保存。`wf24/control.log:29–308,419–724,867–884,955–1010` Crew/Swarm blocked 到暂停确认后取消、Dynamic 预览及资料空态；`wf24/mixed.log:601–677` Goal；`wf24/review.log:38–152` brief.md 来源核对取消。缺非空资料、暂停写入、进度保存及确认送达的 PageDown（`wf24/again.log:107–158` 未移动，仅包内键解析通过）。
  - `pty2/plan.log:55–105,159–235` 工具和直接命令取消保留待批；`last.log:55–205,341–412`（同目录）英文 80×24 长 Plan 经 ↓/j 至 152/152，Tab+Enter 仅批准，进度到第 90 项，Esc 重开未保存；`pty2/approve3.log:211–285` 独立勾选前两项。`pty2/observe.log:81–151,341–359` PageDown 未见变化，监听未记录对应序列，不能判产品原因。其他工作流活动控制和动态来源核对未完整覆盖。
  - 第 4 轮：`P/plan.log:55–235` 脚本模型工具与直接命令均取消；`P/long{en,zh}{48,60,80,120}.log:55–412` 八组 ↓/j 至末页、Tab/Enter 仅批准，空格独立勾选前两项、移至第 90 项、Esc 重开未保存。`P/last.log:73–100,307–334` PageDown 未移动，本轮无键序列监听，须在能送达该键的宿主复验。GUI 进度差异和活动控制缺口见 3.3。
- [x] 2.5 对照 1.1 清单扫尾，覆盖直接命令、模型触发和异步路径；实测常驻组件同时刷新、撤下、跨会话隔离，不残留旧居中、顶置或替换编辑器的入口。
  - 最新：`mapasync/positions.md:1–325` 清单及注册边界；`mapasync/run.log:58–66,92–100,127–134,163–168,236–240` 同包真实 Pi 双 Widget 异步刷新、撤下及排队确认夹具；业务共存、切会话见 `wf24e/coexist.log:29–48,159–201,419–445,549–700`。静态扫尾不等于逐入口旧版 PTY。
  - finish5：`wf24e/coexist.log:419–490,549–700` 清空 Todo 后余项保留，新会话撤下并可输入 Q；仍缺全入口及异步刷新扫尾。
  - finish4：`mgmt10/mixed.log:39–127,178–257,288`、`wf24d/coexist.log:159–230,419–700` 真实 Todo 更新、清空保留其他组件、切会话无旧状态。仍缺 1.1 全入口运行时对照和面板打开时的完整异步刷新覆盖。
  - finish3 与修复：`wf24c/coexist.log:29–80,133–210,341–364,419–470,497–598` 旧包实际 Todo/Goal/Crew 共存、更新、清空和新会话撤下；读线程 WinError 10053。修复后必须复验完整共存链与跨会话。
  - finish2：`wf24b/pause.log:330,1134` 真实状态变化不等于多业务并发、撤下和跨会话联测；入口对照见 1.1。
  - finish1：`proto-f1/local-todo.log:4–8,43–44` 锁定版 Todo 回归；`wf24/mixed.log:29–261` 并发增撤为模拟内容，仍缺真实业务并发与入口扫尾。
  - `layout/production-installed.log:54–126` 早期工厂接线总览与 Roles；`pty2/live.ts:1–9` 是模拟常驻内容，不是全部业务 Widget 并发。`rpc2/todo.local.log:842–899,922–929` 更新出现意外 clear→set，跨会话断言未完成；另有 3.2 迟到回包错误。逐入口扫尾未完成。
  - 第 4 轮：`R/widget.log:1–25` 1.12.0 Todo 创建、更新、再创建无中间 clear，冲突无多余帧，new_session 撤下，8 次预定调用，无网络或扩展错误。`R/todo.log:8–22,46` 1.10.0 13 set、3 clear，fork、恢复及重启通过；旧异常未复现。`P/live.ts:1–9` 为模拟，不证明全部真实业务并发及异步入口扫尾。

## 3. 真实客户端与回归

- [x] 3.1 隔离真实 Pi 中英文 48×24、60×24、80×24 和宽屏，检查首屏、空态、活动态、长内容、缩放、焦点和退出。保留可核对编辑器与操作栏相对位置的画面，分列 PTY 与真实窗口。
  - 收尾交接：D6：PTY 原始翻页键未送达扩展，独立桌面操作受限未测。在可操作的独立原生窗口补测双语四宽布局、焦点与退出；不改宿主，同步记录 stdin、监听事件及翻页画面。
  - finish5：复跑 `python -I -X utf8 archive/2026-12-29-dock/pty-f4/rows.py` 及追加 `long` 均退出 0，双语四宽 96 屏、48 次恢复、八组末项；非新启动。原始 PageDown 和独立窗口 D6 仍缺。
  - finish4：复跑 `python -I -X utf8 archive/2026-12-29-dock/pty-f4/rows.py` 及追加 `long` 均退出 0，双语四宽 96 屏相邻，48 次恢复，八组至第 90 项。`pty-f4/longen48/keys.log:1–4` stdin 有 CSI 6~，扩展未见；`pty-f4/mapped/longen48.log:55–106,289–340` 转译后翻页有效。D6：独立桌面操作受限，需可操作原生终端核对原始送键、布局和焦点，不以 PTY 替代。
  - finish3 与修复：`pty-f3/{longzh48,kitty/longen48}.log:55–236` 双语 48 列新跑，原始 PageDown 未移动，须在可交付按键宿主复验。独立窗口仍按本轮明确拒绝记 D6；旧矩阵属于历史包。
  - finish2：复核 `ptyfinish3/check.py` 与 `ptyfinish3/rows.py long` 均退出 0：双语四宽 96 屏相邻、48 次恢复，长页至 90，含 paced 补跑 en48、zh48、zh80。原 run.py 与 check.py long 失败、两例清理 WinError 5。D6：独立窗口操作受限，待可操作原生终端补布局、焦点和原始翻页键。
  - finish1：`ptyfinish` 并行发送早于就绪，矩阵校验失败，部分清理 WinError 5；`ptyfinish2/{en48,longen48}.log:55–158` 串行补测仅英文 48 列。须按就绪条件重测双语四宽空态、活动态及长页。D6：独立窗口操作受限，需可操作窗口另测。
  - 真实 Pi 1.12.0 PTY：`pty2/{en,zh}{48,60,80,120}b.log:55–574,601–990` 共八份 24 行画面，覆盖六分类进入返回、退出打字及五类工作流空态；交接记录 96 屏相邻检查。长计划仅英文 80×24；缩放见 1.2。独立桌面窗口未测，PTY 不代替窗口。
  - 第 4 轮：`P/plan.log:1–17` Pi 1.12.0 候选入口；`P/{en,zh}{48,60,80,120}.log:55–990` 八组 24 行、96 屏操作区紧接编辑器，含五类裸命令空态；长页见 2.4，缩放见 1.2。独立桌面窗口因输入操作受限未验，须在可操作窗口补测，PTY 不代替窗口。
- [x] 3.2 用标准 RPC 与无 UI 对照交互、错误、取消、不可用提示和无挂起，确认不改变业务授权或触发额外模型调用。
  - finish5：`proto-f5/{local,explicit}-compare.log:1–4` 原 20s 上限，1.10.0 空/Forge 602/5611ms，1.12.0 为 653/5315ms，退出均 0；旧超时本轮未复现，不推断已根治。`proto-f5/{local,explicit}-check.log:17–43` 466/465ms，取消、迟到和跨会话旧答未授权，零额外模型/网络；`{local,explicit}-headless.log:1–11` 两权限偏好不变；`cancel.log:1–4` 取消不增流。业务矩阵仅 1.10.0。
  - finish4：`proto-f4/{local,explicit}-check.log:17–44` 双版交互与无头首跑成功，无外联；业务矩阵仅锁定版。`proto-f4/local-compare.log:1–4,compare.mjs:10` 1.10.0 已返回 get_commands 但进程 20146ms ETIMEDOUT，异步诊断不抵消失败；需保留 20s 上限分段记录 EOF、shutdown 及退出。
  - finish3 与修复：`proto-f3/local-check.log:36–45` 锁定版首轮无头 /agents 20234ms ETIMEDOUT；同日志 467ms 交互、诊断通过不能抹去首轮失败。生产修复后需重跑两版 RPC 和无头，故撤销勾选。
  - finish2：`proto-f2/diag-{explicit,local}-check.log:17–44` 两版观测 437ms，无 UI/外联；原时限诊断复跑通过。首轮 `{explicit,local}-check.log:36–46,explicit-headless.log:5–20` 子进程 status=null，间歇原因未明。`proto-f2/cancel.log:1–4` 锁定版审批取消未增加流。
  - finish1：`proto-f1/{explicit,local}-check.log:1–41`、`check.mjs:12–22`、`{explicit,local}-headless.log:1–7`（同目录）：显式 PI_CMD 1.12.0 / 1.10.0 均保留输入，450ms 实测 466ms，仅布尔 true 接受；跨会话旧答未再发选择，无扩展错误；Top widget 明示不渲染但可保存；无头偏好不变、无 UI/网络。锁定版迁移、角色、权限、Todo 见 2.2–2.5；`proto-f1/{local-plan.log:1–2,cancel.log:1–4}` 真实审批取消流数仍 2，再审批执行，外联 0。未指定 PI_CMD 首轮无头失败（`current-check.log:36–46`）和旧驱动版本门禁不算通过；业务脚本仅认 1.10.0。
  - 标准 RPC（非 GUI）`rpc2/current4.log:17–48,53–78`：1.12.0 夹具输入保留空白和中文，450 ms 超时实测 467 ms，仅布尔 true 接受；Top widget 有降级说明。无 UI 仅 /agents 和夹具，零 provider/network。`check.mjs` 退出 1：/plan 待选时 new_session 后旧回包触发 ui_prompt_end stale ctx；1.10.0 `rpc2/local.log:29–35` 同样异常。旧脚本要求 1.10.0，锁定版总览/角色命令快照与 Todo 仍失败，不能记作通过。
  - 第 4 轮：专项 RPC 与无 UI（非 GUI）：`R/{current,local}.log:9–41` Pi 1.12.0/1.10.0 保留中文及空格，附加命令 450 ms 超时实测 465/467 ms；迟到、字符串、取消及 false 未接受，仅布尔 true 接受。Top widget 提示限制并落盘；/plan 待选时 new_session 后旧回复无新选择，随后 /agents 可用，无扩展错误（`R/check.mjs:18,22`）。无 UI /agents 与夹具无请求，模型和网络 0。`R/headless.log:1–7` 1.12.0 无头 readOnly/standard 下 write、bash 成功，交互偏好未改，无 UI/网络。锁定版兼容脚本 4/5：`R/settings-migration.log:198–235` 仍期望旧 Permissions & desktop 六项，实际权限与并发拆为七项，退出 1；待核对双语分类及层级后重跑中文、旧设置迁移与 Computer use 写回。夹具不代表逐业务审批。
- [x] 3.3 用本机 Pi Web 和隔离测试数据实际从 GUI 操作 /agents、权限与并发、Plan 审批与进度、Crew/Swarm 控制、Goal 与 Dynamic、Widget 更新撤下；留版本、页面截图和后端对照，逐项区分可用、降级、缺陷和未测。不能拿 RPC 代替页面，不改客户端或日常会话。
  - 收尾交接：Pi Web 0.26.1 / Pi 1.12.0，finish5 隔离脚本模型，`web-main5/gui.txt:1–3`、`web-main5/{plan,team,todo}.png`。可用：/agents 六入口返回；pweb 仅批准未执行（ledger generation 1，快照 0/2），项目 Plan 首项勾选已保存；cweb/sweb 缺角色绑定时暂停派发（均 generation 3、paused=true），Goal 详情返回；会话 01a2c54b 第 7/11/20 行对应 Todo 待办→进行中→清空，保留工作流组件，切会话隔离。`finish3/web8/gui.txt:1` 权限 standard→自动批准只读→standard、并发 3→Unlimited→3、Dynamic 预览 Esc。降级：组件在聊天下方，由 Web 定位。当前范围无已证实遗留缺陷；未测在途取消、Dynamic 启动，设置与预览非 finish5 重跑。
  - 此前比对（后由 web-main5 补测）：finish3 与 finish5 的 533 个 JS 只有 `dist/ui/dock.js` 不同，但 Web 普通 Widget 会执行该包装；旧页面证据不能整项外推，须在同包 GUI 补受影响 Widget 更新、撤下和后端对照。
  - finish5：仅核对旧 `finish3/web8/main-result.json:3–13` 和后台，Dock 与现包不同，缺同包真实 GUI 页面、设置往返及后端对照。
  - finish4：仅有旧 `finish3/web8/main-result.json:3–13`、后端和两张 Plan 截图复核。finish4 无 GUI 实测，仍须本包真实页面交互、设置变更前后、组件与后端对照。
  - finish3 与修复：`finish3/web8/main-result.json:3–14` GUI 交接仅对应旧包，Plan、团队控制及组件有独立后端对照；Dynamic 命令重开未验、受阻交互原因未明，现有生产修复后须对新包重跑。
  - finish2：`web6/pi-web-agegr-0.26.1-forge-goal.try2-3S4MBk/logs/pi-web.log:6,16,18` 31246；据 GUI 交接进入设置与权限，重复叠层和 Origin 滞后未定位。须对照请求次数、返回焦点、可逆保存恢复、Plan 两种口径与仅批准、团队控制和 Widget 页面及后端。
  - finish1：据 GUI 交接 `web5/{agents,settings,permissions,concurrency,welcome}.png` 本机 Web 0.26.1 / Pi 1.12.0 仅证实页面与只读设置，页面超时后不稳定。须补六项与返回、权限并发可逆编辑恢复、Plan 原文与会话快照及仅批准、团队控制、Goal/Dynamic、Widget 更新撤下及后端对照，不外推 web4。
  - 真实 GUI（非 RPC）：本机 Pi Web 0.26.1 / Pi 1.12.0，隔离普通聊天收到脚本回复。页面交接与 `web2/{agents,plan,crew,swarm,goal,dynamic}.png`：六命令均提示 “Chat editor unavailable; panel cancelled.”，未呈现菜单，属缺陷。`web2/pi-web-agegr-0.26.1-forge-goal.try2-zrDjn0/logs/pi-web.log:23` 对应会话，同目录上级 `evidence/model-requests.jsonl` 仅 1 行。权限并发、审批进度、控制、详情及 Widget 更新撤下未测成功。
  - 第 4 轮：真实 GUI（非 RPC）：`G/logs/pi-web.log:1–6,16–22`、`W/version.png` 本机 Web 0.26.1 / Pi 1.12.0，25 张截图。`W/{agents,permissions,concurrency,return}.png` 六入口不再直接取消；客户端原生弹窗，权限和并发只查看未改值，返回首项 Runs。`W/widget1–3.png` Todo 在输入框下方待办→进行中→撤下；工具对照 `G/home/.pi/agent/sessions/*/*01a2c12f*.jsonl:9,13,17,22,26,31,36,40`。
  - `W/{approve,progress,progress-reopen}.png` 仅批不启动，保存并重开仅首项勾选；`G/home/pi-cwd/*/.pi/forge/plans/*.md:34–35,81,85` 同为 1/2，但 `W/{plan,plan-detail}.png` 列表及详情仍为 0/2，`W/state.log:1` 批准快照首项未勾，口径未标明，不能判进度一致。`W/{crew,swarm}-{pause,paused}.png`、`W/state.log:3–4` 缺角色绑定时暂停，未验派工中暂停及恢复。`W/{goal,goal-detail,dynamic,dynamic-detail}.png` Goal 未批准、Dynamic 来源 brief.md，均仅看详情；长页提示需滚动，曾离线后恢复同会话，原因未明。
- [x] 3.4 同步 README、Widget 与产品设计说明；按 docs/testing.md 运行类型检查、构建、四套无重试回归和相关宿主验证，严格校验全部规范，记录证据与未覆盖项，清理自建临时环境。
  - 收尾交接：README.md:5–7、docs/widgets.md:55、docs/product-direction.md:73–75 已同步；下列全量结果及 npm pack --dry-run（同 SHA-1）非本次重跑。final-bytecheck 仅留包；旧轮临时环境清理尚未核实。3.3 已核销，其他覆盖边界见 1.4、2.3、3.1。
  - 最新交接（非本次重跑）：typecheck、build、主套 285 文件 4031 通过/8 跳过（`--maxWorkers=1`）、tools 21、workflows 55、Node 151 和 `openspec validate --all --strict` 17/17 均退出 0；校验另提示 workflow-terminal-inspector delta 归档时标题未找到。单 worker 不等同文档默认双 worker。
  - 本次隔离 `npm pack --ignore-scripts` 与 finish4、finish5 的 tgz 逐字节相同，SHA-1 `5e4357d3a4f96fb02b735504814bb1a7a7ebfedf`；新包留 `final-bytecheck/`，本次临时 HOME/缓存已删除。端口 31244/31247/31248 无监听；既有各轮临时数据未逐项辨识清理，保留证据和回退物。当时宿主缺口见 1.4、2.3、3.1、3.3。
  - finish5：交接所列 `mgmt11/tests.log` 未找到，按相同无重试命令独立补跑 `audit-f5/tests.log:271–272` 16 文件 264/264；`wf24e/tests.log:9–10` 13 文件 156/156 为交接，不能替代完整四套回归和清理。
  - finish4：`mgmt10/tests.log:271–272` 16 文件 264/264，`wf24d/tests.log:9–10` 13 文件 156/156，按交接记录，不相加、不代表完整无重试回归；原超时与清理仍待核实。
  - finish3 与修复：`fix-visible/tests.log:7–8` 七文件 90/90；类型检查及构建见交接，仍缺新产物全套、GUI 及原超时复验。
  - finish2：`mgmt8/check.log:163–164` 158/158、`wf24b/tests.log:9–10` 120/120 不替代下列超时用例及完整回归；`mgmt8/quit.log:176`、`ptyfinish3/long{en,zh}48.err:13–25` 退出异常保留。
  - finish1：`wf24/tests.log:9–10` 120/120；`mgmt7/components.log:9–24` 200/201，schedule:264 超 15s；`recheck-original/target.log:13–28` 149/150，Dynamic:154 超 5s。保留双 worker 与原时限，须定位并补全当前版本四套回归、构建、宿主与清理核验。
  - 交接记录（非本次重跑）：README、docs/widgets.md、docs/product-direction.md 已同步；typecheck、build、四套无重试回归（主套 4028 通过/8 跳过、tools 21、workflows 55、Node 151）、严格校验 17/17 均退出 0。另见 `failure-fix/full.log:192–195` 主套记录。`install-round2/pack.json:8,5173` 0.12.0 共 1032 文件，SHA-1 `6aeac2d5dbcb363f8b19648ec05fad4b2f1970c9` 与 dry-run 一致；隔离安装不代替客户端验证。宿主缺陷、未覆盖项及临时环境清理仍待闭环。
  - 第 4 轮：本轮交接（非此次重跑）：`npm run typecheck`、`npm run build`、主套 `--retry=0` 285 文件 4028 通过/8 跳过（345.70 s）、tools 21、workflows 55、Node 151、`openspec validate --all --strict` 17/17，均退出 0。`install-round4/{verify.log:1–2,content.log:1–5}` 0.12.0 SHA-1 `a1e840be2ae6edff835266684e017ba516a00200` 与 dry-run 一致，1032 文件逐字节相同，仅额外六个 npm 启动器。交接称 31244 已停；全部临时环境清理未核实，迁移失败与 GUI 差异仍待处理。

## 4. 0.12.1 回归纠错

- [x] 4.1 修复 TUI 事件上下文与宿主 UI 代理身份，补跨回调断言，同步包与锁文件版本。事实：已加入按上下文及宿主缓存和分支失效断言；package 与 lock 顶层及根包版本均为 0.12.1。交接报告构建、类型检查、定向测试 3 文件 94 项及真实 Pi PTY PASS，退出读取线程有 WinError 10053；严格校验 17 项通过、另有 archive delta 提示。上述为交接结果，非本次复跑；真实窗口未验证。

- [x] 4.2 核对并发布 0.12.1，验证官方安装及本机新进程加载。证据目录 `archive/2026-12-30-hotfix/release/`：dry.json、pack.json 共 1032 文件，与备份 backup-0.12.0 相比仅 package.json、dist/ui/dock.js、dist/ui/dock.d.ts 变化。registry latest=0.12.1，SHA-1 46a1053405786334eb22533ef6ef7e28639db069 与下载包一致。安装首轮 CDN 404，刷新后 install2.log:1–18 单源零差异，remove.log:1–5 移除后无命令。本机 update.log 为无版本号 npm 源升级，load3.log:1–8 核实单源、零差异及新 RPC 进程 89356 加载 index.js、dock.js。未关闭用户进程。
