## 1. 宿主链路取证

- [x] 1.1 在隔离环境用真实 Pi CLI 和可用的 Pi Web 客户端分别追踪 `/agents` → 运行管理的实际渲染与交互链路（TUI custom overlay 与 RPC 标准帧分别取证，判定 Pi Web 观察对应的可复用路径与 `ctx.ui.custom` 是否可转发），复用现有驱动并记录客户端实际调用或渲染证据，单独的 CLI 帧不能证明 Pi Web 行为；验收：隔离 Pi CLI 探针输出 `extension_ui_request`/`select` 帧证据和复用边界，触达不到的客户端按 D6 记录缺项与补跑方式，不假设 RPC custom 可用。Pi Web 实测缺项：`which pi-web` 返回“no pi-web in PATH”，本机可执行环境未提供 Pi Web UI 入口；补跑：使用用户可访问的隔离 Pi Web 安装/会话按相同 `/agents` → 运行管理检查渲染与操作回传。独立真实 Pi RPC 探针实际收到两条 `extension_ui_request select`：首项含 `Runs`，次项含 `Running & queued list`、`Dashboard`；这证明标准选择入口，不证明 Web 客户端渲染。

## 2. 只读依赖预览与 TUI 节点检视

- [x] 2.1 实现启动前阶段依赖图的只读投影，区分并行、汇合、条件与待补写/未知分支，展示角色、写入范围、预算、检查、预期成果及只读成果路径，缺字段标未知；验收：真实 Pi CLI 离线夹具从已准备方案打开预览，断言依赖标记、未知标注与预览前后运行/授权状态未变。
- [x] 2.2 在 `/agents` → 运行管理接入键盘选择节点、展开详情与返回原位置，窄屏切换缩进列表，展示状态、依赖、当前尝试、阻塞原因、检查证据与成果路径；验收：真实 Pi TUI 夹具（隔离 Pi CLI + `@xterm/headless` 键盘序列）断言详情内容、返回后光标位置、窄屏无截断且不触发任何执行或审批动作。

## 3. RPC 同源纯文本

- [x] 3.1 从同一只读事实生成无 ANSI 的 RPC 纯文本阶段列表、依赖与节点详情，保留运行 ID 与节点 ID，使用标准 `setWidget` 独立键并在无内容时以 `undefined` 撤下，不使用 `ctx.ui.custom` 或私有协议；验收：真实 Pi RPC 夹具解析标准帧，断言文本可读、ID 保留、无控制码与组件工厂、撤下仅影响本键且不需客户端专用适配。

## 4. 隔离与只读边界

- [x] 4.1 落实会话围栏、迟到回调阻断、坏对象与无 UI 降级、成果路径单行净化（只读消费、不读写或生成 Markdown、不新建账本）；验收：真实 Pi RPC/TUI 夹具在会话切换、坏快照与缺失 UI 下断言不串会话、无文件/账本写入、业务执行不中断且无额外模型请求。

## 5. 全链路回归

- [x] 5.1 在与 TodoList、Workers、`pi-forge-workflows` 共存的同一构建产物上跑通 1.1–4.1 的真实 Pi 双端夹具，并完成 `npm run typecheck` 与 `npm test`；验收：全部命令输出通过，汇总记录 TUI/RPC 实测证据及 Pi Web 未覆盖项的 D6 说明，不把 RPC 通过等同于具体 GUI 已实测。

实施记录：`src/forge/workflows/inspector.ts` 从准备记录、模板、Plan、Swarm、已校验 Dynamic checkpoint 构造同源投影，不走会续期的 `details()`。`src/output-handler.ts` 的运行管理新增工作流检视，`src/ui/workflow-inspector.ts` 分流原生 overlay 与 RPC 文字键；`tests/offline/inspector-scenes.mjs` 提供真实宿主驱动场景。Pi SDK `dist/modes/rpc/rpc-mode.js:128–140,157` 只转发字符串数组，不复用 custom；原仪表盘入口 `src/ui/agent-dashboard.ts:1068` 使用 overlay。

本轮核销依据：工作流报告（本次未重跑）。RPC 指 `node tests/offline/dynamic-rpc.mjs --scenario=questions`（入口 :414），TUI 指 `node tests/offline/tui-dynamic.mjs` 分别带 `--scenario=preview`、`--scenario=narrow`（入口 :131,163,205），报告均 exit 0。以下夹具行号相对 `tests/offline/inspector-scenes.mjs`。

- 1.1 夹具 15–31、47–54 分别走标准 select 和终端运行管理，`src/ui/workflow-inspector.ts:98–101` 用 overlay；保留上列 Pi Web D6，未触达客户端，不能由 CLI 推断转发。
- 2.1 `src/forge/workflows/inspector.ts:95–97` 区分条件与留白；夹具 5–9、39–41、55–67 预览可见 parallel join、deps、pending fill、unknown 及节点字段，workflows、attempts、dynamic_roots 前后一致，无 RPC confirm。条件标签据源码，非单独屏幕断言。
- 2.2 `src/ui/workflow-inspector.ts:37–52` 窄屏折行；夹具 55–67 在 48 列运行和宽屏预览读到完整 body/inspect、尝试、阻塞、证据及成果字段，Esc 后仍选中该节点，三表未变。仅覆盖夹具字段与宽度。
- 3.1 夹具 29–41 断言独立键至少三帧、字符串数组无控制码、rootId 与 body/scan 可见，末帧 undefined；`src/ui/workflow-inspector.ts:72–84` 只撤本键。
- 4.1：定向 workflow-widget.test.ts 通过，gap6 覆盖无 UI 与释放后迟到选择；portable8 在隔离 SQLite 过滤坏对象、外会话与不安全路径，独立 Plan/Goal 报告只查索引和文件存在性，不打开正文。另以 dist readInspections 注入坏快照，正常同伴仍可读，账本前后一致。TUI switch 还原原会话，RPC questions 三表无变化。
- 5.1：真实 TUI narrow / switch 夹具在 TodoNeighbour、WorkerNeighbour 与工作流摘要共存时进入检视或切换会话，断言无外网请求；RPC questions 验证独立组件撤下。最终隔离分发包 narrow 在 48 列下进入详情、返回并核对 SQLite 未变化，网络请求 0。Pi Web 未实测，按 1.1 单列。
- 2026-12-26 同批最终回归（晚于各变更的定向测试记录）：构建与 `npm run typecheck` 通过。`npm test` 默认并发下仅 `test/forge-distribution.test.ts:20` 离线打包超出 5 秒；单跑用时 2.725 秒，文件 6/6 通过。保留原超时及断言，`npm test -- --maxWorkers=4` 完整主套件 exit 0，252 文件通过、3651 项通过、8 项跳过（93.74 秒）。不将此结果计作另一次无重试或 Node 独立套件全跑。
