## 1. 类型与 v1 静态限界

- [x] 1.1 在 `src/forge/workflows/dynamic/data.ts` 与 `program.ts` 追加有限枚举本地算子的类型与严格字段白名单，保持 `v:1` 旧程序不变并把新步骤计入既有 steps/attempts/seconds 上界；以 `npm run typecheck` 与 `npm test -- test/dynamic-program.test.ts`（含旧程序预览一致、未知算子/字段/超限整批拒绝用例）通过为完成依据

## 2. 只读文件与 Git 事实

- [x] 2.1 实现项目根信任与模块白名单内的只读路径定位，落地 `local.read`、`local.glob`、`local.grep`、`git.status`、`git.diff`、`git.changedFiles`、`git.log` 的确定性有界求值；以 `npm test -- test/dynamic-contract.test.ts test/dynamic-fences.test.ts`（含绝对路径/符号链接越界、固定参数、条数与字节上限、结果排序用例）通过为完成依据

## 3. 有限枚举结构化数据算子

- [x] 3.1 落地 `local.select`、`local.sort`、`local.unique`、`local.stats`，仅支持固定字段路径、相等/数值比较、固定聚合与确定性并列次序，输出仍受声明 `ValueType` 与 `parseResult` 约束；以 `npm test -- test/dynamic-engine.test.ts`（含类型不合、表达式/自定义比较器拒绝、并列次序与截断用例）通过为完成依据

## 4. 冻结检查器结果与退出码分支

- [x] 4.1 以 `local.checkResult` 复用 `bindings.checks` 冻结快照和 receipt 证据，投影 `{ok, exit}` 并扩展引擎 `handled` 判定，使显式 `if`/`until` 可按退出码比较后的布尔值分支，核对一次检查只执行一次、整数不作布尔值；以 `npm test -- test/dynamic-check.test.ts test/dynamic-prepared-check.test.ts test/dynamic-engine.test.ts`（含未处理非零退出、定义漂移、终止未知均阻断用例）通过为完成依据

## 5. 权限、预算与恢复沿用

- [x] 5.1 将本地步骤接入既有权限门、预算与事件证据链，在纯引擎外采集只读事实，不新增审批或派工席位；以 `npm test -- test/dynamic-budget.test.ts test/dynamic-recovery.test.ts test/dynamic-recovery-boundaries.test.ts`（含撤权、预算耗尽、中断重复恢复不重放读取用例）通过为完成依据

## 6. 无派工片段试算与紧凑投影

- [x] 6.1 提供 dynamic_eval 与 /dynamic eval 的决定前只读试算入口，核对直达、搜索、禁用及声明增量与有界摘要/截断标记，确保不派工、不跑检查或任意外部命令，验证固定 Git 查询不写索引、不写账本、不请求模型；以 `npm test -- test/dynamic-program.test.ts test/dynamic-view.test.ts` 与 扩展并执行 `node tests/offline/dynamic-rpc.mjs --scenario=local-steps`（隔离真实 Pi、临时 Git 数据、SQLite；核对试算零运行/零派工及正式执行结果）通过为完成依据

## 7. 指南与受影响依赖定向重验

- [x] 7.1 更新 `skills/dynamic-workflow/SKILL.md` 的新算子与试算示例，复用前述同构建证据；扩展并执行 `node tests/offline/tui-dynamic.mjs --scenario=local-steps` 对照实际试算与正式检查分支，运行 `openspec validate add-dynamic-local-steps --strict`


