## Context

### 本机实测：只读查包和源码，未跑 GUI

- 仓库、用户安装包 `pi-forge-harness` 均报 0.1.1；`src/`、`dist/`、安装包合计 765 个文件检索 `todo` 为 0。工作树已有未归档消息功能（如 `send_subagent_message`、`/agent`），工具枚举不能照搬发布版。`src/forge/workflows/plan-file.ts` 与 `commands.ts` 的 Task List、`plan_show`、`plan_tick` 是工作流对象上的文档勾选。`src/ui/agent-widget.ts` 和 `agent-top-widget.ts` 已占用 `agents`、`agent-top`。
- `@earendil-works/pi-coding-agent` 1.10.0 的 `examples/extensions/todo.ts` 是需另行加载的例子，不是默认工具。它提供 `todo(list/add/toggle/clear)` 和 `/todos`，从 `sessionManager.getBranch()` 的 `message → toolResult.details` 恢复，只有 `done` 二态。`dist/core/extensions/types.d.ts` 支持 `executionMode`、`promptGuidelines`、`session_start`（含 new/resume/fork/reload）、`session_tree`、`session_compact`、`session_shutdown` 和 UI 模式区分。
- 本机 Paseo 0.21.3 Electron `resources/app.asar`（145200091 字节）只读解析文件索引与内容。以下路径以 `node_modules/@getpaseo/server/dist/server/server/agent/providers/` 为根；这是该版本服务端代码所支持的**事件路径**，并非已证实当前运行中的远端 daemon 同版或屏幕已渲染。

| 入口 | 读什么、怎样分派 |
| --- | --- |
| Pi 实时 | `pi/agent.js` 的 `tool_execution_end → handleToolExecutionEnd → emitToolCallEvent` 解析 `event.result`，按 `isError` 给 `failed/completed`，经 `extensionHost.mapToolCall`，普通工具卡之外另发扩展事件。`pi/tool-call-mapper.js` 对对象 `details` 透传额外字段。 |
| Pi 历史 | `pi/cli-runtime.js` 读 `state.sessionFile`；`pi/transcript.js:readPiTranscript` 解析 JSONL 的 session 头与记录，现代版本沿最后持久条目的 `parentId` 取祖先，v1 线性。只把 `message`、`custom_message` 转为候选消息。`pi/history-mapper.js` 以 assistant 的 `content[].type=toolCall` 的 `id/name/arguments` 跟踪调用，按 `role=toolResult` 的 `toolCallId` 配对，缺调用时回退 `message.toolName`；取 `message.content/details/isError` 再调同一映射。不是按整份文件搜关键词；未写入新条目时的 Pi 内存游标不保证等于最后持久叶。 |
| Pi 适配器 | `pi/extensions/index.js` 默认装 `registry.js`，`host.js` 取首个匹配者。`rpiv-todo/index.js` 在 `pi-example-todo/index.js` 之前；两者均要求 **精确** `toolName === "todo"`、`status === "completed"` 和对象结果。前者读 `action/params/nextId/tasks`，过滤 `deleted`，后者读 `action/nextId/todos[{id,text,done}]`，只能映到 pending/completed。有效的非空 `details.error` 抑制待办事件。`piExtensionRuntimeBridge` 由 Paseo 注册表拼装，不是 Pi 插件可任意注册的 GUI hook。 |
| OpenCode / OMP | `opencode-agent.js` 识别 `todo.updated` 或工具 part（名称 trim 后转小写为 `todowrite`），由 `state.input/output/metadata` 读数组、`todos` 或可解析 JSON。`omp/{agent,history,todo-mapper}.js` 则读 `todo` 的 `details.phases`、`state.todoPhases` 或提醒，展平 phase，滤 `abandoned`。**Pi 路径不会因为参数长得像而跳到这些 provider**。 |
| Claude / Codex / ACP | `claude/task-state.js` 对 `TodoWrite.input.todos` 整表替换，另跟踪 `TaskCreate/TaskUpdate/TaskList` 及结果；`codex-app-server-agent.js` 收 `turn/plan/updated`；`acp-agent.js` 另有 `case "plan"`。这不是一个跨引擎通用名称表。 |

### 公开资料：可复查样本，不把分支版本当永久保证

