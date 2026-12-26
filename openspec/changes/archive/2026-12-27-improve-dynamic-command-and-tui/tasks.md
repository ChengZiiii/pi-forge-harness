## 1. 先探测主会话与客户端

- [x] 1.1 在隔离 Pi 用脚本模型对照普通对话、三类命令、工具结果与回合结束，记录成功、忙碌、无模型、失败、切换会话和后台接续的事件顺序与请求数，确认能关联本次显式提交，不借用下一条聊天。`archive/2026-12-26-workflow-entry/session-1-1-*-evidence.json` 与 `session-1-1-evidence.json`：首轮工具与两次普通对照共 4 请求，后两轮无命令身份；忙碌、无可用模型均异步报错且不投递，503 在 agent_end 后 settled，followUp 共用一次 settled。三类命令另见 `draft-95091b03-full.log`。
- [x] 1.2 核实 Pi 原生参数候选的触发、选择和取消；对照普通图文、命令文本路径、独立图片附件在处理器实际可见的内容，记录终端与 RPC 的差异，不调用视觉模型推断投递结果。`archive/2026-12-26-workflow-entry/editor-probe/`：Pi 1.10.0 原生编辑器三类候选，Enter/Tab 补入可编辑、Esc 保留；真实 RPC 普通输入收到 92 B PNG，命令只收到文字或路径，跳过 input。零模型请求，未操作系统剪贴板。

## 2. 三类命令和发起偏好

- [x] 2.1 共用无参、`new`、旧动作、结构化误输入和自然语言分流；表驱动覆盖三类全部旧动作、错误、空 `new`、同名英文首词与多行原文，旧错误不转发给模型。实测：`workflow-entry-syntax` 22/22；包括 preconfirm、revoke、check、update。旧命令和授权 Node 回归 36/36。
- [x] 2.2 注册原生参数补全，验证按类型筛选、选中仍可编辑、取消不提交、正文不被替换；对照无候选手敲、`/agent`、正文点名与文件补全。见 1.2、4.3、4.4；`native-compat-da023b7f.log`：中文 80×24，`/agent` 候选后取消、正文中间点名保留右文、`@` 与相对文件路径均可继续编辑，账本 0 派工、0 工作流；`native-compat-vitest.log` 91/91。
- [x] 2.3 接通两种写法的单次投递，核对实际类型、原文和调用次数；Crew、Swarm 沿用方案确认与任务图校验，Dynamic 沿用准备路径。验证取消、投递失败、禁用工具及指南不误派工或恢复能力。`draft-95091b03-full.log`：简写、new、补全和修改共 10 次用户提交、10 次工具回执；Crew/Swarm 各取消 1、确认 2 均无派工。无 Dynamic 指南仍可用已开放工具，不主动恢复；1.1 错误路径和 entry-turn 定向测试另证拒投后无资格残留。
- [x] 2.4 在 `/agents` 设置接入三个独立用户级偏好；验证无文件、缺键、显式默认、显式关闭、清除重载和跨项目时菜单与行为一致，读取不写盘、保存不改无关项。实测：设置相关 5 文件 144/144，用户级逐项保存，项目值不覆盖；每次读取仅显式 false 限制。
- [x] 2.5 在模型新建分支区分实际提交与普通对话，覆盖工具直达与搜索、模板来源、伪造前序、跨类型和迟到请求；验证不误拦已有方案、普通 Agent 并行与汇合、Plan、Goal、授权内答疑及修订接续。
  - `entry-guard-denials-evidence.json`：普通对话用模板引用准备提示改用 `/dynamic`，用合法程序和不存在的前序则返回 `revision owner: invalid value`，未回退为新建。实际账本无工作流、根或派工。
  - `ordinary-agent-parallel-evidence.json`：真实 Pi 1.10.0 RPC 三项全关，一条输入触发两次 Agent，两个不同 Worker 请求实际重叠，两次 `get_subagent_result` 分别取回 `RESULT_ALPHA` 与 `RESULT_BETA`，正式工作流工具 0 次。直达与搜索见 4.5；`workflow-entry-turn`、`workflow-entry-actions`、`dynamic-revision-entry`、`dynamic-goal`、`workflow-question-matrix`、`workflow-question-revoke` 共 46 项通过。Plan 原有套件见 4.2，答疑、修订与接续见 2.6、3.6。
- [x] 2.6 核对顶层身份用于展示、控制和偏好判断。用独立运行与含两种调度阶段的 Dynamic 并存验证调度、恢复、Worker 上下文与项目落盘；若现有路径已满足则保留并补回归证据，不复制调度器。`tests/offline/dynamic-entry-identity.mjs` 实跑见 `identity-9fd3ab43-identity.log`：切换三项偏好、重启原会话、答题后完成依赖调度与双波次；6 个独立子会话，含终检 7/7 验收。独立 Crew、Swarm 两份定义不变，另有 1 个 Dynamic 根、1 份 Dynamic 项目记录和 1 份报告。`dynamic-rpc --scenario=channels` 另验声明复用同一 Worker 三次。

## 3. 状态、预览与已有对象

