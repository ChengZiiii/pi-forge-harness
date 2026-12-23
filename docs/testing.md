# 测试：默认离线，按需使用真实模型

- 状态、预算、并发和异常路径优先用确定性测试、可控时钟和故障注入，不做长时间等待。
- 验证派工、会话恢复、RPC 或 TUI 时，优先用本地脚本模型驱动隔离的真实 Pi，保留真实调度、存储和权限检查。常规测试不调用外部模型。
- 只有自然语言理解、自主选用工具等脚本无法证明的行为，才用小样本、少轮次的真实模型抽验。不得把个人模型名、私有端点或凭据写进仓库。
- 开发时定向回归，共用逻辑不做跨模式全排列；交付前保留必要的全量检查和真实链路验收。分别报告脚本验证、真实模型表现和用户体验，不能互相替代。

## 无重试验收

`npm test` 默认重试两次，不覆盖全部独立套件。先构建，再从仓库根运行：

```bash
node --max-old-space-size=4096 ./node_modules/vitest/vitest.mjs run --retry=0
node ./node_modules/vitest/vitest.mjs run --config tests/forge-tools-vitest.config.ts --retry=0
node ./node_modules/vitest/vitest.mjs run --config tests/workflows/vitest.config.ts --retry=0
node --test tests/*.test.mjs
```

按变更补跑 `tests/offline/` 对应场景，分别记录退出码。隔离用户目录、Pi 配置、测试数据和安装产物，不另建源码树，禁用真实凭据及外部请求，核对实际加载路径与版本；不连接生产服务。

## 按改动选最短的有效验证

- 文档：检查新链接、索引和相互矛盾的旧约定；涉及规格时运行 `openspec validate --all --strict`。这不证明功能已交付。
- 代码：用能复现问题的最小用例起步；交付前运行 `npm run typecheck`、`npm run build`、`npm test` 和该变更要求的真实链路。宿主行为不能仅靠 mock 断言。
- 模型行为：脚本模型能证明请求内容、工具调用、结果投递和执行次数，不能证明模型会自主选对策略。真实抽验须有相应授权，报告样本边界。
- 证据写回对应任务：入口、关键观测、结果和未验原因。遇到同一安全拒绝不改写重试、不换模型绕过。遵循工作区验收和探针归档规则。
