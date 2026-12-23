## 1. 开工前置与真实可行性闸门（D1，未通过不得改产品源码）

- [x] 1.1 用户明确批准后核对 `rename-settings-localize-ui-host-models` 的双语、角色及模型解析依赖与 Pi 两包 1.10.0，记录版本、当前工作树边界及入口；依赖缺失或漂移先停止协调，不将未归档视为已验收。
  2026-12-20：前项按用户指令归档，pi-execution/rpc-widgets 合并后全仓严格校验 6/6；开工前 git status --short 132 行，保留既有改动。Pi CLI、pi-tui 和 pi-coding-agent 均 1.10.0，Node v24.14.0；已核对 src/i18n.ts:getLanguage、role-targets.ts:buildRoleTargetSnapshot 和 invocation-config.ts:resolveEffectiveModelSelection。
- [x] 1.2 在本闭环独立目录准备真实 Pi TUI、临时最小扩展、隔离的 HOME/agent/会话/项目/Forge 数据和离线记录 provider；记录无增强的首位菜单、`/agent`、文件补全、普通提交与历史基准，核实不接触用户配置、凭据和真实模型。
  实测：`../archive/2026-12-20-contextual-slash/probe/base.json`，Pi 1.10.0 真实 120×40 TUI，首位原生命令、`/agent` 的 Explore、`@needle` 文件补全、普通提交与历史恢复均验证；1 次本地脚本请求，工具调用、派发、外联均为 0。
- [x] 1.3 从终端逐键输入 `/`、`你让/`、`please /`、前导空白加 `/`、续行首 `/`、中间 `/Ex`；保存实际屏幕、光标及按键轨迹，证实正文无需额外按键、没有命令和双菜单，单项不自动接受，首位仍保留原有项。
  实测：`probe/direct.json` 及屏幕轨迹覆盖六种位置、中文句中选择和原生首位项；交互选择阶段无模型请求。
- [x] 1.4 探测确认键、Tab、Alt+Enter、取消、一次撤销、继续编辑和多个引用；对照原生项，证明引用接受不触发提交、推理或派发，左右文字及撤销位置准确。核实改键、用户快捷键与提供器重建不会误提交。
  实测：`probe/direct.json` 与 `probe/remap.json`，中文中插光标 5→10→撤销回 5；首位 Enter/Tab、防误发送、provider 重建、Ctrl+Y 确认及改键/用户快捷键无意外请求；Windows 默认 Alt+Enter 不触发提交，显式改键后也已验证。

**退役记录（2026-12-20，失败，不计为完成任务）**

- 旧 1.5：`probe/direct.json` 有正向及同文负例，但后缀被前置 input 看见（`enhanced.json`），直接展开改变时序，ALS 丢上下文（`cold.json`），全局 async_hooks 遇慢扩展超时错发（`slow.json`），重启历史重发正文（`rawrestart.json`），按结构剥离误删用户同形原文（`literal.json`）。零外联、零工具、零派发，未通过。
- 旧 1.6：可靠提交和重启历史未过，按旧 D1 暂停产品改动。随绑定方案退役，不再要求重跑旧链；新闸门为 1.7–1.9。
- 既有线索：`../archive/2026-12-20-contextual-slash/plain-mention/evidence.json` 的内置、全局菜单与手输脚本命中 4 次；同目录 `scope-evidence.json` 的可信项目、热加全局、重载后项目命中 3 次，但主请求的工具和参数说明缺少这些角色。不是目录修复、模型自主选择或成品通过的证据。

- [x] 1.7 修订获批后，用隔离临时扩展、真实 TUI 和本地 provider 补测混合点名的菜单、手输、粘贴、历史及重启重发；比对单条原文、原生历史、无附文和零自动派工。验证能区分模型可见与仅手动技能，后者不新增点名或披露，原生首位 `/skill:` 可用。
  实测：`../archive/2026-12-20-contextual-slash/plain-gate/evidence.json` passed=true；Pi 1.10.0 隔离 TUI 菜单、逐键、粘贴、历史及重启五路均得同一原句，无附文或派工；可见 lint 可点名，仅手动 vault 不进入目录、猜名不披露，原生首位 `/skill:vault` 正常展开；7 个本地请求、0 工具/子请求、0 外联。
