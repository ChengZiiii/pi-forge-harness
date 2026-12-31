## 1. 建立同条件基线

- [x] 1.1 核对前置 remove-unnecessary-workflow-fallbacks、唯一工作树和实际构建；以真实 Pi 采集普通首轮、工具后续轮和历史恢复声明，记录版本、路径、权限、名称及分段字节，核对 39+8、默认 28、Plan 9 的口径。
  - 单一工作树 4e73284 含前置变更，dist JS+Skill 指纹 d70c0684…fb795 与前次 Pi Web 一致。archive/2027-01-01-operation-rpc/matrix-results.txt 两集合并集 47；archive/2027-01-01-catalog-baseline/baseline.json：隔离 Pi 1.12.0 RPC 脚本模型，无 Skill、默认工具，三轮工作流 28（Plan 9）/17579 B，内置与增配 20 角色时全部声明 39419/40779 B。
- [x] 1.2 建立逐动作迁移对照，在现有测试夹具验证 47 个原入口的参数、结果、默认范围、权限、旧名白名单与新去向均有覆盖，区分普通与受管操作。
  - tests/workflow-commands.test.mjs 的 47 名迁移矩阵逐项走参数校验、注册处理器、返回与 Worker 边界；README 的常用/受管分组及 catalog-managed/results-allowlist.txt 实测白名单。旧 plan_list 默认会话，新 workflow_list 默认项目。
- [x] 1.3 以隔离项目复现自动建档缺口、目录重复与固定推荐，并复用 web-final-sanitized.json 的三条反例作为定向回归输入，记录可核对的前态。
  - 前置 dist + Pi 内存会话：“执行，使用 Crew”有归属但无原件，“选择计划 finalcheck，约定使用 Crew，等待后续执行”再发“执行”无归属。RPC 20 角色样本 fixture-01 在顶层及参数重复，另有三条固定推荐。archive/2027-01-01-workflow-fallbacks-probes/web-final-sanitized.json 中 finalcheck 丢归属、releaseproof 误走 plan_decide、844ff29919 文件失败但外层成功，分别回归 3.2、4.1、2.5。

## 2. 统一项目文档

- [x] 2.1 复用既有模板与解析器，验证四类 Markdown 及 Dynamic JSON 和摘要可往返；用两套不同模型输入覆盖多行、自由正文、可选项、稳定 ID、任务证据、已知波次与依赖和不完整草稿，旧文件无需迁移。
  - tests/project-documents-unified.test.mjs、tests/project-originals.test.mjs 核对四类草稿、标题/分节冲突、多行、依赖与证据、JSON 和摘要；catalog-live/evidence.json 的 DateFix 和 ReadingClub 分别由两种模型写入，对方新进程读取。
- [x] 2.2 实现 workflow_create、workflow_update 的类型化写入与局部修改；在无控制权和并存原件下实测直接编辑、唯一移动、显式新路径、同名歧义、并发冲突及改范围的证据归属。
  - test/workflow-document-tools.test.ts 无执行控制的实际六工具调用，tests/project-originals.test.mjs 双进程竞争、移动、歧义、直接修改与受管进度合并，tests/project-documents-unified.test.mjs 核对同次变更的新证据保留。
- [x] 2.3 实现 workflow_list、workflow_show、workflow_validate；核对未完成、完成、归档、来源和停点，错误能定位字段，读取前后无写入、启动、检查执行或待办时钟变化。
  - query 搜正文并展示来源、停点、进度；动态坏步骤 body[0]、引用、嵌套分支与负预算均定位错误。test/project-independent.test.ts、test/workflow-document-tools.test.ts、tests/project-documents-unified.test.mjs 核对只读无启动、无改写和来源漂移。
- [x] 2.4 实现 workflow_archive 并验证仅指定且符合条件的原件归档，历史及其他对象保留，Dynamic 模板、程序和原运行不混写。
  - web-candidate.json 两个 Plan 仅 finalcheck 归档，releaseproof 原件和两份 Crew 独立；tests/project-documents-unified.test.mjs、test/dynamic-store.test.ts、catalog-supervision/results-restart.json 对照模板、程序和运行历史。
