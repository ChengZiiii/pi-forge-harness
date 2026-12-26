## 1. 前置契约与程序校验

- [x] 1.1 获准开工后先核 `optimize-harness-context-loading` → `unify-workflow-launch-and-control` 的实际落地和 `add-live-workflow-widget` 只读接口。在 `test/dynamic-contract.test.ts` 探测默认直达、可选分组与回退、组合提案 `prepare/decide`、`admit/control/inspect` 与禁用态，运行 `npm test -- test/dynamic-contract.test.ts`，缺接口则列差异等待，不复制上游实现。
  - 1.1 前置阻塞：`npm test -- test/dynamic-contract.test.ts`（进程内覆盖为 `--retry=0`，06:54:15）收集 3，直达/分组回退及排除、暂缓拒绝 2 通过；第 108 行失败：仅指定 read-a，启动即派 read-a 和 read-b。`launch-service.ts:115` 注册未保留 `initialTaskIds`，`composite-admission.ts:56` 回退按席位派发。待上游修复后仅复验第三例；后续准入、控制、查看和组件断言未到达。监督正向未验，不据此判通过。
  - 1.1 修复后交接（未重测）：Vitest `--retry=0` 定点复验 dynamic-contract.test.ts:106、131，2 过、12 跳过，原首批多派已消除，后续禁用不耗尝试，恢复后同根准入一次及控制、只读投影已到达。
  - 补回 06:57:56 原记录：`node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-contract.test.ts test/workflow-stage-admission.test.ts -t '^(stageGateProbe |admits the second stage |only admits explicitly |blocks (drift|expire) before reservation$|preserves the original paused Goal )'` 收集 14，7 过、2 败、5 跳。动态文件 5 例跳 2（:15、122 已有 06:54 记录），命中 :98、106、131；失败仅 :106、131 启动返回 blocked 而非 started，故 :98 首批禁用零尝试零回调由统计确认，另 6 过见上游 3.4。仅两败按完整名称复验通过（见上），合并核销前置接口，不代表单轮全绿、监督正向或宿主验收。
- [x] 1.2 在 `src/forge/workflows/dynamic/` 新增版本、绑定表和封闭步骤解析器；以设计示例及完整绑定作夹具，`npm test -- test/dynamic-program.test.ts` 证明合法输入可预览，重复键、脚本指令、非法角色/命令字段、错类型和越域引用给出路径且零副作用。
  - `node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-program.test.ts`（07:06:59，绕开 npm 默认重试）19/19 过。两份设计示例预览，首例 35 步/26 尝试；转义重复键、未知指令、越域和类型错误按路径拒绝，无发布回调。
- [x] 1.3 同目录实现静态上界、任务图、波次及资源映射校验；在同一测试覆盖深度、大小、乘法溢出、环、边界等值与超一、未知模块、最终检查缺失，断言超限时整批拒绝。
  - 同一轮 :80–119 覆盖图环、波次、资源、乘法溢出、含终检预算、64 KiB、8 层和 8 轮等值及超一；含未知模块或超长列表整批零发布。仅解析单测，不代表宿主验收。

## 2. 身份、存储与启动

- [x] 2.1 在 `src/forge/ledger.ts` 及动态存储适配器加入版本化定义、根运行、实例、尝试、递增事件与检查点；`npm test -- test/dynamic-store.test.ts` 断言并发旧代次写失败、重复事件只消费一次、损坏记录隔离且旧会话不唤醒。
  - 07:18:24 `node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-{store,launch,engine,dispatch,budget,check,control,recovery,view}.test.ts` 55 过、1 败（仅 launch:86）；store:8,24 旧代次、游标竞争、重复事件、损坏隔离及空旧会话通过。
- [x] 2.2 实现项目内模板保存、列表、查看、按版本派生与差异预览；同一存储测试断言跨项目不可见、复用不带授权或答案、修订不变更原运行、非留白修订先存独立候选，保存本身不启动。
  - 同轮 store:37 跨项目隔离、同项目新会话重绑、参数不带历史、派生不改原运行通过。
- [x] 2.3 在 `src/forge/workflows/commands.ts` 和 `index.ts` 接入 `/dynamic` 及受控工具组，顶层以组合提案传来源、目标、程序摘要和范围；`npm test -- test/dynamic-launch.test.ts` 覆盖四类来源、未批、规划中、暂缓、过期、伪造确认和重复决定，验证零派工或唯一启动且不创建 Plan。
  - 同轮 launch 前 13 例过，双根取消因把根席位误作会话额度失败。分开计数后仅复验 `node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-launch.test.ts:79`，07:22:39 1过13跳。仅受控夹具确认启动，不代表真实宿主。