- [x] 1.8 按修订 D5 用临时扩展探测已注册 `Agent`：捕获可信项目首次、全局角色热增删、工具返回、重载和撤信请求。核对两处说明、消息、参数、注册和激活顺序、执行及脚本命中；逐请求比对工具集合及无关工具相对顺序，记录 Pi 自动移尾，不重新启用禁用工具、不改报文；区分共享实测与非公开保证，补验共享检测失败路径。
  以下两段为原判据下的失败记录，保留作对照；重注册方案仍不合格。
  2026-12-20 未通过：`../archive/2026-12-20-contextual-slash/catalog-gate/` 实测同扩展重注册可更新两处说明，但 Pi 将更新后的 Agent 在实际请求工具列表移至末尾；`--tools read,bash,Agent` 场景其他扩展禁用 bash 后重注册将其重新激活（`allowed.json`）。`catalog-mutate/final-*.json` 对照：仅修改原对象参数不会更新顶层说明；公开 prepareLoadout 配合共享参数可更新两处且不激活被禁用工具，但参数共享并非公开保证，且 Pi transcript 对变更工具先删再加，实际请求顺序仍由索引42变46。所有测试仅本地回环。
  复核 2026-12-20：`catalog-mutate/final-loadout-{normal,allowed}.json` 实测两处声明同步、可信首轮、增删、子工具返回后、重载及撤信；注册工具与 `getActiveTools()` 顺序、参数形状和执行不变，`--tools` 下他插件禁用 bash 不被打开、禁用 Agent 不出现在请求。但 Pi 的 transcript 在声明变化时以移除再添加序列化，HTTP 数组 Agent 从42移至46；参数对象共享亦非公开保证。按原验收记录仍未通过，不得以重新解释顺序放行。
  2026-12-20 修订 D5 后前置通过（仅临时扩展）：`../archive/2026-12-20-contextual-slash/catalog-d5/final-loadout-*.json`。真实 Pi TUI + 回环 HTTP，normal、allowed 各 9 主 + 2 子。可信首轮可见项目；两个子请求期间增、删全局角色，工具返回的下一请求两处同步，随后再增删、`/reload`、`/trust` 撤信均匹配。脚本分别命中项目、全局正文哨兵，子工具仅 `read` 且回执命中。normal 注册 49、激活 47，`Agent` 激活索引 42，HTTP 零基索引 42→46 后保持末位；allowed 注册 3，禁用 `bash` 后 9 次均为 `read,Agent`。disabled 禁用 `bash` 和 `Agent` 后 7 次均 45 工具、无子请求。逐请求集合无增删重复、其他工具相对顺序不变，注册/激活顺序、暴露、参数形状、执行函数与模式、系统及用户原文检查通过。
  detached 为故障注入而非 Pi 保证：临时扩展第二次刷新时向检测器提供克隆参数视图；7 主、0 子。首轮共享，失配撤回两处动态说明，后续保持关闭至重载复检；重载后再注入仍关闭。仅证明该检测分支及实际请求结果，不证明未来宿主共享、真实宿主深拷贝可回滚或产品降级已验收；留 2.3、4.4 独立验证。