- [x] 2.5 统一写入结果。用未信任、只读、锁定、坏原件及账本成功而文件失败对照，核对顶层错误、各产物实际状态和磁盘，已发生派遣不丢 ID、不重试。
  - web-denied.json：真实 Web 不信任下 workflow_create、旧 plan_write 均 isError=true，后者账本已存但项目原件为零。文档工具/双进程测试覆盖只读、损坏、锁和部分写入；派遣集成测试验证失败保留 Worker ID，未重派。

- [x] 2.6 将 Hermes 官方规划内容指导融入 forge-plan，不移植运行机制。用明确、欠缺关键决定及非代码请求验证仅规划不实施；新会话不读旧对话，凭原件指出具体文件、范围、下一步和验证预期，确认未增加强制字段或常驻教程。
  - forge-plan 只加入规划质量指引。两种真实模型五次独立 RPC：DateFix 交接 brief.md 的日期替换、逐字节检查与下一步；ReadingClub 交接 20 分钟讨论与投票；删除或保留未替用户决定，零执行派遣。见 evidence.json 的 plan。
- [x] 2.7 将三类全局发起偏好统一接入新建判断；对照 workflow_create、首次 Agent 自动建档、旧受管入口、Dynamic 准备与模板、工具搜索、漏传方法和伪造前序。验证受限新建零原件、零方案、零启动确认、零派遣并提示命令，真实命令只适用于对应请求。
  - catalog-origin/verify-013-{matrix,omitted,omitted-dynamic,cross}-sanitized.json 及 rebuild-{search,forged}-sanitized.json；test/dynamic-launch.test.ts 补测模板 save/derive 写原件前判断，list/view、真实命令和已建修订保留，未误改预览。

## 3. 指定协作与监控

- [x] 3.1 接通 Crew / Swarm 起草和首次明确工作自动留档；验证只起草零派工、无 Plan 且仅通用协作工具也能建档、首批并行只一份、复用不重复。普通并行、点名、问答与 Dynamic 内部阶段不额外建档。
  - evidence.json 的两组真实模型只开放三项通用工具，无 Plan，Crew 六个、Swarm 五个成功 Worker，各一份工作原件。Web /swarm 只起草，测试验证普通并行与内部阶段不额外建档。
- [x] 3.2 关联选定原件、方法、来源和真实派遣；验证同会话及跨会话约定后只说“执行”、明确方法、模型漏传方法、多个同名来源、混合普通任务、仅查看及否定样本，不猜对象、不串类、不加工作流审批。
  - web-candidate.json：执行漏参 Worker 5a965fab-21eb-486、明确 Crew f3e9c1d1-674f-466，分别指向不同 Plan。入口测试覆盖混合反序、同名、否定、只读与漏 basis；web-pack.json 复验缺失原件不替建、退出协作不复用旧 Worker。
- [x] 3.3 更新 Plan、Crew、Swarm Skill 与恢复指引，双席位实测快慢任务、独立补位、依赖、插入返工、删除和重排。核对多 Plan / Spec 修订、取消与消息、真实类别并发、权限和预算，不要求专属调度或默认职业。
  - evidence.json 的 decisions 以首个请求为零点（ms）：Crew 收齐 B 后同一回合发 A2、C 和 B 返工，再派 D；Swarm 先补 C 与 A2，再等 B 派 D；E 撤下。两席，真实模型自选 GlyphCheck。多来源改约、通信和限额见 work-record、arrangement-settlement、messaging-service、agent-manager 与派遣集成测试。
- [x] 3.4 在三次压缩、切换、重启、改约、迟报和结束后核对实际输入、回执及唤醒次数；新会话只接续选定资料，不继承旧控制、预算或在途责任。
  - compact-results.json 三次压缩均保留方法、目标及回执，无重复；重启、切走、返回、改用 Swarm、结束及新会话符合预期。cancel-results.json 一次 Worker、额外请求 0；idle-results.json 宿主共三次主请求。跨会话 Web 只复用原件。
- [x] 3.5 让状态与项目资料同源展示安排和真实运行。核验无实例、模型漏写、挂起、失联、取消未停、未验收、单份坏文件、执行历史不可用和关闭面板时，独立来源仍可用且无虚假控制。
  - test/workflow-status.test.ts、workflow-project-ui、agent-manager 验证独立来源、坏文件、历史未知、停止请求仍占席位与未验收。Pi Web Crew 显示真实 Worker completed / not automatically accepted；Plan 无受管运行仍可从 p 查看勾选、任务证据与归档状态。