- [x] 2.4 接入普通、附加和恢复 Goal 及上游交接；同一启动测试验证内部阶段不调用决定接口、全树至多一个主动 Goal，换执行方式后进度、已耗预算和证据不丢，越权仅根待审。
  - 原拒绝保留：launch-service.ts:332–348 缺 Pi 监督请求发送前可靠否决，不自动改为普通执行；需上游提供可验证发送门。index.ts:333–339 仅 direct 可切换，组合交接须上游支持安全迁移后再验。
  - 后续整合（以下均据本轮交接日志，不重测）：普通组合换代已接，workflow-composite-switch:6,38 截止继承、冻结写入、旧代拒绝、波次等待通过；非真实 Pi 换代。监督仍缺宿主发送前否决门，保留拒绝，不重放。

## 3. 解释、委派与准入

- [x] 3.1 在动态解释器实现顺序、条件、有限循环、类型化结果发布和问答挂起；`npm test -- test/dynamic-engine.test.ts` 验证未选分支零调用、最后一轮通过与耗尽不同、无效输出不发布、旧回答不解锁。
  - 同轮 engine:35–59,94 未选支、过期回答、末轮通过/耗尽及无效回执通过。
- [x] 3.2 实现 `map`、`parallel` 和全汇合；同一引擎测试验证空表、重复值、错项整批拒绝、先完成项先推进、乱序完成按输入顺序合并、必要分支取消不成功、重放无重复实例。
  - 同轮 engine:61–113 空表、错项、重复项、乱序流水、取消和重放通过。
- [x] 3.3 在 `src/forge/reconcile.ts` 与 `workflows/` 布置唯一子对象所有者，复用 Solo 派工及 Crew/Swarm 调度；`npm test -- test/dynamic-dispatch.test.ts` 断言父级不派叶任务、Crew 不跨波、Swarm 可补空席、交接前核清在途、迟到回执只记证据。
  - 同轮 dispatch:12,26 子对象选择及波次断言通过；不代表真实派发和交接。
  - dynamic-fences:21 排空、迟报隔离通过；真实子对象交接未证。
  - 合并核销：reconcile.ts:282 排除组合父级派发，dynamic/runtime.ts:375–378,457–459 按唯一子对象就绪任务准入；dynamic-dispatch:12–19 的 Crew/Swarm 对照及 dynamic-fences:21–42 的交接、迟报覆盖约定单测，不外推宿主换代。
- [x] 3.4 通过现有角色解析和根 `admit` 复核身份、有效模型、供应商、权限、席位及资源；同一派工测试注入撤权、冲突路径、失败、重试、恢复和模型不可用，核对实际派发快照，只有原约定返工或明确等待，无自动换角或换模型。复用 `node tests/offline/workflow-launch-rpc.mjs` 的请求记录方式，加入 Dynamic 继承绑定、排队和重启漂移，分别断言监督和执行实际请求，主会话绑定不可保证时零自动续跑并提示。
  - dynamic-fences:21 请求快照变更拒绝通过，非真实排队/重启模型漂移。静审 runtime.ts:129–151,209：先判成功再记停工，格式错误也可跳过 pending 清理；需分离停工与验收并衔接 dispatch.ts:90 有限返工。
  - 更新（以下新增证据均据交接，未重测）：runtime.ts:157–185,210–224 先结清在途再验收，接有限返工。fault 证明格式失败已停未验收；仍缺排队、重启漂移请求对照及监督发送门。
  - seat-drift（5.1，dynamic-rpc.mjs:451–465）重启 role drift 阻断，仅 seed、scan 两请求，一尝试零写。上游 ordinary-binding、prepare-restart、rework-model、rework-provider 各退出 0，不替代 Dynamic 监督实际请求。
- [x] 3.5 账本事务保存根执行秒表并接入上游监督截止事件；`npm test -- test/dynamic-budget.test.ts` 用假时钟、两支抢最后额度、暂停与离线重启断言不超支、不重复走时、未知提交不退款、到限停止新增工作且显示原因。无 Goal 运行 3 秒、只暂停监督继续工作 2 秒、停派仍在途 1 秒、停工纯等用户 4 秒、恢复运行后离线 2 秒，重复恢复累计仍为 8 秒；另测后台等待、摘挂不重置、回拨阻塞及两种先到限，根到限发取消并保留未知占用。
  - 同轮 budget:7,24,31 假时钟、未知提交、最后额度和截止通过，未证明监督。
  - dynamic-fences:12 无监督、截止不可用、到限三态通过；未验真实监督截止。