1. Paseo [Pi RPIV 映射源码](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/server/src/server/agent/providers/pi/extensions/rpiv-todo/index.ts) 与本机字段一致。[捕获样本](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/server/src/server/agent/providers/pi/extensions/rpiv-todo/fixtures/rpc-session.json) 源自 `@juicesharp/rpiv-todo` 2.11.0、Pi 0.84.4，展示两次 create、update 到进行中和完成，`params` 含 `action`。不是 Forge 或 Pi 1.10.0 的实测。公开 [GUI 用例](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/app/e2e/browser/provider-task-list.real.spec.ts) 不能代替本次 Pi 验收。
2. OpenCode [v1.2.0 工具](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/tool/todo.ts)、[数据与事件](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/session/todo.ts) 是 `todowrite({todos:[{content,status,priority}]})` 全量替换，并非只有 content/status；[ACP 桥](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/acp/agent.ts) 显式转换到 `plan`。该版本还描述 cancelled。OMP [工具源码快照](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/tools/todo.ts) 使用 `init/start/done/rm/drop/append/view` 与 `phases[].tasks`，不能把另一版本的五操作当稳定协议。
3. [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/todo-tracking) 的 TaskCreate（subject/activeForm）、TaskUpdate（taskId/status）、TaskGet/List 与旧 TodoWrite 并非同一输入；[Codex handler](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/plan.rs) 和 [参数](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/plan_tool.rs) 是 `update_plan({explanation?,plan:[{step,status}]})`，不是 TaskCreate。本会话 ZCode 暴露的 TodoWrite 接口是全量 `todos[{content,status,priority}]`、至多一项进行中，这是工具面观察，不推断其私有 GUI 协议。
4. ACP [v1](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v1/agent-plan.mdx) 在 `session/update` 的 `params.update` 里可发 `{sessionUpdate:"plan",entries:[{content,priority,status}]}`；客户端声明 `plan` 能力时推荐 `plan_update`，使用 `plan:{type:"items",planId,entries}`。[v2 文档](https://github.com/agentclientprotocol/agent-client-protocol/blob/0514d64fa228df0b9def0446829d49046fc2e0f4/docs/protocol/v2/agent-plan.mdx) 按 `planId` 替换，支持 `plan_removed`、`cancelled`。每次都是完整列表，不是逐条 patch。优先级 high/medium/low 与三态取交集即可。并非所有已部署客户端都支持新版。
5. [Zed 的 ACP 线程](https://github.com/zed-industries/zed/blob/main/crates/acp_thread/src/acp_thread.rs) 维护条目和进度；第三方 [regadas/pi-acp 的转换器](https://github.com/regadas/pi-acp/blob/9dcec3101fb77a08944710cb1ec88a0eccf8fd4a/src/acp/translate/plans.ts) 和 [分发器](https://github.com/regadas/pi-acp/blob/9dcec3101fb77a08944710cb1ec88a0eccf8fd4a/src/acp/session-tools.ts) 针对 `acp_plan` 及 `details.kind`，不是任意 Pi `todo`。桥、传输与客户端都要支持才能显示。

### Pi GUI 复核：看工具结果、看 widget 和看普通文本是三条不同路径

**本机静态实测**：Pi 1.10.0 `dist/modes/rpc/rpc-mode.js:128–139,249–251` 绑定 `mode: "rpc"` 和扩展 UI，`setWidget` 仅转发 `string[]` 或 `undefined` 为 `extension_ui_request(method=setWidget,widgetKey,widgetLines?,widgetPlacement?)`，忽略 TUI 组件工厂，无需用户答复。本机 `dist/core/export-html/template.js:1137–1169` 在没有预渲染 HTML 时以工具名、参数 JSON 和文本结果兜底。未在本机 VS Code 默认扩展目录发现 FrostPi，未安装或启动这些 GUI。

**公开源码抽样**：下表为固定提交的消费点。末列是从源码推断的条件性效果，不是客户端实显证明；要求实际会话已加载并允许 Forge，客户端没有替换、禁用对应适配器。没有找到专用分支仅指所查链路。

| 客户端 | Pi 接入与识别条件 | 仅 `tasks` 时的缺口 → 本次处理 |
| --- | --- | --- |
| [FrostPi，VS Code / Windows 共用客户端](https://github.com/frostime/pi-vscode-ui/tree/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src) | Pi RPC；`core/conversation/ConversationProjection.ts` 接实时结束与历史 toolResult，`ToolActivity.svelte` 展示参数和输出。另有 [ExtensionUiCoordinator](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src/core/extension-ui/ExtensionUiCoordinator.ts#L67-L75) 按键收删 `widgetLines`，[SessionInteraction](https://github.com/frostime/pi-vscode-ui/blob/21f8fb1d53912c54818c66a0311b0e3d5066831a/apps/pi-client/src/ui/shell/SessionInteraction.svelte#L72-L78) 在输入框上下挂 `ExtensionWidgets`。 | 普通工具输出 → 另有输入框旁文本进度，不是从 `details` 自动解析的任务卡；纯历史回放不能保证恢复 RPC 控件。 |
| [Pi GUI](https://github.com/minghinmatthewlam/pi-gui/blob/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108/packages/pi-sdk-driver/src/session-supervisor.ts#L2328) | Electron + Pi SDK，绑定扩展 UI 自报 `mode: rpc`，接数组、清除；[ExtensionDock](https://github.com/minghinmatthewlam/pi-gui/blob/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108/apps/desktop/src/features/extensions/extension-session-ui.tsx) 汇总 widget 文本，可隐藏。 | 未见 RPIV 映射 → 可用通用文本区，不假设独立待办面板。 |
| [Pi App](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/src/worker/worker-session-events.ts#L377-L429) | SDK worker 采集工具参数、增量和结束 `details`；[desktop-widget-host](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/src/worker/desktop-widget-host.ts#L151-L196) 也从分支倒查。内置 [PiDeck 规则](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/src/extension-compat/builtin/pi-deck-todo.adapter.json) 按 `todo` 取 `todos`；[解析器](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/packages/shared/todo-list.ts#L66-L99) 先 `text` 后 `content/title`，先 `status` 后 `done`，支持 `priority`。`magic-context-todo` 则配 `todowrite`。 | `tasks/subject` 单独不命中 → 扁平 `todos` 可供 [输入区清单](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/src/renderer/src/features/composer/composer-adapter-widget-host.tsx)；工具分支不要求另装 PiDeck。倒查遇同名即停，最后一次失败或适配器覆盖时外部恢复可能不同。 |
| [Percho](https://github.com/Jaxton07/percho/blob/b58028d42be78006ac9e0469c9860b74f74f9af4/packages/backend/src/pi-backend.ts#L1690-L1696) | SDK 自带同名 `todo({todos})`，全量替换、至多 50 条；[reducer](https://github.com/Jaxton07/percho/blob/b58028d42be78006ac9e0469c9860b74f74f9af4/packages/shared/src/transcript/reducer.ts#L774-L780) 在成功结束读 [details.todos 的 content/status](https://github.com/Jaxton07/percho/blob/b58028d42be78006ac9e0469c9860b74f74f9af4/packages/shared/src/todo.ts)，有桌面 TodoPanel 和 LAN TodoStrip。 | 视图字段可读，但已占名时 Forge 让位；不保证并装、提醒、输入协议或全量历史互通。 |
| [OpenPi](https://github.com/heyhuynhgiabuu/openpi/blob/272e67b14f151c38d092cf0afb36dca8778a3d84/src/components/conversation/checklistSteps.ts#L23-L92) | Pi SDK；工具名转小写后限 `update_plan/update_steps/todowrite/todo_write`，解析 **args** 的 `steps/plan/todos/items`；另有文件观察路径。 | 两种结果字段均不会让 `todo` 变为该清单。不增别名或文件。 |
| [Pi Desktop，FaqFirebase](https://github.com/FaqFirebase/pi-desktop/blob/caeaece60e89d0876c427f701f055a38f7aeefcd/src/renderer/src/store.ts#L3216-L3223) | `src/main/pi-rpc-manager.ts` 启动 Pi RPC；所查 `setWidget` 只消费特定异步子代理键。 | 不能指望通用 widget，按普通工具结果验收；同时支持 OMP 不代表会解析 Pi 的 phases。 |
| [hyperdreamer/pi-webui](https://github.com/hyperdreamer/pi-webui/blob/cdfe2548b2e931800c201a7f199ad0c585bbf281/src/client/src/components/ToolExecutionView.ts) | 服务端 `piSessionService.ts` 用 AgentSession SDK，前端看工具名、`resultText` 和 `details.diff`。 | 所查视图是可展开的文本而非清单，保留 `list` 全文。 |
| [Zetaphor/pi-webui](https://github.com/Zetaphor/pi-webui/blob/ddad698a1aad5af009480c3c5b753d361a6c09ff/client/main.ts) | WebSocket 接 `turn_end.toolResults`，按 `toolCallId` 组表交给 `@mariozechner/pi-web-ui`。 | 入口未见待办解析，最终样式取决于组件版本，不推定有面板。 |
| [HTML Pi Session Viewer](https://github.com/sevangelatos/html-pi-session-viewer/blob/854f816db5c51708d9504a8ae516be42f8d12c53/README.md) | 拖入 JSONL，复用构建时 Pi `--export` 模板，不连运行中扩展。 | 预期是历史工具输出，不会重放实时 widget；不保证其模板与本机同版。 |

## 可借鉴实现与风险清单

**建议从哪份代码起步**：先读本机 Pi 示例了解宿主，再按 RPIV 的「参数 → 纯状态转换 → 响应封装 → 分支回放 → 独立展示」拆分，用 capdiem 的串行与双通道测试思路补齐。不是从零猜协议，也不直接挂载或整包移植第二个 `todo` 提供方。以下为源码和发布元数据核对，未运行第三方代码或其测试；版本用 tag 或提交固定。

### R1. 首选蓝本：`@juicesharp/rpiv-todo`（MIT）

- [npm 2.11.0](https://www.npmjs.com/package/@juicesharp/rpiv-todo/v/2.11.0) 对应 [61904e6 包目录与 LICENSE](https://github.com/juicesharp/rpiv-mono/tree/61904e69e1a50e12585bdf15f0310e633a62ba36/packages/rpiv-todo)。Paseo 样本标注的 `d74b1c9` 并非 npm gitHead，但核对两者 `index.ts`、`state/` 的 Git 对象相同。当前查询到 [npm 2.16.0](https://www.npmjs.com/package/@juicesharp/rpiv-todo/v/2.16.0) 对应 [a410e92](https://github.com/juicesharp/rpiv-mono/tree/a410e921cdfb883cea421aad5ebc480a5a06b763/packages/rpiv-todo)。正文路径均相对该包。
- **工具和状态**：2.11 的 `index.ts` 在扩展工厂直接调用 `registerTodoTool`、`registerTodosCommand`，不是等 `session_start`；`todo.ts` 用 `registerTool`，`tool/types.ts` 定义 `todo` 六动作，`execute` 取会话槽、执行 `state/state-reducer.ts:applyTaskMutation`、提交内存、由 [response-envelope.ts](https://github.com/juicesharp/rpiv-mono/blob/61904e69e1a50e12585bdf15f0310e633a62ba36/packages/rpiv-todo/tool/response-envelope.ts#L77-L98) 返回文本和 `{action,params,tasks,nextId,error?}`。`state/replay.ts` 在当前分支取最后形状匹配的同名 `toolResult` 并复制行，`state/store.ts` 分离 sessionId 和前台展示。**借分层和成功信封，不借全局槽、同名即信任或提前提交**。其 `deleted` 墓碑、依赖图、单向完成、清空重置 ID，以及新版批量创建都不同于 Forge；提示写着单进行中不能替代执行校验。`rpiv-config`、可选 `rpiv-i18n` 与其加载器不是本项目依赖。
- **面板**：`index.ts` 在 `session_start/session_tree/session_compact` 回放，shutdown 释放；[todo-overlay.ts](https://github.com/juicesharp/rpiv-mono/blob/61904e69e1a50e12585bdf15f0310e633a62ba36/packages/rpiv-todo/todo-overlay.ts) 用工厂型 `setWidget` 注册一次、`requestRender` 刷新、折叠限行、空表撤下，`/todos` 是分组 `notify` 而非官方示例的 `ui.custom`。它在 `tool_execution_end` 刷新内存视图，明确此时分支仍旧；Forge 依 D3 在可见提交后刷新。工厂登记不能证明与其他扩展同名时安全，也不能代替 RPC 行数组。
- **优先移植测试思路**：[2.16 注册测试](https://github.com/juicesharp/rpiv-mono/blob/a410e921cdfb883cea421aad5ebc480a5a06b763/packages/rpiv-todo/todo.register.test.ts) 捕获工具定义、参数与真实执行结果；[会话隔离测试](https://github.com/juicesharp/rpiv-mono/blob/a410e921cdfb883cea421aad5ebc480a5a06b763/packages/rpiv-todo/todo.session-isolation.test.ts) 注入两个 sessionId、模拟事件及 UI spy，检查后台不能抢前景和错误清理；[回放测试](https://github.com/juicesharp/rpiv-mono/blob/a410e921cdfb883cea421aad5ebc480a5a06b763/packages/rpiv-todo/state/replay.test.ts) 验证坏行、可选字段、深浅拷贝边界。参考 `todo-overlay.lifecycle.test.ts`、`todo-overlay.render.test.ts` 做撤下和宽度回归，不照抄业务断言。
- **已发生过的故障**（[CHANGELOG](https://github.com/juicesharp/rpiv-mono/blob/a410e921cdfb883cea421aad5ebc480a5a06b763/packages/rpiv-todo/CHANGELOG.md)）：2.13.5 为嵌套调用恢复补 `appendEntry`，新版仅变更态写 `rpiv-todo-state`，回放优先有效 custom、旧会话再退回工具结果，不能误读成无条件最后记录胜出；Forge 改为只支持顶层调用（D3）。2.14.2 修复失败卡照请求显示已完成，2.15.0 修复被输出策略塞入截断标记字符串的数组导致恢复崩溃，2.16.0 修复子会话启动误清前台已完成行。对应断言：失败按宿主错误和有效结果显示，不采信参数；逐项校验、整张坏快照跳过；旧代次、非前台启动/关闭不得改当前面板。

### R2. Pi 原生与可移植的小型实现

| 实现与许可 | 可以借用 | 不应直接搬用 |
| --- | --- | --- |
| [Pi 1.10.0 示例](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/examples/extensions/todo.ts) · [MIT](https://github.com/earendil-works/pi/blob/v1.10.0/LICENSE) | 本机示例与官方 tag 的 blob 均为 `71b7aae8…`。`reconstructState` 用 `getBranch()` + `session_start/session_tree`；`registerCommand("todos")` 的 `ui.custom`、Esc 退出、按宽度渲染和 `renderCall/renderResult` 折叠/展开可局部改写。 | `list/add/toggle/clear`、`details.todos[{id,text,done}]` 仅二态；`[...todos]` 浅拷贝后原地 toggle 可能改旧对象。无来源、失败及逐行校验，无常驻条；`clear` 重置编号，例子不是本插件依赖。 |
| [@capdiem/pi-todo 0.3.2](https://github.com/capdiem/pi-extensions/tree/14a0b5ac333b27bf4ef67deb90f5a8883db83dfb/extensions/pi-todo) · [MIT](https://github.com/capdiem/pi-extensions/blob/14a0b5ac333b27bf4ef67deb90f5a8883db83dfb/extensions/pi-todo/LICENSE) | 最接近双通道的 Pi 实例：`executionMode: sequential`，`state.ts` 拒绝多个进行中及旧版覆盖；TUI 工厂和桌面字符串数组分流。[tests/todo.test.ts](https://github.com/capdiem/pi-extensions/blob/14a0b5ac333b27bf4ef67deb90f5a8883db83dfb/tests/todo.test.ts) 覆盖原子失败、空表和坏快照。 | 它用字符串 key、版本化整表替换，`pi-agent-desktop:todo` 是特定桌面端每行 JSON 的约定，不是 Pi RPC 标准待办键；不冒用该键，不注入提醒。 |
| [code-yeongyu/pi-todotools 0cfa96b](https://github.com/code-yeongyu/pi-todotools/tree/0cfa96b18dc81bcbbfb404ac6f77c6640933b0dc/src) · [MIT](https://github.com/code-yeongyu/pi-todotools/blob/0cfa96b18dc81bcbbfb404ac6f77c6640933b0dc/LICENSE) | 已有 OMP 移植到普通 Pi 的范本。`tools/todo.ts` 实际注册的是串行 `todo`，`index.ts` 提取 widget 行，`state.ts` 兼容多种旧快照；可参考 `test/rendering.test.ts`。 | 移植源文件另含 OMP 原作者版权说明，不能只保留仓库 LICENSE；不照搬 phases、旧 `todowrite` 导入、custom 双账或其键。 |
| [pi-todo 1.2.0 发布源码](https://unpkg.com/pi-todo@1.2.0/src/index.ts) · [MIT](https://unpkg.com/pi-todo@1.2.0/LICENSE) | 同名 `todo`、`/todo` 与编辑器上方 widget，参考空表隐藏。以 npm 发布文件为准，声明的 Git 提交查询返回 404。 | 项目 `.pi/todo.json` 跨会话，缺少分支隔离；不引入项目文件。 |
| [@dumbmice/pi-todo-loop 0.4.2](https://github.com/DumbMice/pi-todo-loop/blob/9a1ed579abaf273d37732eae17b27cfcdc5a79f0/test/fixture.test.ts) · [MIT](https://github.com/DumbMice/pi-todo-loop/blob/9a1ed579abaf273d37732eae17b27cfcdc5a79f0/LICENSE) | 不是待办生产者的替代品；借鉴用捕获的 branch JSONL 混排 custom 和 toolResult、注入 handler 验证恢复的办法。 | 其胜出顺序与新版 RPIV 不同，不能混用；不搬自动续跑或实际用户历史。 |

### R3. 其他引擎与消费端：参考算法和契约，不移植运行时

- **OMP 19.8.2**（[MIT](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/LICENSE)）：[工具](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/tools/todo.ts) 在副本上应用操作、失败不提交，`normalizeInProgressTask` 保留一个进行中、没有时自动提升首个 pending；Forge 只借原子性和检查，冲突拒绝、允许零个，不推断「已开工」。[TodoHud](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/ui/dock/todo.tsx) 是内部信号驱动的 JSX dock，不是 Pi `setWidget`；可借当前项优先、有限窗口和短屏折叠。`/todo expand|collapse` 只改展示；[默认 Ctrl+T](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/config/keybindings/app-keybindings.ts#L120-L123) 属于 thinking，不是 todo。[提醒配置](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/tools/settings.ts#L590-L605) 默认开启、上限 3，[tracker](https://github.com/can1357/oh-my-pi/blob/e3b95344b3f24c7bbe42c9e482b05419cd337a00/packages/coding-agent/src/session/todo-tracker.ts) 等待实际进展防自循环；`test/agent-session-todo-reminder-loop.test.ts` 是反例。Forge 不发续跑提醒，不引入 fork 的 Bun、原生 Rust 绑定、pi-wire、pi-tui 或会话内部 API。
- **OpenCode v1.2.0**（[MIT](https://github.com/anomalyco/opencode/blob/v1.2.0/LICENSE)）：见 Context 第 2 项。按 sessionID 在事务中删旧、按 position 插入、空表清空，事务后发 `todo.updated`；`Todo.Info` 三个字段是带描述的 `z.string()`，不是严格枚举。借稳定顺序和一次全量投影，不照搬整表写入、数据库和宽松校验。[ACP 实际代码](https://github.com/anomalyco/opencode/blob/v1.2.0/packages/opencode/src/acp/agent.ts#L358-L382) 解析工具 JSON 输出、将 cancelled 转 completed 且优先级固定 medium，非无损映射。该 tag 文件树未定位专门 Todo ADR，以上以代码为据。
- **Pi App**（[MIT](https://github.com/justhil/pi-app/blob/1cf10971e21527cdc68599fdde9ccae806a639e3/LICENSE)）和 **Percho**（[MIT](https://github.com/Jaxton07/percho/blob/b58028d42be78006ac9e0469c9860b74f74f9af4/LICENSE)）：按上表固定的字段回退做独立契约测试即可。Pi App 也采集工具开始参数与增量，故不在输入或未提交的 partial result 发待办数组；缺少可读标题的行可能被过滤，`[]` 与无法解析要分开测。Percho 有同名提供者即让位。
- **Paseo**（本机 0.21.3，公开对照 `229e1bd` 的 server 为 0.21.6，[服务端 LICENSE](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/server/LICENSE) 为 Apache-2.0，第三方材料另计）：[RPIV](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/server/src/server/agent/providers/pi/extensions/rpiv-todo/index.ts) 与[官方示例映射](https://github.com/getpaseo/paseo/blob/229e1bd7ff65d293df3818678b8f05d81406440a/packages/server/src/server/agent/providers/pi/extensions/pi-example-todo/index.ts) 都需小写精确名、已成功结束、对象型 `result.details`，非空 `error` 抑制时间线。RPIV 的 `params` 不能省、ID 必须为整数、`deleted` 不显示；示例则要求二态和另一组动作。仅借「同一输入经实时/历史得到相同事件」的测试方法，不拷贝 mapper 或原始录制。

### R4. 引用与分发边界

本库 `LICENSE` 为 MIT；`THIRD_PARTY_NOTICES` 已有 pi-goal-x 源文件与测试改编的先例。上列 MIT 项目在核对所选文件无额外限制并保留原版权和完整许可后可局部改写；**本期默认按行为独立实现**，尤其不把测试或示例当作无版权材料。若实质复制，记录精确版本、上游文件与改动，保留文件头及全部传递来源，在 notices 列明并验证发布包随附许可，必要时同步来源清单。Paseo 自有代码并非 MIT；如另行引入需按 Apache-2.0 保留相应声明、许可证、修改标注及适用 NOTICE，不能仅用项目 MIT 覆盖。来源或授权不清则不用其代码。GUI 观察对象不构成依赖或复用授权。

## Goals / Non-Goals

**Goals**：一个分支、一份可回放快照；模型按 ID 小步更新，用户可在 Pi 终端直接查看进度。切换客户端仅影响如何展示，不改变待办操作和历史含义。

**Non-Goals**：不复刻 ZCode 私有协议、OMP phase/快捷键/提醒或 Claude 任务依赖；不改 Paseo、不自建 ACP 连接、不写 RPC stdout、不伪造工具调用；不跨主控/子会话汇总，不自动推进工作流、触发模型续跑或以历史当指令。

## Decisions

### D1. 一个 `todo`，一份分支快照，客户端只读

**为什么选逐项操作、全量结果**：模型不必每次重写整表，客户端也不用拼补丁。扁平三态比 OMP 阶段结构更容易转换；仅发 `todowrite` 或 `todo + phases` 均不匹配 Paseo 的 Pi 适配器，Pi 官方示例的二态又会丢失进行中。OpenPi 查调用参数，Percho 自带同名工具，单靠增加结果字段无法让所有 GUI 显示专属卡片。

**唯一规范快照**是当前分支的不可变值 `{tasks, nextId}`。每次成功调用将它无损编码为 `details.tasks`、`details.nextId`；`source/version` 标识格式，`action/params` 记录本次真实调用。恢复只认通过 D3 校验的这份编码，不能从剩余项推算下一编号。Pi 的 `todo` 返回可读 `content` 和对象 `details`，不改写其他工具的结果。例：将第一项改为进行中。

```json
{
  "source": "pi-forge", "version": 1,
  "action": "update", "params": {"action":"update","id":1,"status":"in_progress"},
  "nextId": 2,
  "tasks": [{"id":1,"subject":"复核会话分支","status":"in_progress","priority":"high"}],
  "todos": [{"id":1,"content":"复核会话分支","status":"in_progress","priority":"high"}]
}
```

| 本期对象 | Forge 提供什么 | 消费条件与回退 |
| --- | --- | --- |
| Pi 原生 TUI | 常驻进度与只读 `/todos` 全表 | UI 不可用时用 `todo` 的 `list` 读全文 |
| FrostPi / Pi GUI | Pi 标准 RPC 纯文本进度（D4） | 需转发并显示 widget；隐藏或忽略时仍有工具文本，不保证历史重放控件 |
| Paseo 的 Pi 引擎 | RPIV 直接读规范编码，按已核版本得到三态清单 | 适配器未命中时仍有普通工具结果；不保证卡片位置、优先级显示或合并方式 |
| Pi App | 同一结果按 `tasks` 原序生成 `todos[{id,content:subject,status,priority}]` | 需内置 PiDeck 规则生效；规则被覆盖或倒查中断时可重新 `list` 读全文 |
| 其他或未核实客户端 | 普通工具结果；宿主支持时另发通用 widget | 不承诺专属卡片，忽略 widget 仍可读文本 |

上例按 Paseo 规则得到 `todo.items[{id:"1",text:"复核会话分支",status:"in_progress",completed:false}]`，有 `activeForm` 则转发，额外来源、版本与优先级不影响匹配。Pi App 已能读取 `content` 和三态，不再镜像 `text/done`；仅补字段也无法让官方示例适配器识别六个真实动作。失败不带可误采的数组。

**新增消费者只加只读投影或外部桥，不改核心。**

1. 规范编码、扁平清单和进度行都用纯函数从同一快照生成。调用参数、列宽等必要上下文显式传入；相同输入得到相同值，不修改输入、不共享可变引用、不读写会话。`setWidget` 和网络发送归宿主或桥，不在映射中执行。派生字段缺失或被篡改不影响恢复，下次成功时重新生成。
2. 不按客户端改变工具名、入参、六动作语义、三态转换、ID 分配与 `nextId`、分叉或回放规则。不得用视图反向写入、另存账本或追加工具调用；不加 `todowrite`、`TodoWrite`、`acp_plan` 别名，不为假想客户端预埋字段或文件。将来如需 ACP，由持有连接和 `sessionId` 的桥按协商版本将 `subject` 转为 `content`、保留优先级和状态，发整表；多计划时使用稳定 `planId`。本期不建桥、不发 ACP 消息。
3. 每项承诺须标明消费版本或提交、匹配条件及失配回退，用独立固定输入和手写预期测试正常、清空和拒收。另用仅测试用的消费者对照有无投影、重复生成、改变顺序和拒收时的操作与回放，核心结果、写入次数和已有视图必须一致。契约通过和 GUI 实显分开记证。

### D2. 小步调用，原子快照

- 顶层 `action` 必填；`create(subject,status?,priority?,activeForm?)`，`update(id, 至少一项可变字段)`，`get/delete(id)`，`list/clear()`。`params` 是该次已校验、规范化的参数对象，禁止额外键、由模型指定新 ID 或注入来源。按 spec 的容量、码点和枚举校验，拒绝 C0/C1、DEL、行分隔符和双向文本控制符；不截断后写入。读取按创建顺序，不因优先级重新编号。文字视为数据，不插入系统指令、路径或额外日志。
- 初始 `nextId=1`，成功新建后加一；删除和清空物理移出当前数组但不倒退计数。分叉仅继承该点计数，兄弟分支可各自使用同一数字。最多一个 `in_progress`；冲突应报现有 ID，不能用自动降级或自动完成掩盖漏项。标题去空白，可重名。改动先构造新值再整体校验，不修改已返回的引用。失败走 Pi 宿主确认可产生 `isError` 的路径，不把普通文字 `Error` 当失败标志。
- 工具文本对变更给出 ID 和进度，`get` 给目标，`list` 给全表；所有成功响应均带独立快照。`promptGuidelines` 引导多步时建表、实际开始才标进行中、做完立即更新、恢复时先 list，提示不写入秘密，不能保证每个模型都调用。查询不变更业务状态，但工具结果本身会进入会话并可能再次显示同一快照。

### D3. 只用 Pi 的分支结果作真值，不再造双账

纯状态转换、快照解码与显示格式化分离。宿主层注入当前分支读取器、会话 ID/运行时 epoch/分支代次、模式与取消检查、可选 UI 端口；无全局共享列表、定时扫描、SQLite 表、sidecar 或重复的 `appendEntry`。普通 `custom` 既不是 Pi 示例的恢复源也不是 Paseo 此映射输入。

- `session_start`（含新建、恢复、分叉、重载）、`session_tree`、压缩后重新对账；`session_shutdown` 失效旧代次、释放本 widget 和引用。按 `getBranch()` 从尾部找 `type=message`、`role=toolResult`、`toolName=todo`、非失败且有自有来源版本的快照。校验动作、参数、无 error、任务类型/界限/有序唯一 ID、单一当前项及 `nextId > max(id)`。空数组是有效终点。跳过外来、失败和坏 v1，坏 v1 诊断；较新的未知版本或分支读取异常阻断相关操作，不能当作空表。来源标记只隔离格式，不是授权证明。
- **只允许顶层工具调用**：按 R1 的真实丢状态案例，指定 Pi `exposure: "model-only"`。本机 1.10.0 `docs/extensions.md` 的 Calling Other Tools、`dist/core/agent-session.js` 的 `_executeNestedToolCall/_getCallableTools/_isDeclarable` 说明：默认 `direct` 也可被 `ctx.executeTool()` 间接调用；嵌套结果不产生独立 transcript，外层 `nestedCalls` 只记有限元数据。`model-only` 可声明给主控模型但不进嵌套可调集合。实测宿主须证明顶层可用、嵌套不可达，否则停下，不改写外层消息、不追加第二套 custom 账。仅在核实归属的 Forge 入口执行防护，不全局拦截其他扩展的同名工具。
- 选 Pi `executionMode: "sequential"`，避免同轮读到相同计数。`pi-agent-core/dist/agent-loop.js` 在串行路径按调用发 `tool_execution_end`、结果 `message_end`；`pi-coding-agent/dist/core/agent-session.js` 先通知扩展再 `appendMessage`。**不可在 `message_end` 内假设已经落盘**。执行前以已提交分支为准，返回前重核身份、模式、代次与 signal。用结果已可见的 `turn_end` 或下一次读取对账刷新；非本工具轮次不重复遍历。先探针确认同轮后一次调用能读到前一条、取消及中断时的实际顺序；若不成立停止并调整方案，不用超时猜提交。没有存储的 Pi 会话只在内存分支生效，不能声称跨重启持久化。

### D4. 注册、界面与授权隔离

- 服从 `src/index.ts` 主开关、`src/extension-main.ts` 的主会话 runtime 和 `src/forge/plan-policy.ts`。不向 `agent-runner` 注入工具，不改角色白名单或 `setActiveTools`。正常模式才可执行；`tool_call` 已拦截规划和损坏模式，也在执行边界核对 `workflows.getMode` 与 runtime 当前 epoch。`/todos` 纯本地查看，不为工具开只读例外。`turn_end/agent_settled` 原有 Goal 计量不变，不能调用 `noteGoalProgress`。清单完成与 `plan_tick`、批准、工作流验收没有关联。
- 官方例子、RPIV 与本功能可能同名。Pi 扩展工厂阶段不可假设 `getCommands/getAllTools` 已绑定。优先在可查询来源的 `session_start` 检查实际注册和归属，区分本扩展重复绑定与外来占用；探明命令注册时点、重载、加载顺序、工具过滤。冲突或归属不可判定时不抢占受影响入口，明确提示单选，不去禁用他人。若宿主无法安全兑现，停止交回变更决策，不暗改别名牺牲兼容。
- 用同一份摘要驱动 `setWidget("pi-forge-todos", …)`：标题 `完成数/总数`，至多三条未完成项（进行中置前，其余按创建顺序），标明状态、隐藏数量。全完成、空表、失效或解绑只清本键；仅在恢复、分支改变、已提交状态变化或解绑时同步，不因 UI 失败回滚状态。`tui` 用按列宽截断的终端组件，标明 `/todos`，只读列表能滚动或翻页、Esc 退出。
- `rpc` 且有可用 UI 时使用无 ANSI 的 `string[]`，位置 `aboveEditor`，撤下传 `undefined` 而非 `[]`。只调宿主 API，不自行输出 RPC、不等待应答、不调用 `ui.custom`；纯文本 widget 是当前会话的临时投影，不是历史条目。`print`、`json`、无 UI、宿主忽略 widget 或抛错时保留工具文本和结构结果，不借通知反复刷屏。

## Risks / Trade-offs

- [扁平视图重复标题，含串行工具的轮次可能降低并行度] → 单表与文本设上限，对 100 项最长多字节输入记录含/不含 `todos` 的 UTF-8 字节数，实测 Pi 的结果截断、RPC 与恢复；不重复持久化或每轮自动 list。若破坏主快照或既有传输上限，停止并重审投影，不静默截断。
- [客户端同时展示工具卡、结构化清单和 RPC 文本，或根本不消费它们] → 不猜客户端名称、不伪装其他插件键、不追加自定义消息；分别验收输出契约、文本控件及 GUI，外部控件可隐藏、去重或忽略。
- [外部映射变更或临时叶游标不同] → 以版本化正反例检查，分开记录本机构建、运行 daemon、Pi 及 GUI；不以工具卡代替待办展示，不把静态代码当 E2E。
- [历史含敏感信息或被手改] → 仅在当前分支显示，文档提示保存范围，错误不回显原始内容；历史不是可信控制输入，清空不是安全擦除。
- [共用入口与未归档工作有冲突] → 先核对新基线；不能保持工具限制、同名隔离或串行一致性就停下，不改其他 change 解围。

## Migration Plan

无需迁移；旧会话无本格式即为空，不导入别家待办。实施经批准后按 tasks 走隔离验证，实际安装与发版另等授权。回退扩展版本不改历史、不删配置，不保证旧版有面板；重新加载支持该版本的插件后再由分支恢复。