- [x] 3.6 实测发起限制下的 Skill 发现、阅读、命令起草与恢复提示，核对默认无附加规则表、仅相关请求提示限制；普通并行、分波和滚动协作不被误拦或自动建档。
  - catalog-origin/final-skills-sanitized.json、rebuild-ordinary-local-sanitized.json，关闭全部发起偏好仍可阅读方法、派普通 Agent 并完成一次本地回环调用；只在匹配请求注入指引，默认系统段未增长。

## 4. 合并模型工具

- [x] 4.1 按设计收拢 Plan 与通用操作，验证显式规划、批准、启动、原件更新、受管进度和结算互不替代，普通原件无需 plan_decide，帮助、接续和旧命令仍可达。
  - tests/workflow-commands.test.mjs 与 catalog-managed 验证 plan_mode、run_control managed 后置显示 12 名、受管启动和结案分离。Web 两份普通 Plan 更新均无 plan_decide。
- [x] 4.2 精简 Goal 监督入口并保持 Dynamic 五项专属操作；以真实宿主验证原生续跑、关联/解除、停止条件、预算、暂停与完成，以及程序试算、答疑、补写、修订、重启恢复、模板复用和最终检查。
  - catalog-supervision/goal-{complete,budget}.json：原生续跑后 3/5 完成、1/1 预算阻止；catalog-managed/supervision-checked.txt 九次操作含解除/关联。results-{mixed,owner,restart}.json 涵盖 Dynamic 试算、答疑、补写、修订、恢复、模板与最终检查。
- [x] 4.3 按 1.2 逐项复验旧名直调、显式受管运行及权限，覆盖默认关闭/开启渐进披露、无搜索、工具冲突、受限 Worker；核实嵌套描述可用、无权限扩大及旧操作暗改。
  - 47 名兼容矩阵与 session_search 权限过滤、受限 Worker 实测；catalog-managed/results-allowlist.txt 含只启新名/旧名、显式撤销、原生搜索、无搜索回落、同名冲突；探针中间版本字节不作最终对比。

## 5. 动态角色目录

- [x] 5.1 统一 Agent 初始、刷新和恢复描述，移除固定推荐；比较默认、二十个自定义角色和空目录，实际请求仅顶层列一份有效目录，subagent_type 不重复，不暴露正文与私有路径，定时等规则只在适用处说明。
  - catalog-baseline/{baseline,release}.json 的内置和增加 20 角色均三轮一致，参数固定 90 B、顶层单份；agent-catalog 覆盖空目录、权限与公开摘要，定时规则随参数启停。
- [x] 5.2 对照项目、全局、内置的同名覆盖、大小写、歧义、禁用、删除、恢复、撤信和模型变化；不重启新增、改名、改描述后对照下一请求、候选和实际命中副本，无陈旧推荐或暗换角色。
  - evidence.json 的 catalog：真实 RPC 同会话 First → Second，派 FixtureRole 成功，禁用后拒绝且未增加 Worker，再启动 print 显示 Print。agent-catalog、effective-roles 和真实回环 HTTP continuation 对照覆盖、歧义、撤信和模型限制。
- [x] 5.3 验证明确 @角色、自主选角、仅询问、同名文件及 @skill 引用；不依赖参数对象共享，验证禁用 Agent、异名工具顺序、外部同名工具、目录失败、重载与宿主追加顺序，不改请求或恢复工具。
  - agent-catalog 与 continuation、contextual-slash、派遣集成回归：外部冲突、禁用、参数独立、加载顺序、撤信，临时失败下次可恢复，普通 enabled 不扫描。真实 Web 点名 GlyphCheck、自主选角见双席位记录。
- [x] 5.4 实测原生 TUI 中英文窄屏点名与其他编辑器共存；对照 RPC、Pi Web、print、可委派和不可委派 Worker 的实际目录与派遣结果，非 TUI 不注入编辑器增强。
  - evidence.json 的 terminal：中英 60×24、同前缀候选、Tab 不提交、Esc 保留输入及编辑器前后安装。RPC/print 退出 0，Pi Web 真实自定义角色回执 9441442d-735d-4ef。当前 Forge Worker 固定排除 Agent，真实声明无该工具；无可委派 Worker 宿主路径，不新增嵌套委派。

## 6. 最终构建综合核验