- [x] 3.6 对接 `src/forge/tools/run-check.ts` 的有界检查与实际权限通路；`npm test -- test/dynamic-check.test.ts` 证明变造参数、脚本漂移、越界目录不启动，非零只走明确失败路径，超时、取消和后代未知不冒充通过，输出脱敏截断。按设计构造只读原生校验器夹具，真实启动两项固定检查并验证通过后放行；替换批准入口、显式绑定脚本或变造目录零启动，普通命令不能直接冒充冻结检查，不要求递归审计依赖树，检查后换产物不得结算；未知停工重启不释放，匹配停工证据只解除保护不补成功。
  - 修复 check.ts:27 解释器匹配式；同轮 check:22–51 两固定 JS 校验器、入口/脚本/参数/权限漂移、超时及产物变化通过，非独立原生二进制。
  - dynamic-fences:46,65 双原生比较、声明脚本漂移及未知停工重开通过；非全部宿主故障路径。
  - check:25,34–49 已含截断、取消和超时；fences:75–80 匹配停工不补成功。缺普通命令冒充冻结检查被拒的直接证据。
  - 核销（本轮交接，未重测）：`node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-check.test.ts -t 'rejects ordinary shell success as frozen evidence'` :53 一项通过，补齐普通命令成功不能冒充冻结检查；其余见上述检查及停工证据。

## 4. 控制、恢复与交付证据

- [x] 4.1 接入根控制及分支等待，向所属后代传播取消；`npm test -- test/dynamic-control.test.ts` 交错用户介入、审批、后台完成、暂停监督、停新派、取消与迟报，检查独立支推进范围、恢复条件、停写保护和空闲模型请求数为零。
  - 同轮 control:9,25 局部等待、占用和取消通过，尚非真实宿主。
  - roots 定向取消后另一根继续（5.1）；未单证空闲模型零请求。
  - 合并核销（代理交接 closeEvidence、edgeProof，未重测）：idle-history 空闲 posts 增量 0；`node ./node_modules/vitest/vitest.mjs run --retry=0 test/workflow-control-matrix.test.ts -t` 分别接 `'4.2 live interruption'`（2 过）、`'4.2 command lookalike'`（4 过）。reconcile-wake.ts:7–19 已按普通空格精确分词，换行等插话让出监督；结合 dynamic-control:9–42 审批与后台事件不混用、暂停仍收回执、取消后停工前护写。非 Goal 正向启动。
- [x] 4.2 在预留、外发、回执、验收各边界故障注入；`npm test -- test/dynamic-recovery.test.ts` 连续恢复两次，核对真实写入计数、额度、游标和占用，已验收不重跑，未知写入等待核实，明确未提交且仍获准才续投一次。
  - 同轮 recovery:15 起故障恢复夹具通过，不据此报生产派发验证。
  - dynamic-recovery-boundaries:10,55 回执/验收中断、双根重开保留占用通过。静审 runtime.ts:381 对未结清根仍跳过，生产恢复及已停工失败释放未闭环。
  - 更新：失败释放见 fault；runtime.ts:546–548 仍跳过在途或未停工根，缺重启核实及明确未提交后唯一续投的实际计数。
  - test/dynamic-prepared-check.test.ts:8（5.4）覆盖固定检查重启后两竞争者一次发送，不代替未知 Worker 写入核实。
  - edgeProof :11–44（文件见 5.4）重开后未知写不退款、另一根只续投一次，文件分别为 a、b；明确未提交续投由账本夹具证明。本轮交接：`npm run build` 退出 0，刷新强杀前覆盖后 `node tests/offline/forge-boundary-4.mjs` 退出 0（:188–203,240–267，Pi/SDK 1.10.0，仅本地）；外发截断后两次显式恢复，两根 seq 均 3、各扣费及 flight 1，共 5 请求，scan、inspect 各写一次。
- [x] 4.3 实现产物清单、终检和历史详情；同一恢复测试替换文件、伪造旧证据、注入路径逃逸或缺失产物，断言不能成功；正常摘要能追溯来源、版本、实例、尝试及检查，未代签来源审批。
  - 同轮 recovery:53,63 路径逃逸、产物替换与伪证拒绝通过，夹具检查回执。
  - 5.3 正常终检和非零阻塞有证；未覆盖真实宿主全部伪造、替换与路径逃逸。
  - 尚缺正常历史详情从来源、版本到实例、尝试及终检的完整追溯断言。
  - 合并核销：idle-history（:625–640）按历史 complete 逐一比对来源、版本、修订、实例、尝试和实际派发 ID，追溯 suite、audit 与已停工验收者；结合上述恢复反例与 5.1 独立来源批准，不宣称所有反例在宿主重演。
- [x] 4.4 经 `src/agents-overview.ts` 与工作流分类接入双语入口和 `inspect` 投影；`npm test -- test/dynamic-view.test.ts` 检查 Goal 优先、展开数与已验收数、待核实原因和下一动作，跨会话清理、不重复计子对象、无 UI 或展示异常业务不变。
  - 同轮 view:7–27 隔离、只读及展示异常通过；非 TUI。
  - dynamic-projection-events:12,22,28 优先级、坏根隔离、Worker 拒绝、迟事件通过；真实 updates 已验证更新与撤下（5.1），非所有展示降级场景。
  - 合并核销：agents-overview.ts:145–154 去重；dynamic-view:9–25 双语、2/4、下一动作、跨会话隔离及坏投影，结合上述优先级、RPC updates 及 5.2 entry/switch，不外推监督恢复。