- [x] 3.1 三类无参命令和 `/agents` 对应分类共用各自状态页；对照空状态与已有数据首屏、返回焦点和重开，确认没有新建行、写入聊天框或接管下一条消息，浏览无模型、派工、审批或项目写入。`tui-entry-zh-wide.json`、`draft-fafe7076-full.log` 对照首次空页与已有准备、运行首屏；状态与项目页只读测试及实际窗口见 3.6、4.3。
- [x] 3.2 接入按类型过滤、实时状态、等待原因、历史和详情，验证刷新不丢选择、未知总数不伪造百分比、退出停止刷新；运行管理检视器保持只读。`workflow-status` 9 项含类型、未知数量、过期操作、关闭及 widget 清理；`draft-31a66751-full.log` 运行、等待与取消逐屏变化见 4.4。英文 48×24 在 12 条真实准备记录中下移至 `long-list-12`，跨 1.2 秒刷新后 Enter 仍预览 `Long List Record 12`，未启动。检视器只读路径未改。
- [x] 3.3 关联 Dynamic 本次请求与真实准备结果，验证单份成功自动预览一次，多候选、模型只答文字、失败、其他菜单、迟到及重送不误弹，原会话有效候选可找回。`workflow-entry-turn` 24/24，含真实 Pi SDK 三轮对照；`draft-8407dad6-dynamic.log` 三种输入、暂缓重开、选择非最新版本修改共 4 次准备、8 次本机脚本请求，无派工。详情与启动另见 3.4、4.4。
- [x] 3.4 展示可滚动的 Dynamic 阶段、依赖、预算、范围、角色、检查和成果；验证并行汇合及未知分支，修改已有方案时核对目标版本、新旧差异、失效、保存模板、暂缓与重开，不移用旧决定。`draft-95091b03-full.log` 真实中文 80×24：并行后汇合、暂缓重开，选非最新方案修改并发 2→1；`workflow-preview` 8 项和 `workflow-entry-actions` 3 项补验 48 列滚动、过期回调、失败保留原版本及只保存已校验的原程序。
- [x] 3.5 复用来源批准、可读启动确认和运行控制；对照实际执行范围、取消、重复提交、权限收紧和两个同名运行，确认只操作所选对象，普通启动不附加 Goal，暂停不干预在途任务或监督。`draft-31a66751-full.log`：来源与启动各自决定，只有一个 Worker、无 Goal；暂停保留在途，恢复不重派，取消后连接断开，界面提示停止待核实。`workflow-status` 9 项含同名、换根后旧操作失效；`workflow-control-matrix`、`workflow-launch`、`workflow-source-approval` 覆盖权限和执行决定。
- [x] 3.6 接入项目定义、模板和报告浏览；验证查看不派生、显式复用与修改重绑、删除保护、跨会话最后记录、竞启防重、按文档接续、不接管旧运行及 Worker 越权拒绝。`identity-9fd3ab43-evidence.json`：5 组 Pi RPC 实测跨会话重绑、文档接续、修订及重启；116 项模块检查含竞启与 Worker 拒绝（不是两台 Pi 并发或伪造 Worker 的 RPC 实测）。发现原定义库缺删除操作，补 `/workflow delete <id> <revision>`，仅从定义库移除。`identity-fafe7076-delete.log`：取消、版本冲突、确认及跨会话重查，两份独立文件摘要及历史不变，零派工。真实 SQLite 补验并发占用、引用及权限收紧。
- [x] 3.7 标准 RPC 提供同源文本、选择和确认，核对无 `custom`、无参数候选也能查状态、手敲起草、重新查看与操作已有对象；无 UI 不启动或挂起。`rpc-entry-direct.json` 真实 Pi RPC 直达：三类各两种显式输入，通过标准选择查看 Dynamic 分页详情、从状态重开，Crew/Swarm 使用标准确认。`single-origin-gate.json` 36 次脚本请求，custom 与派工均 0。`workflow-status`、`workflow-entry-turn`、`workflow-project-delete` 另验无界面返回、无挂起、无操作。

## 4. 同一构建集中验证

- [x] 4.1 更新 README、命令帮助、界面待办和测试说明；核对三类简写、手敲 `new`、旧 `begin` 和 `prepare`、裸命令迁移、对话偏好与图片边界，示例均与实际入口一致。README 第 5–11 行、widgets、testing 与 entry-syntax/commands 对照通过；版本与 lock 根项同为 0.9.1。
- [x] 4.2 执行类型检查、相关测试、构建和 OpenSpec 严格校验，记录构建标识；以下独立场景共用构建并行验证，修复后只复验影响路径。`archive/2026-12-26-workflow-entry-round6/`：typecheck、build、strict 15/15；主套 3740 通过、8 跳过，打包在并行时曾超时，独立保留 5 秒限时 6/6。round5 工具 21、工作流 54、Node 138 通过。第六轮 dist 534 文件清单 SHA-256 `da023b7f20a2845058aa7019e829d67d618a908bfab3a97502c585908945168a`。相对 round5 只修正手动移除不能依赖模型是否可用 read；`identity-da023b7f-delete-no-tools.log` 真实 RPC 通过。
  - `archive/2026-12-26-workflow-entry-round7/`：预览布局修正后 typecheck、`workflow-preview` 16/16、build 通过。最终 `post-dist.manifest` 534 文件，清单 SHA-256 `88493976817748e932af59a855f71eedb50421a0d2c2a39463116addf501a19f`。与第六轮逐项比对仅 `dist/ui/workflow-preview.js` 变化；真实终端程序复验见 4.4、4.6。