- [x] 6.1 运行 typecheck、build、相关套件与真实 Pi TUI / RPC 离线链路；以 1.1 同条件记录工具数量、Agent、工作流、全工具、系统段和合计字节及往返差异，验证默认普通首轮声明数和体积下降且没有新增必需模型回合。
  - typecheck、build 通过。主套件无重试 4183 项：4169 通过，8 个 Windows 条件跳过，6 个时序失败；四文件原阈值串行复验 81/81，逐项确认覆盖六项；定时测试仅一次预置 99 个任务，仍由十个并发写竞争一席。另两套 21/21、55/55，Node 183/183。Pi 1.12.0 同条件无 Skill：工作流 28→17（Plan 9→1），17579→12841 B；Agent 4949→4236 B，全声明 39419→33834 B，系统 4987 B，合计 44406→38821 B；增配 20 角色合计 45767→40062 B。均首轮及工具返回 2 请求、恢复 1 请求；字节不是 Token。
- [x] 6.2 用最终构建在本机隔离 Pi Web 浏览器实测五类页面、创建、修改、跨会话查询、仅说“执行”和明确方式、回执、进度、接续与归档；对照三条反例。核对真实工具参数、工作流弹窗零次、普通权限次数、身份、原件和执行结果，不以模型自述代替。
  - 本机 Pi Web 0.26.1 / Pi 1.12.0：web-candidate、web-denied、web-pack 三份 JSON。五页均实际打开，Plan 资料页展示 2031-05-16 与 Worker ID；两条 Plan 执行各 1 次普通后台确认、0 工作流审批。最后两项修复在同一发布 tgz 上复验，missing 无替代文件，退出 Crew 后旧 Worker 未复派。
- [x] 6.3 对照不同模型经相同结构化入口生成的原件可交叉读取；用真实模型分别完成无 Plan 的 Crew 与 Swarm、自定义角色自主选用和反馈调整。分列脚本模型、真实模型和真实浏览器证据，不把脚本派遣当成自主选择。
  - 本地脚本模型的声明与恢复证据、真实双模型五次 Plan 样本和两组并发实测、浏览器日志分列。Crew 首次计算角色无法执行后改选具备能力的角色；Swarm 无历史会话无法恢复时重新派发返工，未把失败计作回执。详见 evidence.json。
- [x] 6.4 用最终构建在真实 Pi TUI / RPC 覆盖三开关全部八种组合、无文件、缺键、显式默认、清除重载与项目反向覆盖；本机隔离 Pi Web 复核混合设置、真实命令、漏传方法、运行中切换和跨会话接续。比对菜单、实际派遣和磁盘，证明已有工作不被截断且新建不可借旧工作绕过。
  - verify-013-{tui,matrix,defaults,command,cross,omitted,omitted-dynamic}-sanitized.json：真实 TUI 八组合、RPC 24 次创建、清除/反向覆盖与三类漏参。预览后跨类探针曾超时，独立 RPC 前置跨类验证账本与文件不变。Web 混合偏好拒绝 NewBan，真实 /swarm 只起草，跨会话漏参复用 WebSwitch；中途关 Crew 后新任务提示命令，旧 Crew 1bce8afb… 再派 d55c4c4f-196d-4ad 成功。
- [x] 6.5 同步用户文档、示例与工具迁移说明；按六份增量逐场景核对证据和反例，复查无新增过度防御，记录未达项，清理本轮隔离数据，运行 git diff --check 和 OpenSpec 全量严格校验。
  - README、三份 Skill 与迁移示例已同步。六份增量按场景 13+6+6+6+9+3 核对。独立 Review 所报文件、权限、归属、恢复、目录及状态问题已复验；末两项先红后绿、独立复查及 tgz 真实 Web 通过。清理本轮 19 处隔离数据，保留历史目录；git diff --check 通过，OpenSpec --all --strict 18/18。

证据路径：本轮 `catalog-*` 目录位于 `archive/2027-01-01-catalog-*/`，无目录的 JSON 位于 `catalog-live`；`verify-013-*` 位于 `catalog-origin`。发布压缩包 0.13.0 的 SHA-1 为 `18ae855ff146c231a88afae8f465d3e35243bca3`，298 份 JS 和 Skill 指纹见 `evidence.json`。浏览器与模型样本为隔离合成项目；原始日志不入库。