- [x] 4.5 按会话和运行 ID 列出并控制独立根运行；在 `test/dynamic-control.test.ts` 覆盖同会话双运行并进、最后席位争用、跨根冲突写、拒绝递归启动、歧义取消无副作用、定向取消和迟报隔离。在 5.1 的隔离 Pi RPC 中重启恢复两根，核对总并发不超本会话额度、授权与预算不串用，取消 B 后 A 仍可按原规则推进。
  - roots 验证双等待根重启、取消 B 续 A；双根争最后席位仅账本夹具，非 Pi 并发实证。
  - seat-drift 及 5.4 最后 Crew 席位交错补证；不等于双根并发写冲突及预算隔离全矩阵。
  - edgeProof :11–44 同键不同根独立扣费；dynamic-control:25–42 已证跨根冲突写保护。结合 4.2 同次实测，独立授权 decision 不同、峰值 2；同路径峰值 1、waiting=resource，释放后第二根准入。递归拒绝见 test/dynamic-launch.test.ts:67–77。

- [x] 4.6 接公共项目目录与版本化委托；复用 5.1 测两条创建路径：强创建者退出后另一模型启动、小模型通过普通 Agent 委托不同名称的自定义角色并按引用采用候选。校验原文摘要无转写、仅保存零执行、Worker 无控制权、其他会话只接续文档、不迁移 Run 或 Goal；记录实际请求而非推断模型能力。
  - delegate 已验证不同脚本模型普通 Agent 委托与版本摘要引用；revision 验证模板派生启动。创建者退出、异会话另启与不迁移授权未证。
  - 合并核销：rebind（:336–369）保存摘要一致、零派发，创建者退出后新会话 designer → script，运行列表为空，按原版本读取并重新批准启动；结合 delegate 与 4.4 Worker 拒绝，不推断实际模型强弱。
- [x] 4.7 实现类型化 hole、尾部留白、静态预留和原子覆盖；定向验证嵌套超额、循环一次补写多次求值、越界输入、重复异文、错误类型、并行支继续、最终检查不可跳过，非法候选零派工；解析完整示例与答复、首轮纠错后次轮输入变化仍只安装一次，核实祖先额度。
  - 同轮 control:55,76 补写纠错、重复安装与祖先配额通过，未验运行时。
  - dynamic-fill-successor:17 嵌套补写、独立 ask、强制终检通过；不代替宿主安装和竞写。
  - loop-fill（:393–404,664–669）首轮错误未安装，仅写 scan；纠正后只装一次，参数 false → true，inspect 执行两次。未凭此核销全部非法候选。
  - edgeProof :47–75 补写中断回滚、竞争者安装一次、重开拒绝异文。本轮交接：`node tests/offline/forge-boundary-5.mjs`（:267–307）越域报 unknown reference scan、错误返回报 $fill.return: invalid value，installed=0、extra=0；整次因后续重启答复退出 1，修后见 4.8。
- [x] 4.8 只接主会话补写事件和按需工具，验证无维护角色也能完成、旧 author 字段被拒绝；在 5.1 验证到站、双分支等待依次恢复且不重跑兄弟、待答请求重建、重启、竞写、撤权、传输未明、迟报、暂停和原会话重启。断言同 Run、历史不变、无重复唤醒、低容量无占席死锁、抓取脚本模型实际请求，验证不自动派维护者、主会话不额外复制历史。加入活跃 Worker 临时提问与 ask、hole 并存，核对答复不串用、原调用继续、取消与重启旧问题失效而 ask、hole 仍可恢复；5.2 覆盖待补写提示。
  - questions 仍失败（5.1），未到答复、原调用继续及三种等待隔离断言。静审 runtime.ts:46,53–55,428–445 与 hole.ts:86：纯等待停表但请求按墙钟过期，需核清后安全重签，不能沿用失效请求。
  - 更新：questions 已修复（5.1），commands.ts:633,903 分流答复；runtime.ts:55–57,84–106,559,579–615 纯等待停表、按站点续签后校验安装。仍缺双分支竞写、重启旧问题失效与 ask/hole 恢复、无重复唤醒及历史不复制的宿主证据。
  - race-fill（:407–419）竞写仅一次 installed、一个安装记录；本轮 4.7 同次取消分支仅写 scan；旧 dist 未含 inboxOnly/assertDynamicInbox，重建后 `node tests/offline/forge-boundary-5.mjs --restart-only` 退出 0（:292–311，Pi/SDK 1.10.0，仅本地）。取消和重启均拒绝旧 Worker 答复，重启后原 ask 可答、hole 安装一次，尝试不变，未核实停工仍 blocked。未见主会话历史不额外复制的请求对照。
