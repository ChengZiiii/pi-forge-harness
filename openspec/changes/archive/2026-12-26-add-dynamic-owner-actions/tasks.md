> 本轮按工作流同构建报告核销，未另跑测试。RPC 指 `node tests/offline/dynamic-rpc.mjs --scenario=<场景>`，TUI 对应 `tui-dynamic.mjs`，案例对应 `dynamic-example.mjs <场景>`。仅引用报告列明的退出 0 场景；主 Vitest / Node 首轮有失败，修后仅定向回归，非二次全绿。脚本模型不证明自主判断，未验 Pi Web。

## 1. 现有控制与模型入口

- [x] 1.1 在隔离 Pi 复现命令和模型入口的差别，记录普通运行、Goal 及 Worker 阻塞问题各自的请求来源、答复路径、用户决定和实际唤醒条件。
  - 核对：RPC owner 关闭自动唤醒时 0 主动轮；owner-wake 一次技术跟进，owner-goal 待办及终态各一次。questions 用 /workflow answer 只恢复 Worker；用户选择拒代答。tests/offline/dynamic-rpc.mjs:282,531–557,748–758；dynamic-owner.mjs:54–64。
- [x] 1.2 复用现有运行投影，为 dynamic_status 增加最小待办、请求类型、必要引用、剩余额度及下一动作；验证并发 Worker 问题、ask、hole 不混淆，状态查询不消费轮次。
  - 核对：src/forge/workflows/dynamic/owner.ts:24–44、commands.ts:940 只读合并；RPC questions 三类并存且 ID 分离，owner 读取 bool 与 fills，错误提交后待办不变（tests/offline/dynamic-owner.mjs:10–15,54–69）。
- [x] 1.3 增加主代理 dynamic_respond 的 answer、fill，沿用原校验及独立 Worker 问答通道；测试正确请求单次推进、错误类型可纠正、普通消息不解锁、用户专属决定不被代签。
  - RPC owner 和 questions 通过；`tests/offline/dynamic-owner.mjs:53–69` 错类型、错 ID、用户决定被拒、正确答复和补写各一次；`test/worker-question.test.ts:179–187` 普通进度消息后仍有两条待答，仅精确答复恢复一条。
- [x] 1.4 用 dynamic_prepare 的 predecessor 差异和同一候选接通 continue；以四项通过、第五项失效验证只重做受影响部分，拒绝错摘要，保留预算和前后继关系。
  - 核对：工作流回执 RPC w5 exit 0；tests/offline/dynamic-rpc.mjs:645–694 验证四项复用、错摘要及后继执行。

## 2. 通知、隔离和恢复

- [x] 2.1 复用原生跟进与已有监督资格，对请求和尝试幂等消费；在忙碌、用户介入、重启、回执丢失和并发答复下核实不重复唤醒、安装或派工，独立分支仍能推进。
  - RPC owner-wake、owner-goal、restart、race-fill 通过，竞争补写只安装一次。隔离 dist watchOwnerRequests + SQLite 注入忙碌、用户介入、会话错位均无跟进；sendMessage 丢回执后关闭重开 SQLite 并再次刷新，triggerTurn 序列 [true,false]，无第二次模型唤醒。
- [x] 2.2 对照工具直达、原生搜索、禁用、受限模式、Worker 和非所属会话；核实原有入口不退化、无间接提权，取消或撤权后迟到提交无效，记录请求声明字节增量。
  - 隔离 dist 注册真实 dynamic_respond，错会话、Worker、Plan 模式、撤权均拒绝且答复计数 0，恢复后有效答复 1 次。RPC cancel、race-fill、owner 及 discover-search、disabled-search 与显式禁用断言通过。baseline / discover 首轮工具声明 35,173 → 36,178 B（+1,005 B，为整批净变化）。

## 3. 真实宿主回归

- [x] 3.1 扩展 dynamic-rpc、dynamic-example 与 TUI 定向场景，用隔离真实 Pi、脚本模型实际工具调用和 SQLite 对照普通及 Goal 两条链路；核实技术答复、补写、修订无重复确认，原命令仍可用。同步参数说明，运行类型检查、相关测试与本变更严格校验。
  - 核对：工作流回执 RPC owner、owner-goal、questions、fault-revision、w5，案例 migration、migration-revision 与 TUI hole/goal 均 exit 0；类型检查和本变更严格校验通过。确认数和账本断言见 tests/offline/dynamic-rpc.mjs:748–758,788、dynamic-migration.mjs:107–128；参数见 skills/dynamic-workflow/SKILL.md:39。