- [x] 1.9 逐项记录 1.7–1.8 的命令、按键、脱敏请求、子请求及修订判定，核对 1.1–1.4 的宿主条件未漂移；有漂移先补跑。保留旧失败和禁用反例；核心证据缺失即暂停并报告，不做仅首位版或静态说明版；通过才可进入第 2 节。
  2026-12-20：1.7 已通过；1.8 因工具重新激活和实际请求顺序变化未通过，按 D1 暂停产品实现。复测入口 `node ../archive/2026-12-20-contextual-slash/catalog-gate/check.mjs` 与 `node ../archive/2026-12-20-contextual-slash/catalog-mutate/assert.mjs`；需满足 D5 的宿主能力或明确修订约定后重新验证。

  2026-12-20 修订复核：上述两个旧脚本均重跑退出 0，仅确认旧观察和反例。Node v24.14.0、本地 Pi CLI、pi-coding-agent、pi-tui 均 1.10.0；1.1 三入口仍在，工作树仍 132 行，复核 `probe/{base,direct,remap}.json` 与 120×40 隔离条件未见漂移。1.7 沿用 `node plain-gate/run.mjs` 的 `evidence.json`（本次复核记录，未覆盖）：菜单确认、逐键、括号粘贴、两次 ↑ 恢复、猜名与首位技能的 `facts.keys`、`history`、7 主 0 子见原件。
  复跑路径相对 `../archive/2026-12-20-contextual-slash/`：分别 `node catalog-d5/compare2.mjs <normal|allowed|disabled|detached>` 后 `node catalog-d5/check.mjs`。`facts.keys` 含 ↓↓Enter 信任、逐键提交、重载与撤信；`requests.traceCount` 关联 `trace` 注册/激活快照及 `requests` 脱敏声明、工具名序列、子请求和回执。新判据 4/4，32 主 + 4 子，0 外联阻断、0 服务错误。仅前置通过，未开始第 2 节。

## 2. 有效角色与模型声明（D4–D5）

- [x] 2.1 复用可信副本和模型有效性解析，统一候选、目录、普通派遣及错误可用列表；测试大小写归组、同源重复、覆盖、禁用不回退、移除恢复、失效模型和撤信，不越权读取、不改配置。
  实测：`test/agent-catalog.test.ts` 覆盖同源冲突、损坏覆盖、失效模型、撤信、恢复与出队复验。`product-gate/queue-{disable-1797707149577,revoke-1797707145721}.json` 两次均只有阻塞者启动，目标未产生子请求；`window-1797707135356.json` 13 请求含 2 子，撤信/重新信任及工具返回重新解析。末阶段 HTTP 一致性见 4.4。
- [x] 2.2 按实测接口更新当前 `Agent` 及 `subagent_type` 说明，加入明确委派才传规范原名、询问及文件同名不授权、可见技能按需读取的指引；测试热增删改、切会话和陈旧内置推荐清除，说明无角色正文和私有路径。
  实测：`test/agent-catalog*.test.ts`、`test/agent-request-boundary.test.ts`、custom-agents、orchestration-dispatch-integration、slash-agent、index 共 7 文件无重试 149/149。`product-gate/provider-{sync-1797707849192,await-1797707849216}.json` 两处首轮均 ProjCase，后置同步/异步撤信 HTTP 1→1，随后两次均无项目角色；保留原 HTTP 失败断言，不跳过。
- [x] 2.3 对比刷新前后工具集合、注册与激活顺序、注册时的 `schedule` 有无、参数类型和必填项、执行模式与权限；测试工具未启用、同名冲突及设置已变但注册态未变，不抢占、不启用、不改派遣策略。实现 D5 运行时检测，覆盖参数克隆、只读、回读失败与重载，验证安全关闭、撤回动态说明和可见提示。
  实测：上述专项中两种 schedule 注册态、克隆/只读/替换/失配、外部 Agent、禁用和重载均通过。旧 streamSimple 包装与缓存干预已退役，见 retired/。只通过公开事件复验当前声明，不读写请求报文，不筛选传输或模型。

## 3. 原生编辑器与点名（D2–D3）

- [x] 3.1 按探针接入主会话 TUI 编辑器和最终补全 provider；测试所有权、先后安装、重建、重载、禁用和退出，无重复监听或误卸载。
  实测：`test/contextual-slash.test.ts` 56/56 含前后编辑器所有权、重建、禁用、销毁；首轮 `product-gate/indexes/5a9d1ea3a4.json` 编辑器冲突与关闭对照通过，`degrade-1797707096391.json` 确认时失效零提交，`viewport-1797707097790.json` PageUp 不滚动对话。