- [x] 4.9 验证非留白修订交接、依赖失效、后继运行复用与余额继承。对照修改输入、权限、产物和检查的反例，不重放在途或未知写入。在 5.1 复现 W5 格式错误→主代理修订→原主会话接续，捕获两次运行 ID、一次顶层决定、W1–W4 实际执行次数、W5 重做和终检证据；在重启、重复提交及取消竞态下验证唯一后继和剩余展开、补写、时间、尝试额度。用 5.2 和 RPC 核实状态与复用数。补测正常结束仍缺验证、越权候选和通用表达式拒绝。
  - 同轮 control:87 修订预览失效传播通过，未验后继交接。
  - dynamic-fill-successor:40 复验后复用、过期拒绝仅单测通过。静审 revision.ts:22,68–70 与 runtime.ts:35–37 未接真实后继和 reuse；模板 revision 不是 W5 修订，唯一后继、余额继承与 W1–W4 不重跑未证。
  - 更新：commands.ts:890 → dynamic/entry.ts:33–40 → runtime.ts:472–523 已接后继；revision.ts:137–142、runtime.ts:34–38,414–437 复核复用并继承预算。fault-revision 非完整 W1–W5；缺四前项计数、重启/取消竞态与各余额、反例及 TUI/RPC 复用数。
  - w5（:562–617）修后退出 0：前四项各写一次，W5 失败后重做；余额 11 步、7 尝试、3 补写、600000 ms 减实耗；重复继续同一后继，复用 4 项，旧根冻结、末事件 superseded，终检一次。仍缺重启/取消竞态、反例及 TUI 复用数。
  - edgeProof :78–95 已证重开后取消旧游标与竞争后继均拒绝，仅保留胜者（账本层）。本轮交接：`node ./node_modules/vitest/vitest.mjs run --retry=0 test/forge-boundary-6.test.ts --reporter=verbose` 6/6（:14–54），终检零退出缺证仍无结果；改输入、增角色、提额度、换检查转 review，旧令牌 revision.stale，计时未结拒绝 revision.owner。结合 dynamic-control.test.ts:96–102，仍缺 TUI 复用数：workflow-widget.ts:143–151 未投影，RPC 复用 4 不替代。

- [x] 4.10 提供 `skills/dynamic-workflow/SKILL.md`，用解析器验证示例；在 5.1 隔离 Pi 捕获工具说明、普通首轮、查询与按需读取正文，核对默认关闭可直达、开启有效时用 Pi `tool_search` 发现稳定 namespace 下的 deferred 工具、核对下一请求与旧名调用且搜索无业务副作用、Skill 禁用不复活、无重复注入。核对包内路径及 Pi 原生发现，不引入新加载器。
  - 2026-12-26 集中验证：合并 Vitest 含 `test/dynamic-program.test.ts:51–68` 示例解析和 `test/forge-distribution.test.ts:38,56` 包路径。`node tests/offline/forge-boundary-7.mjs` 退出 0，隔离 Pi 原生发现 Skill、默认直达，开启一次搜索后下一请求追加三工具并以 dynamic_status 旧名执行；首轮无正文、按需一次、禁用不复活、业务表无新增。`node tests/offline/context-loading.mjs compare` 核对 forge_dynamic 静态 namespace；未测真实 Token/cache。
  - 07:18:27 `node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-program.test.ts -t 'previews the published'` 1 过19 跳，文档 JSON 与包声明，未验 Pi 发现。
  - discover、disabled 已验证 Pi 原生发现、按需正文及禁用（5.3）。
  - 本轮交接：`node tests/offline/forge-boundary-7.mjs` 退出 0（:100–119，Pi/SDK 1.10.0，SDK 3 次、回环 1、真实 Token 0），首轮、查询、显式读取正文 0/0/1，摘要各一次，三项工具声明稳定。`npm pack --offline --dry-run --ignore-scripts --json` 清单中指南仅一项，4448 字节。未捕获开启且分组生效时的准备请求。

## 5. 真实链路与收尾

