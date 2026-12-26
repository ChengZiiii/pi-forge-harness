## 1. 指导与示例

- [x] 1.1 对照当前 Skill、实际工具 schema 和分发清单，采集普通问答、发现与读取时的原始请求字节基线，标出已存在的策略与三个受测示例，避免重复建设。
  - `tests/offline/dynamic-example.mjs baseline` 载入经 SHA-256 核实的原 0.8.0 分发包，discover 载入本批隔离包。真实 Pi 本地请求依次为：普通问答 40,596 → 41,647 B，未打开指南的第二轮 40,751 → 41,802 B，显式加载 Skill 后 45,694 → 53,633 B；新版再读四模块参考后 60,741 B。实测请求体字节，非 Token 或缓存命中。旧版已有 v1、留白和修订及三个示例，保留在原生 Skill。
- [x] 1.2 完善同名 Skill 的最小选择指导与按需参考链接，对照单点查询、明确要求 Dynamic 和共享文件分工，核实没有常驻长案例、自动加审查或强制监督。
  - `skills/dynamic-workflow/SKILL.md:14–16,27,35–37` 与 `test/dynamic-guide.test.ts:10–13`；工作流报告相关定向 Vitest 通过。
- [x] 1.3 补可运行的四模块流水线案例、冻结绑定和预期回执；以现有解析器和隔离驱动验证快项先行、单一写入、有限返工、有效证据复用、共享检查一次及单份交付。
  - 工作流报告 modules 退出 0；`tests/offline/dynamic-modules.mjs:24–28,41,72–75` 以任务和写入清单约束快项先行、仅 repair 重做及单报告，未失效任务未重复派工；`tests/offline/dynamic-example.mjs:299–303` 核验回执。
- [x] 1.4 在主代理工具合入后补调查迁移案例，按真实参数演示 Worker 问题、ask、hole、修订和接续；核实示例与工具 schema 匹配、预览不启动、调查结果不重复派工。
  - 工作流报告 migration、migration-revision 退出 0；`tests/offline/dynamic-migration.mjs:69–71,96–128` 核预览、问答、补写、接续与调查次数。

## 2. 加载与分发

- [x] 2.1 扩展 test/dynamic-program.test.ts 与现有分发检查，逐段解析正文和按需案例，验证打包产物包含被链接文件、示例类型及静态预算正确，未交付能力不列入可用操作。
  - `test/dynamic-program.test.ts:59–65`、`test/dynamic-guide.test.ts:12–40` 覆盖正文、链接、类型和预算；工作流报告相关定向 Vitest 与离线打包解包、指向包目录的指南发现通过。
- [x] 2.2 在同一隔离构建运行真实 Pi 的 forge-boundary-7、dynamic-example 定向场景与新增案例；对照禁用、直达、搜索、按需读取和多次状态查询，核实只发现一份指南、正文不重复注入。记录字节与派工次数，不推断模型质量或缓存命中；执行本变更严格校验。
  - 工作流报告隔离包 discover、success、disabled、discover-search、disabled-search、modules、migration 及 migration-revision 通过，严格校验退出 0；`tests/offline/dynamic-example.mjs:50–72,174–182,303,326–327` 核正文出现次数并记录请求字节和调用次数。回执给出 success 请求 5368、1415 字节、SDK 调用 3 次；脚本模型不证明模型质量或缓存命中。

### 验证范围

工作流提供的回执称初构建和 typecheck 修后通过、最新源码编译通过。主 Vitest（直接运行、`--retry=0`）和 Node 原全量首轮有失败，修后仅定向失败文件，不称第二次全量通过；本次仅整理回执，未重跑。归档前置不在本次授权内。