- [x] 3.2 实现首位合并、正文过滤和技能可见性核实；覆盖中文贴写、空白、换行、中插、无匹配、命令参数、文件、路径、网址、Shell、粘贴及技能开关、隐藏、同名和不可信来源，保留原生项顺序与动作。
  实测：`cold-frontmatter/cold-1797707573444.json` 首条发送前零请求可选 lint；仅对已加载、可信、命令与原生候选唯一的文件限读 16 KiB 以内的头元数据并核对完整规范技能块，不遍历技能目录。主构建 761094840b `product-gate/skill-check-1797707663097.json` 冷暖均只显示 lint 不显示 vault，`forged-1797707668839.json` 伪造块零请求无披露；`punct-1797707108588.json` 顿号再次点名通过。
- [x] 3.3 仅插入 `@规范角色名` 或 `@skill:名称`；测撤销、取消、宽字符、多次选择、改键、旧查询迟到和切会话。核对无提交钩子、隐藏绑定、异步提交跟踪、历史加工或技能正文注入。
  实测：`test/contextual-slash.test.ts` 覆盖局部撤销、改键、失效确认和慢查询。`product-gate/plain-1797707674281.json` 10 次主请求、0 子，菜单/手输/粘贴/历史/重启前五条历史完全相同；仅原生技能命令展开。
- [x] 3.4 接入 `en`/`zh`，在 60×24 切换语言验证长项完整身份、来源、操作和冲突提示可辨可退出，原名和用户内容不改写。
  实测：`product-gate/narrow-{zh-1797706859496,en-1797706865360}.json` 60×24 各自加载对应语言，选中项完整换行展示至 Alpha/Beta，分别显示「角色 · 全局 · enter 插入 · escape 取消」和英文操作，Esc 保留原草稿；编辑器先后冲突另见 4.6。

## 4. 实现后独立验收（实际构建，移除临时扩展）

- [x] 4.1 更新使用说明，核对首位与正文示例、同文等价、技能按需读取、文件歧义、模型自主决定、`/agent` 精确预览及兼容边界。运行 `npm run typecheck`、`npm test`、`npm run build`、`openspec validate add-contextual-slash-menu --strict` 和 `openspec validate --all --strict` 并记录结果。
  最终 0.4.0：README 已更新，public-hooks/ 下 typecheck、build、专项 45/45、全量 159 文件 2396 通过、6 跳过。release/ 下 dry-run 和离线安装、重启、移除后重启通过，604 文件中 363 个非捆绑文件逐字节一致，无旧包装器。旧 eea638f1、60f60058 包作废。
- [x] 4.2 以实际 Forge 在隔离真实 Pi TUI 重跑 1.2–1.4、3.1–3.4 交互矩阵；留存屏幕、按键、光标及计数，验证原生 `/model`、模板、扩展参数、文件、首位技能与 `/agent` 取消及确认后单次派遣。
  实测：产品批次 `../archive/2026-12-20-contextual-slash/product-gate/indexes/1797710423928.json`，Pi 1.10.0 / Forge 0.4.0，完整 41/41；真实 TUI 覆盖中文中插、撤销、改键、文件同名、中文标点、视口、双语窄屏、原生命令、首位技能及 `/agent` 取消零派遣、确认单次派遣。屏幕和按键见索引关联的各场景 JSON；非 GUI 附件边界见 4.6。
- [x] 4.3 以本地 provider 重跑四种同文输入及重启历史；对照原生附件、排队、压缩、唤醒与编辑后角色消失。核对每次只有一条原文，无标记或额外请求；用哨兵验证正文不展开、隐藏技能不新增披露，首位原生展开作对照。
  实测：同批 41 场景通过。菜单、手输、粘贴、历史及重启原文一致；冷启动可见 lint、隐藏 vault 和伪造技能零披露；附件 RPC 对照、流式/压缩排队、编辑后角色消失及唤醒均通过。唤醒 6 请求、receipt consumed=1、worker 与两个 goal 事件 settled。附件并非桌面剪贴板 GUI 实测。
