# 测试：默认离线，按需使用真实模型

- 状态、预算、并发和异常路径优先用确定性测试、可控时钟和故障注入，不做长时间等待。
- 验证派工、会话恢复、RPC 或 TUI 时，优先用本地脚本模型驱动隔离的真实 Pi，保留真实调度、存储和权限检查。常规测试不调用外部模型。
- 只有自然语言理解、自主选用工具等脚本无法证明的行为，才用小样本、少轮次的真实模型抽验。不得把个人模型名、私有端点或凭据写进仓库。
- 开发时定向回归，共用逻辑不做跨模式全排列；交付前保留必要的全量检查和真实链路验收。分别报告脚本验证、真实模型表现和用户体验，不能互相替代。

## 无重试验收

Windows 主套件默认同时运行两个测试文件，避免 Git、npm、SQLite 和磁盘基准相互争抢资源。用例内部并发、超时和性能阈值不变。需要单独诊断资源竞争时可传 `--maxWorkers` 并注明并发数。

`npm test` 默认重试两次，不覆盖全部独立套件。先构建，再从仓库根运行：

```bash
node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0
node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0
node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0
node --test tests/*.test.mjs
```

按变更补跑 `tests/offline/` 对应场景，分别记录退出码。隔离用户目录、Pi 配置、测试数据和安装产物，不另建源码树，禁用真实凭据及外部请求，核对实际加载路径与版本；不连接生产服务。

## Pi 上下文加载场景

对 `optimize-harness-context-loading`，从仓库根运行已存在的隔离真实 Pi 驱动：

```bash
node tests/offline/context-loading.mjs baseline
node tests/offline/context-loading.mjs probe
node tests/offline/context-loading.mjs compare
node tests/offline/context-loading.mjs recovery
node tests/offline/context-loading.mjs worker
```

`baseline` 是产品改动前的受保护快照入口；改动后不要重录或覆盖历史基线，使用 `compare` 报告差异。`probe` 核对 Pi 原生 deferred、稳定 namespace 和 `tool_search`，不以证明撤权来源或缓存永不失效为前置。`compare` 分开报告关闭、开启有效及搜索不可用回退；有效态须核对实际搜索结果、下一请求声明、旧名调用和副作用，回退不计开启通过。离线最长公共字节前缀、首差与额外往返不是供应商缓存命中或真实 Token。`recovery` 和 `worker` 另验偏好恢复、显式禁用、撤权及 Worker 隔离，不替代发现实测。记录各场景退出码、Pi/SDK 版本、网络事件及真实 Token 是否测量。此变更的真实宿主是 Pi；不要用 OpenCode `serve` 夹具代替 Pi 装载路径。

## 按改动选最短的有效验证

- 文档：检查新链接、索引和相互矛盾的旧约定；涉及规格时运行 `openspec validate --all --strict`。README、命令帮助、界面待办和本文件要分别准确说明三类裸命令查状态、`/<type> <request>` 与手敲 `new` 发起、旧 `begin` / `prepare` 兼容、三种独立对话偏好、Dynamic 已有方案编辑需明确选择版本，以及 GUI 图片附件限制。这不证明功能已交付。
- 命令和界面：从真实空会话逐一打开三类裸命令与 `/agents` 分类，确认无创建行、表单或聊天框写入，退出后普通消息仍是普通聊天；分别验证简写与 `new` 原文、候选选择与取消、旧动作及错误不误转发、Dynamic 修改针对明确选定版本。
- 对话偏好：逐类验证默认允许、仅命令发起、恢复默认及跨会话 / 项目；确认只拦对应类型的顶层新建，不拦其它类型、已有方案、普通 Agent 协作、Plan、Goal 或 Dynamic 内部 Crew / Swarm 阶段。
- 图片与客户端：分开记录 TUI、标准 RPC、Pi Web 与 FrostPi 的客户端版本和可见证据。比较普通图文输入、命令内文本 / 路径、独立图片附件在处理器实际收到的内容；不得以 GUI 可粘贴图片推断命令已收到附件或模型已理解图片，也不得以 RPC 通过替代具体 GUI 验证。
- 代码：用能复现问题的最小用例起步；交付前运行 `npm run typecheck`、`npm run build`、`npm test` 和该变更要求的真实链路。宿主行为不能仅靠 mock 断言。
- 模型行为：脚本模型能证明请求内容、工具调用、结果投递和执行次数，不能证明模型会自主选对策略。真实抽验须有相应授权，报告样本边界。
- 证据写回对应任务：入口、关键观测、结果和未验原因。遇到同一安全拒绝不改写重试、不换模型绕过。遵循工作区验收和探针归档规则。