- [x] 4.3 隔离真实 Pi TUI 中文 80×24 空会话逐一按键进入三类裸命令与对应分类，核对无创建行、示例不可选、退出后普通消息不被接管。再以实际终端窗口取证首屏、键盘和返回，与虚拟终端分列。
  - 虚拟终端：`tui-entry-zh-wide.json` 含六个入口逐屏、Todo 与 Worker 邻接组件，浏览零请求，关闭后普通文本原样 1 次。
  - Windows Terminal 1.25.3551.0 实际窗口 Forge091-O4JQhR，Pi 1.10.0：三条裸命令分别显示类型、暂无运行、示例和 Esc；按 Enter 页面保持，Esc 退回编辑器。`/agents` 工作流从 Plan 下移 1、3、4 行分别打开对应页，Esc 回分类，逐级退出。`/dynamic n` 出现 new，Tab 后可继续编辑，取消未提交。`web-and-terminal-requests.jsonl` 最后一条为唯一普通消息 `ordinary desktop after menu`。
- [x] 4.4 从无预置方案的真实 Pi 会话手敲两种写法及选择候选后提交，经脚本模型实际准备三类方案；核对请求、回执、账本、派工和已有数据首屏。Dynamic 走完预览、修改、暂缓重开、来源批准、启动和控制。`draft-31a66751-full.log`：真实 Pi 1.10.0 中文 80×24 虚拟终端，10 次输入 + 10 次工具回执；只有明确启动后派出 1 个 Worker。运行/等待从 1/0 → 暂停 0/1 → 恢复 1/1（capacity）→ 取消 0/1（停止待核实）；账本未伪造已停或释放声明。
  - 第七轮 `draft-full.log`：中文 80×24 完整重跑通过，10 次输入和 10 次回执、1 个 Worker，预览可见 `Esc 关闭`，来源和启动确认可见默认取消与 `Esc 取消`。
- [x] 4.5 在同构建真实 Pi 分别切换单类及全部仅命令，验证普通对话和两种显式写法、下一轮聊天、恢复默认、渐进披露两态及 Dynamic 内部两类阶段，核对无误建、误拦或意外执行。`single-origin-gate.json` 36 次脚本请求：逐一关闭、其他两类仍可起草、显式后的普通轮拒绝、删键当轮恢复。`rpc-entry-direct.json` 全关 15 请求，3 次拒绝、6 次显式成功；`rpc-entry.json` 另 5 请求，开启披露，在 `--no-extensions` 沙箱明确加载 Pi 的 `builtin:tool-search` 后先隐藏再发现，普通准备拒绝且账本不变，`/dynamic new` 成功并预览，零派工。内部两阶段见 2.6。
- [x] 4.6 并行核对 48×24 窄屏、英文、长列表、其他组件及真实 RPC；分别在隔离 Pi Web、FrostPi 检查状态、手敲、宿主支持的补全及普通图文不被劫持。分别记录客户端版本与实际证据，不以 RPC 代替 GUI。归置探针，未验证项按 D6 列缺项、原因和补跑方式。
  - 第七轮 `tui-entry-en-long-list.json`：48×24 第 12 项跨刷新进入对应预览，标题 `Dynamic prepared preview · not started`、`▶ View full details` 和 `Esc close` 均完整可见，Esc 逐级返回；只为建立会话来源输入 1 条普通消息，浏览不增加请求。`terminal-frames-091.txt` 从 80×24 虚拟终端日志摘录 12 屏，含来源及启动确认。标准 RPC 见 3.7；探针和中断的临时数据均归置在本轮证据目录。
  - `archive/2026-12-26-workflow-entry/tui-entry-{zh,en}-{wide,narrow}.json`：Pi 1.10.0 的 80×24、48×24 真实终端程序配合虚拟屏幕，中文和英文六入口及退出后单次普通输入；邻接组件见 4.3。
  - Pi Web 0.23.0 + Pi 1.10.0 浏览器：首次未启动会话输入 `/dynamic n` 未出现候选；`/dynamic` 的扩展面板显示 0/0/0、示例、按键；Esc 后再输入有 `new`，Tab 后继续输入 `editable`，该次核对 0 请求。另见 `web-and-terminal-requests.jsonl`：Dynamic、Crew 正文各一次，随后普通图文收到 1 张图。
  - FrostPi 0.18.1 + VS Code 1.151.1 隔离窗口：状态浏览后手敲，`frostpi-requests.jsonl` 仅 `[dynamic]` 起草文字一次、普通图文一次（1 张合成 PNG）。该版本标准 RPC 路径不提供 Pi Web 式参数候选，不依赖候选。两客户端均用本地固定应答，不据普通图文推断命令附件可见。