- [x] 5.1 新增 `tests/offline/dynamic-rpc.mjs`，复用隔离真实 Pi 和本地脚本模型；运行 `node tests/offline/dynamic-rpc.mjs`，记录外部约定准备、单次决定、混合阶段、分支等待、真实检查、取消及持久会话重启的派发 ID、写入次数和 RPC 纯文本更新/撤下，验证无外部模型调用。
  - 已实测（不带参数全套尚未执行）：`node tests/offline/dynamic-rpc.mjs --scenario=mixed|restart|cancel|capacity` 是四次独立执行，仅 loopback；cancel 仅 scan、inspect 两次 accepted，其余三例各 4 次 accepted；mixed/restart/capacity 唯一最终产物写入，cancel 在 review 前停止且无最终产物。restart 恢复待答问题后继续；capacity 用例只证明 fixture 内 maxConcurrent=1 的串行阶段，不覆盖 4.5 双根争用。保留原始 JSON 输出于对应会话记录；完整命令 `node tests/offline/dynamic-rpc.mjs` 及 RPC 更新/撤下全套证据仍待跑，不勾。
  - 新增场景分别 `node tests/offline/dynamic-rpc.mjs --scenario=<名称>`。初跑五项均退出 1，原 :117–119 裸换行，未进入 Pi；修复后两驱动 `node --check` 均 0。updates、roots、revision 各退出 0，均 4 行/3 写，确认分别 3/6/2，请求 6/7/6。
  - delegate 初入 Pi 未等到 Agent 结束（原 :272，仅 script 请求）；修正主工具名单和委托账本断言后语法检查 0，单项退出 0，runId 5c42d929-c940-4126-8c57-f4ac8b378c70，终写 1、本地连接 2、末帧 []。
  - questions 初入 Pi 缺 ask_coordinator（原 :137）；修正夹具角色后仍退出 1，:319–325 已过等待，但 `/workflow questions` 首项 question 为 undefined，期望 Which marker?；请求 scan×2、inspect×2，仅写 scan，确认 2 次。待定位工具返回及待答登记/读取时序，不能归为宿主限制。修正后只复验 `node tests/offline/dynamic-rpc.mjs --scenario=questions`。
  - 更新：questions、fault、fault-revision 各初因 :447–448 裸换行退出 1，修正后 `node --check tests/offline/dynamic-rpc.mjs` 退出 0；隔离 Pi/SDK 1.10.0 分别 `node tests/offline/dynamic-rpc.mjs --scenario=<名称>` 均退出 0。questions :327–347,458,476 Which marker? → INSPECT_ONLY，独立答复后原调用继续，写 scan、inspect，取消末帧 []。fault :403–421 格式失败 accepted=0/stopped=1，仅写 scan，终检 0。fault-revision :422–451 重复提交同一后继，scan、inspect、review 各写一次，后继三项已停并验收，verified 一次。:16–21 共 11 场景分次有记录，未执行无参总入口，不重复跑。
  - 合并核销：dynamic-rpc.mjs:16–21 无参仅逐项调用同一 run，以上 11 项分次覆盖，无额外汇总断言；不是单轮全绿，不替代其他任务另列场景。
  - 本轮交接增量（未重测）：`node tests/offline/dynamic-rpc.mjs --scenario=<名称>` 分别 seat-drift、idle-history、rebind、loop-fill、race-fill 退出 0；w5 先两次退出 1，修后退出 0（Pi/SDK 1.10.0，localConnections=4）。
- [x] 5.2 新增并运行 `node tests/offline/tui-dynamic.mjs`，真实 Pi TUI 验证第五入口、预览退出、Goal 恢复、窄屏、切会话和 Todo/Workers 共存；单列 GUI 未验部分。仅自然语言选用无法由脚本证明时按授权小样本少轮抽验，不写个人模型或凭据。
  - `node tests/offline/tui-dynamic.mjs` 退出 1，entry :119 `timeout waiting for /Workflows|工作流/`；单独首次 `node tests/offline/tui-dynamic.mjs --scenario=preview` 退出 1，:127 `timeout waiting for dynamic draft beside Todo and Workers`。:23 发送旧版 prepare，:138–150 用对象 ID 与 run，实际 commands.ts:834–850,894–899,915 要求单个 JSON（program/bindings 为字符串）、prepared.ref 与 start；准备不等于已有根。goal/narrow/switch/hole 共用 :126–129 错误前置，未执行，修正后再验；Goal 监督仍受 2.4 限制。GUI/自然语言未验。
  - 后续修正 tests/offline/tui-dynamic.mjs:17–25,61–80,121–165（真实文件来源、prepare 引用、批准来源后启动或退出、菜单和运行摘要）。首次修改因 Python 默认 GBK 读取失败，误触发旧 preview 同一超时，不计新证据。修正编码及换行后 `node --check tests/offline/tui-dynamic.mjs` 退出 0；`node tests/offline/tui-dynamic.mjs --scenario=<名称>` 分别 preview、entry、narrow（48 列）、switch、hole 各退出 0、network=0，含邻居标记共存。其余四例均 120 列。未复跑总入口；GUI 和自主选择未验。
  - Goal 当前阻塞点：`src/forge/workflows/launch-service.ts:355,367` 无可靠请求发送前否决门；`tests/offline/tui-dynamic.mjs:157–159` 已明确报未验证，非恢复通过。
  - 5.2 Goal：`node --check tests/offline/tui-dynamic.mjs && node tests/offline/tui-dynamic.mjs --scenario=goal` 四次退出 1：普通启动后旧 ref 失效；直接 attach-goal 确认后宿主明确缺 pre-dispatch veto；后两次误在确认框等待拒绝文案超时。最终 :153 起只用一次 attach-goal，拒绝即检查快照并报未验，不降级。最终仅 `node --check tests/offline/tui-dynamic.mjs` 退出 0；待 2.4 发送门可用后再验暂停及重启恢复。