实施留痕：
- Windows Node `spawnSync` 探针：固定 `git --no-optional-locks -c core.fsmonitor=false diff --no-ext-diff --no-textconv --name-only -z --` 限 50 字节时 status=null / ENOBUFS / stdout.length=0；按截断而非完整空列表处理。隔离 Git 配置及禁用 hooks 后 `rev-parse --show-toplevel` 返回当前项目，过滤器查询 exit=1，literal AGENTS.md 的 diff exit=0 返回 NUL 分隔路径。
- `dynamic/data.ts`、`program.ts`、`local.ts`、`local-read.ts`：模块字段 module；read 使用 path/bytes/lines；glob/grep 使用 pattern/max，字面子串；Git 使用 module/max，diff 为 numstat、changedFiles 为工作树相对索引；列表采集结果为 items/truncated。结构化步骤 over/field（空串表示标量自身），select compare=eq|lt|le|gt|ge 和 value，sort order=asc|desc，stats aggregate=count|sum|min|max。每个步骤计一次尝试，秒数沿用根时钟。
- `dynamic/engine.ts`、`runtime.ts`、`eval.ts`：checkResult.ref 指向同块紧邻 check 节点 id，试算改用 int 输入 id；试算 draft 是 {program,bindings} 两段 JSON 字符串，program.final=[]。正式步骤先按实例扣费再采集，已记录结果走 accepted 快照，未结清的重复 prepare 拒绝重读。`test/dynamic-local-steps.test.ts` 与 `tests/offline/dynamic-local-steps.mjs` 提供定向用例和两端场景。

本轮核销依据：工作流同构建报告（非本次重跑）。typecheck、构建修后通过；主 Vitest 首轮失败，按失败文件定向修复回归，含 `test/dynamic-local-steps.test.ts`，最后单跑 context-loading 11/11。下列原定测试文件按首轮非失败文件与定向回归合看，不表示逐条另跑 npm test 或全量复绿。源码短名相对 `src/forge/workflows/dynamic/`，单测行号相对 `test/dynamic-local-steps.test.ts`。

- 1.1 `data.ts:13–30`、`program.ts:177–194`；`test/dynamic-program.test.ts:51–80` 旧示例预览，单测 45–56 拒未知算子、字段和超额，读取加最终检查为 2 步、2 次尝试。
- 2.1 `local-read.ts:80–96` 固定参数、禁可选锁与过滤器；单测 47–49、59–71 拒绝绝对路径、额外 Git 参数和链接越界，首项 docs/a.txt，内容及列表标截断。宿主实跑 changedFiles，不推及其余 Git 子命令。
- 3.1 `local.ts:37–59`、`engine.ts:104`；单测 65–84 覆盖输入截断、稳定同值排序、去重、求和 5 和筛选，拒表达式与比较器；结构化列表超界拒绝，不静默截短。
- 4.1 `engine.ts:81–85,217–240` 识别 if/until；单测 55、87–98 拒整数条件及未处理退出，`test/dynamic-check.test.ts:34–59` 拦定义漂移、超时与假凭据。下述宿主只实跑 if 分支。
- 5.1 `test/dynamic-store.test.ts` portable7 通过：真实 SQLite 在 local-prepare 后重开两次，同键提交均返回 false，reducer 未重进，seq=2 且仅一笔扣费；预算耗尽拒绝新增预扣、撤销 read 的试算未调用 evaluateLocal。正式路径 `runtime.ts:475–490` 在预扣失败时不进入采集；真实 RPC/TUI local-steps 验证正常路径。此处是检查点注入而非强杀进程。
- 6.1 工作流 `node tests/offline/dynamic-rpc.mjs --scenario=local-steps`、原生发现均 exit 0。`tests/offline/dynamic-local-steps.mjs:47–93` 试算无运行、零尝试，索引不变、请求为空；正式退出 [7,0]、分支文件 once、扣费 7。`tests/offline/forge-boundary-7.mjs:14–18,52–54,138–165` 直达、搜索增量、禁指南仍可试算且零落账；工具显式禁用仅由 `test/context-loading.test.ts:85–88` 核对注册保留，不等同禁指南。
- 7.1 `skills/dynamic-workflow/SKILL.md:29,41` 有示例；工作流 `node tests/offline/tui-dynamic.mjs --scenario=local-steps` exit 0，`tests/offline/dynamic-local-steps.mjs:96–108` 可见 LOCAL_SAMPLE_CHANGED，审批前后无运行，正式共用上述完成断言。工作流补充回执：八项分别严格校验 exit 0，包含 `Change 'add-dynamic-local-steps' is valid`；本次未重跑。