- [x] 4.4 不先开菜单或手动重载，抓主模型首次、热增删改禁用、覆盖移除、撤信、大小写及同源歧义后的请求；逐项对照实际 `Agent` 和 `subagent_type` 说明、菜单及注册能力，含工具返回后请求。无旧推荐、角色正文、未信任数据或工具面变化。按 D5 逐请求比对集合和无关工具相对顺序，记录 Pi 自动移尾差异；复验禁用工具不恢复、参数共享失效安全关闭，不改 provider 报文。
  实测：同批正常目录 21 主/3 子，Agent 索引 42→46；白名单 21 主/3 子，索引 1→1；禁用 12 主、0 子且 Agent 缺席。公开复验前撤信终止当轮（HTTP 1→1）；复验后同步/异步撤信当次已生成的声明仍在，下一轮两处均无旧角色，旧名拒派、零子请求；共享参数检测失配时撤回动态说明。工具集合无增删重复、其他工具相对顺序不变；禁用工具未恢复。完整量化：155 HTTP（14 子）、0 拦截、0 服务错误、budgetParity=true。
- [x] 4.5 本地 provider 分两组验收：无工具响应时明确委派、询问及文件同名均零自动派遣；脚本按声明原名调用时，对照子请求与回执核实同一有效副本且仅一次，未知、禁用、歧义或受限目标不启动。不将脚本命中宣称为模型自主决策。
  实测：同批无工具响应场景零自动派遣；脚本按规范声明名调用时子请求和回执对应有效副本且仅一次，未知、禁用、歧义、无效模型及预算受限拒绝；排队撤信/禁用仅阻塞者启动，目标角色无请求。脚本调用仅证明可执行性，不宣称模型自主决策。
- [x] 4.6 回归真实 RPC、无 UI、子代理、关闭和编辑器冲突；检查非目标宿主输入、工具与协议无变化，未改 Pi、MCP、全局配置或前项。GUI 与 RPC 分记，非核心缺口按 D6 记录原因、补跑方式和前次欠账；核心失败返工，不以单测代替。
  实测：同批真实 RPC、无 UI、子代理、关闭、编辑器先后冲突和外部同名通过；静态同名时 Pi 拒绝加载，运行时同名保留外部工具。RPC 附件对照通过，但本批没有桌面 GUI/剪贴板实测，作为非核心 D6 欠项记录：原因是本批驱动覆盖 RPC 图片输入而非桌面剪贴板；补跑方式为在真实 GUI 主机完成剪贴板粘贴与附件发送矩阵。Pi、MCP、全局配置和前项未改。
- [x] 4.7 每项勾选附实测事实，汇总命令、质量数字、限制及复跑方法，将一次性驱动和脱敏证据归入 `archive/<日期-主题>/`；核对工作树边界，交用户验收，不自行提交、发布、安装、推送或归档变更。
  复跑 product-gate/gate.mjs 及 --check 1797710423928 通过，构建 c04e435446b7a30006405a78a86358555d64aac06d617e4b02c098e1d8a35e00。首轮 wake 被文件补全截获，改为括号粘贴并断言原文后全量重跑。旧审查发现 Pi 重试和历史可能复用已交付说明；按用户明确的 D5 范围不接管、不阻塞。发布目标明确授权本次发布及安装，不含提交、推送或归档。唯一验收包 SHA256 cf7c7a5aa87fca6b5e9c613c50db8131e97b9c6d58cef1c31aed346abe385c50。

### 2026-12-20 中间构建 190e295d9d 验证记录（当时未通过，保留反例）