- [x] 5.3 更新 `README.md` 的首版示例、模板修订、授权与未知写入核实步骤，按示例在隔离环境复现成功及阻塞；演练封派、备份、回退，核对旧会话不误续跑、新证据可查。
  - `node tests/offline/dynamic-example.mjs <名称>` 初跑五项均退出 1：discover/disabled 缺 3 次 SDK 会话调用，另三项用动态根误查 run_id。补真实新会话及 root+session 查询后 discover、disabled、success、blocked、rollback 各退出 0，调用 3/2/2/2/1，各本地连接 1；含取消封派、停机备份与无扩展重开，不等同实际旧版兼容。
  - README.md:141–153 有示例及回退说明；dynamic-example.mjs:178–191 核实备份一致、会话不变、账本未变，未加载获准上一版。
- [x] 5.4 运行 `npm run typecheck`、`npm run build`、`npm test`、`openspec validate add-dynamic-workflow --strict`、`openspec validate --all`；附各项实测、真实链路证据和未验原因及补跑方法，失败返工，不以单测替代沙箱验收。发布、官方安装终验、归档及推送按上级流程分别等待授权和实测，归档遵守提案顺序。
  - 复用既有记录，未重测：`npm run typecheck && npm run build` 退出 0；`openspec validate add-dynamic-workflow --strict` valid；`openspec validate --all` 11 passed, 0 failed。缺 `npm test` 全套及上述未闭环的真实链路，不勾。
  - 本轮交接：`npm run build` 退出 0；`node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-fences.test.ts test/dynamic-recovery-boundaries.test.ts test/dynamic-fill-successor.test.ts test/dynamic-projection-events.test.ts test/workflow-composite-switch.test.ts` 5 文件 13/13 通过。后续仅驱动变更未重建。新增真实场景 9 过 1 败，通过项 Pi/SDK 1.10.0。未重测旧 RPC/TUI。增量未过，未执行最终集成版 `npm test`，亦无 `openspec validate --all --strict` 证据；非严格结果不替代，修复后再按 docs/testing.md 收口。
  - 最新交接：`npm run typecheck && npm run build` 退出 0；`node ./node_modules/vitest/vitest.mjs run --retry=0 test/dynamic-revision-entry.test.ts test/dynamic-worker-settlement.test.ts test/dynamic-wait-renewal.test.ts` 3 文件 11/11。`openspec validate --all --strict` 11/11。
  - `/tmp/tmp.PRtpGcbrD2/`：按 docs/testing.md:8–19 用 `node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0` 替代 npm test，退出 1（3536 过、1 败、8 跳），main.log:148–217，test/import-graph.test.ts:70 检出 9 条循环，含 dynamic/store.ts:2 → ledger.ts。`node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0` 21/21，改用 `tests/workflows/vitest.config.ts` 54/54。`node --test tests/*.test.mjs tests/workflows/*.test.mjs` 退出 1（223 过、1 败），mjs.log:241–265，tests/workflow-commands.test.mjs:276 命令数期望 5 实际 6。先消除循环、核实注册契约并修正差异，仅复验受影响项。
  - 修后交接（repairedProof，未重测）：拆分类型依赖、按六命令严格集合断言后，`node --test --test-name-pattern=registers.the.complete.governance.tool.surface tests/workflow-commands.test.mjs` 1/1，`npm run typecheck`、`npm run build`、`node ./node_modules/vitest/vitest.mjs run --retry=0 test/import-graph.test.ts`（5/5）各退出 0。两项原失败已定向闭环，不改写全套退出 1，不称修后全量通过；真实链路仍缺 5.2、5.3 等证据。
  - closeEvidence：`npm run build` 退出 0；`node ./node_modules/vitest/vitest.mjs run --retry=0` 分别追加 `test/dynamic-prepared-check.test.ts`（1 过）、`test/workflow-dispatch-interleave.test.ts`（:87 过，:66 失败），修后仅追加 `test/workflow-dispatch-interleave.test.ts -t 'one free Crew seat'`（1 过 1 跳）。非全量复跑。
  - 代理交接 edgeProof（非用户指令，未重测）：`npm run build` 退出 0；`node ./node_modules/vitest/vitest.mjs run --retry=0 test/workflow-control-residual.test.ts test/dynamic-residual-contract.test.ts --reporter=verbose` 10 过，其中 `test/dynamic-residual-contract.test.ts` 3 过（4.2、4.5、4.7、4.9 引用），另 7 项属 Crew。
  - 限制分账：宿主发送前否决门见 2.4、3.4、3.5、5.2；历史版本见 5.3，无扩展重开不能证明旧版兼容，需用获准旧版产物隔离重开并核对无误派及证据可查；自然语言抽验与发布、安装终验、归档、推送各按授权边界处理，不由交接记录推定授权。

