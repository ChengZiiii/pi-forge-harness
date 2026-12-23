## 1. 先探针和同版基线

- [ ] 1.1 获准开工后核对 `package.json`、在研接口与 `openspec validate --all`；在 `tests/offline/context-loading.mjs` 新建隔离真实 Pi 驱动，复用 `rpc-harness.mjs` 和网络防护。产品改动前运行 `node tests/offline/context-loading.mjs baseline`，留存版本、固定输入、有效角色、工具顺序、系统与声明字节、19 个 Plan 及其余旧名参数快照；确认零外网、零个人配置写入。
- [ ] 1.2 仅为可选模式在同驱动运行 `node tests/offline/context-loading.mjs probe`，验证 Pi 激活时点、待接入 MCP、外部重复禁用、显式排除与历史前缀；必要时再探测 hiddenDeclarations。只选一种能证明不扩权、不重写既有声明的方案。无安全路径时单列证据、未通过项和补跑条件，不阻塞默认精简与下游直达，不以回退或模拟代替生效。

## 2. 默认直达与可选准备

- [ ] 2.1 在 `src/forge/context-loading/` 建立显式四组清单、输入校验与 `prepareGroups` 结果类型；新增 `test/context-loading.test.ts`，对照 `src/forge/workflows/commands.ts` 证明 19/9/2/4 个名称无遗漏或重复，空、未知、超长、额外参数整批零更新。
- [ ] 2.2 实现关闭态只读查询与开启态经探针确认的单一适配器。运行 `npm test -- test/context-loading.test.ts`，关闭零激活，开启多组一次、重复零写、部分拒绝有原因、并发不丢组、第三方顺序不变，来源不明不补开，失效保守回退。
- [ ] 2.3 复用全局设置与 `/agents` 双语菜单，测试缺键、非法值、项目冒用、保存失败、显式开关、重启及会话快照。验证两态均不改 Pi 搜索、宿主配置和 Skill 目录，热重载与撤权不补开，展示实际生效或回退原因。

## 3. 入口和说明

- [ ] 3.1 仅在开启且有效时提供 `forge_prepare`。覆盖关闭直调、开启组合、规划中、损坏模式、冒用与间接调用，`tests/workflow-commands.test.mjs` 保留旧工具契约；准备不批准、不切模式、不派工，不扩大 Plan 放行表。
- [ ] 3.2 在 `src/forge/workflows/commands.ts` 四条命令接入同一准备入口。测试有效斜杠零额外模型轮、业务只处理一次、拒绝与取消不绕过原检查；引用文本、子代理消息与工具结果不触发。对照基线逐项核对旧名、参数和处理器，并覆盖草稿、审批拒绝和停止。
- [ ] 3.3 精简 `src/tools/agent.ts`、`src/tools/todo.ts`、`src/forge/desktop/index.ts` 及共享说明，不改参数结构。执行 `npm test -- test/agent-catalog.test.ts test/context-loading.test.ts`，验证双处有效角色目录、Todo 动作与限制、消息及结果常驻、桌面全局关闭/环境禁用零探测、开启仍需 Skill 与原授权。

- [ ] 3.4 精简工作流重复教程，保留发现提示与现有帮助。对两态捕获普通首轮、含失败历史的无关请求和按需准备请求，核实不注入完整语法、旧历史或修订教程，不额外唤醒；不改造 Pi Skill。

## 4. 跨层验收与交接

- [ ] 4.1 运行 `node tests/offline/context-loading.mjs compare`，对照同版基线、关闭、开启有效及回退。关闭态首轮合计字节严格下降且工具不减、零准备往返；开启态实测组合、重复、追加与撤权。记录系统和工具字节、既有历史前缀首差、顺序及额外轮次。回退与未验单列，不折算 Token 或缓存命中。
- [ ] 4.2 运行 `node tests/offline/context-loading.mjs recovery`，隔离真实 Pi TUI 与 RPC 测设置切换、当前不热切、新建与重启恢复、旧全量历史、压缩、切树、斜杠和卸载；核实写入仅限隔离 Forge 设置，原生搜索开和关都不被改变。
- [ ] 4.3 完成 `node tests/offline/context-loading.mjs worker`，经 `src/agent-runner.ts` 真派工核对 reader 仅 read、显式白名单和禁止项、允许桌面席位及受限席位；准备前后对比直接与间接可调用面、工具结果和副作用计数，不继承主会话临时集合。
- [ ] 4.4 更新 `README.md` 说明组合示例、旧名、受限原因、回退及卸载历史边界。执行 `npm run typecheck`、`npm run build`、`npm test`、`node tests/offline/run.mjs`、`openspec validate optimize-harness-context-loading --strict`、`openspec validate --all`；按阶段沙箱门禁留实测和缺口，失败返工。仅自然语言自主选择仍需证据时小样本真模型抽验，分列脚本、实测和未测，不写个人模型信息。
- [ ] 4.5 汇总默认收益、可选模式实际支持范围和 `prepareGroups` 两态调用示例；不能安全启用时不勾通过对应实装项，单列恢复条件，交接已验证的默认兼容接口。一次性探针按闭环归档；发布、安装终验、推送和变更归档均遵守上级授权。