- `npm run typecheck` 通过；`npm test` 首次 159 文件中 158 通过、1 文件失败（发行契约仍断言 0.2.1，与当前 package 0.3.0 不符），更新该断言后重跑为 159 文件通过、2382 测试通过、6 跳过；`npm run build` 通过。`openspec validate add-contextual-slash-menu --strict` 通过；`openspec validate --all --strict` 为 6/6；`git diff --check` 通过。全仓 OpenSpec 的两条长需求 INFO 与 CRLF 警告不影响校验结果。
- 最新 `dist` 实测复跑：`node ../archive/2026-12-20-contextual-slash/product-gate/retest.mjs degrade viewport punct late skill-check plain external window retry settle codemode queue-revoke queue-disable`。修复后 `degrade`、`viewport`、`punct`、`retry`、`settle`、`codemode`、`window`、`queue-revoke`、`queue-disable` 通过；`skill-check` 和 `plain` 因冷启动前无结构化模型可见技能数据而未通过/无法继续；`external` 夹具启动失败，未判定；`late` 在 `context` 撤信时等待第二次 HTTP 超时（更正：原件只有一次请求，不是第二次泄漏）。证据前缀：`../archive/2026-12-20-contextual-slash/product-gate/{degrade-1797707096391,viewport-1797707097790,punct-1797707108588,skill-check-1797707107362,external-1797707111057,late-1797707127338,plain-1797707136101,window-1797707135356,retry-1797707133531,settle-1797707139712,codemode-1797707143825,queue-revoke-1797707145721,queue-disable-1797707149577}.json`。
- 独立真实 Pi SDK + 回环 HTTP 重试/续轮测试确认：撤信若发生在后注册扩展的 `before_provider_request`，第二请求 `Agent` 顶层说明与 `subagent_type` 仍都含 `ProjCase`；已保留默认失败回归 `test/agent-catalog-continuation.test.ts`。Pi 没有跨扩展排序优先级或从最终检查到网络发送的原子锁，不能满足 D4/D5 的每请求撤信一致性保证。当时未过滤专项 134 通过、1 失败（退出 1），未通过前不发布、不安装。
- 同指纹复核 `product-gate/late-1797707586850.json`：context 撤信时 HTTP 1→1，下一次请求与拒派后请求不含旧目录；`external-1797707576384.json`：静态重名由 Pi 拒绝加载，运行时同名则仅外部 Agent，1 个正常请求。后置 before_provider_request 是不同的失败时点，另行验证。
- 独立回归 `quality/`：`node --test tests/*.test.mjs` 119/119，`node node_modules/vitest/vitest.mjs run --config <配置> --retry=0` 分别使用 `tests/forge-tools-vitest.config.ts` 21/21、`tests/workflows/vitest.config.ts` 53/53。
- 冷启动技能：为避免从伪造的 system prompt/addendum 泄露隐藏技能，首个 `before_agent_start` 结构化元数据出现前安全不显示新增技能点名；普通首轮后可显示已证明对当前模型可见的技能，隐藏 `vault` 仍不出现。原任务要求首条消息前即可列可见技能，须另行解决真实结构化来源，否则 3.2/4.2/4.3 不通过，不能用预热请求冒充冷启动通过。
- 独立产品矩阵索引：`../archive/2026-12-20-contextual-slash/product-gate/indexes/5a9d1ea3a4.json`（旧主构建：23/30 通过，已由上面的最新构建定向复测部分场景；不可作为最新通过证据）。

  发布终验：npm latest=0.4.0，shasum 3349fd0152c75a9738b10fc401d38147df3f50f6。默认节点短暂 404 后原命令安装通过。release/{npm-view-0.4.0.json,official-final.log,real-final.log}。本机唯一来源，358 份 dist、1 份技能逐字节相同，设置仅版本变化，旧副本改名保留。用户明确要求工作完成即结束 Goal，不等待个人体验反馈。本次 Goal 交付范围截至发布和安装验证；未将用户本人重启实测记为通过。