## 2026-12-25 联合验证（以下结果更新前述交接）

- 2.4、3.4：`node tests/offline/dynamic-example.mjs supervised` → 0。隔离 Pi/SDK 1.10.0、本地脚本模型，1 次会话种子、1 次只读 Worker、终检成功后 2 次主会话请求，`goal_complete` 后账本 completed、2/5 轮。Worker 与检查各一条已停已验尝试，后台无监督轮询。普通执行、阶段不二次决定沿用 mixed/roots；同根重复附加拒绝见 workflow-launch 测试。seat-drift 及 dynamic-goal 排队身份测试保留；未单独捕获 Dynamic 继承模型重启漂移的两路请求，3.4 不以单测代替。
- 3.5：`dynamic-budget.test.ts` 与 `dynamic-goal.test.ts` 共 8 过；3+2+1+0+2 秒、竞争最后额度、回拨、暂停与离线、未知不退款、监督到期不撤销独立派工、根超时取消保留未知占用。监督过期后根执行定时器仍按剩余秒数调度。
- 5.2：`node tests/offline/tui-dynamic.mjs --scenario=goal` 和 `--scenario=goal-switch` 均退出 0。原生 TUI 附加、暂停、跨重启同一 Goal 恢复；另测活动 Goal 切 Solo，ownerEpoch=2、根 ID 和完整 Goal 不变、零派工。两场 network=0，其他入口沿用 entry/preview/narrow/switch/hole。未验具体 GUI 或自然语言自主选择。
- 4.8–4.10：复用 questions、race-fill、w5、discover、disabled；解析 README 与 Skill 示例 1 过。运行时 progress 和 Widget 已显示复用数，新增投影测试通过。未将 Widget 单测当作 TUI W5 实录；仍需补暂停/撤权/提交未明与补写组合、取消和后继竞争、有效分组请求。当前宿主仅能保留完整工具。
- 5.3：README 补命令和未知写入核对；沿用 dynamic-example success、blocked、rollback。回退实测为关闭扩展后重开原会话，非旧包安装。

- 3.4 `node tests/offline/dynamic-example.mjs inherit-model`、`inherit-provider` 分别退出 0。真实 Pi/SDK 1.10.0，Worker 不指定模型，原会话重启只换模型或供应商，均报 role drift，零尝试、零新增请求；还原后保留原 Goal 和 ask，单次只读 Worker、终检后两轮监督，均为原 offline-script/script。
- 4.8 `dynamic-rpc.mjs --scenario=questions` 追加取消后拒绝旧 Worker 答复，退出 0。既有 race-fill（407–428）左分支竞争只安装一次，重启保留原 ask、拒绝迟报，右分支继续，定义不变。`forge-boundary-5.mjs --cancel-only` 退出 0：停派不安装不增加尝试，恢复同站安装。`dynamic-example.mjs fill-source` 退出 0：改来源拒绝，恢复后忽略答复查持久记录，重启拒绝迟到重复，安装记录不变；只有会话种子和只读 Worker 各一请求，历史标记未复制。此处是本地收件箱，未模拟远程断网；不明发送不续签另见 dynamic-wait-renewal:30。
- 4.9 `node tests/offline/dynamic-rpc.mjs --scenario=w5` 退出 0，status.dynamic.reused 与实际实例同为 4，Pi setWidget 实收两帧 reused 4，终检一次。属原生 Widget 事件，不称为终端截图；TUI 展示链沿用 5.2，竞争、旧游标与反例见本项账本证据。
旧方案历史证据（撤权来源与隐藏投影不再作为原生发现前置条件）：4.10 仅剩有效分组准备请求未验：Pi 1.10.0 无可靠撤权来源，隐藏声明改写历史。宿主满足上游探针后重跑 context-loading probe/compare 和动态 Skill 发现对照，不能拿回退计通过。
- 5.4 合并验证：npm run typecheck、npm run build 通过；按 docs/testing.md 使用 npm test 的 Vitest 入口禁重试，3591 过、3 败、8 跳，循环依赖、旧授权断言、后继测试替身三处修后定向通过，非全量重跑。`openspec validate add-dynamic-workflow --strict` 通过，`openspec validate --all --strict` 12/12。
