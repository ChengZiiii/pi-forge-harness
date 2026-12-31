import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { createProjectDocument } from "../src/forge/workflows/project-work.js";
import { listProjectWorkflowFiles } from "../src/forge/workflows/project-workflow-files.js";
import { dispatchAssociation, ordinaryReminder } from "../src/forge/workflows/work-context.js";
import { createEntryTurns } from "../src/forge/workflows/entry-turn.js";
import { workflowChatAllowed } from "../src/settings.js";

vi.mock("../src/settings.js", () => ({ workflowChatAllowed: vi.fn() }));
beforeEach(() => { vi.mocked(workflowChatAllowed).mockReturnValue(false); });

it("binds the submitted request to a real Pi user entry and its tools, not later chat", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-entry-"));
  const agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }, { projectTrusted: true });
  const errors: unknown[] = [], prompts: string[] = [];
  const text = 'check "C:/one two"\n/agent no expansion';
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  const preview = vi.fn(async () => {});
  const results: string[] = [];
  let finished!: () => void;
  const settled = new Promise<void>(resolve => { finished = resolve; });
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models"), refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.registerProvider("local-entry", {
      baseUrl: "http://127.0.0.1:1", apiKey: "local-only", api: "entry-api",
      models: [{ id: "script", name: "script", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model, context) {
        const stream = createAssistantMessageEventStream();
        prompts.push(JSON.stringify(context.messages));
        const call = prompts.length % 2 === 1;
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: call ? [{ type: "toolCall", id: `call-${prompts.length}`, name: "dynamic_prepare", arguments: {} }] : [{ type: "text", text: "ok" }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
          stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
        stream.end(message);
        return stream;
      },
    });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        const turns = createEntryTurns(pi, { preview, busy: () => false });
        pi.registerCommand("dynamic", { handler: (args, ctx) => turns.submit(ctx, "dynamic", args) });
        pi.registerTool({ name: "dynamic_prepare", label: "prepare", description: "prepare", parameters: Type.Object({}),
          async execute(_id, _args, _signal, _update, ctx) {
            await tick();
            const entries = ctx.sessionManager.buildContextEntries();
            const users = entries.filter(e => e.type === "message" && e.message.role === "user");
            try {
              turns.requireCreation(ctx, "dynamic");
              results.push(`created-${users.length}`);
              turns.prepared(ctx, `ref-${users.length}`);
            } catch { results.push("blocked"); }
            return { content: [{ type: "text", text: "ok" }], details: {} };
          } });
        pi.on("agent_settled", () => finished());
      }] });
    await loader.reload();
    const model = modelRuntime.getModel("local-entry", "script");
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd), tools: ["dynamic_prepare"], thinkingLevel: "off" }));
    await session.bindExtensions({ mode: "tui", uiContext: { notify: vi.fn() } as any, onError: error => errors.push(error) });
    await session.prompt(`/dynamic ${text}`);
    await settled;
    await tick();
    await session.prompt(`[dynamic]\n${text}`);
    vi.mocked(workflowChatAllowed).mockReturnValue(true);
    await session.prompt(text);
    await tick();
    expect(errors).toEqual([]);
    expect(prompts).toHaveLength(6);
    expect(results).toEqual(["created-1", "blocked", "created-3"]);
    expect(preview.mock.calls).toEqual([[expect.anything(), "ref-1", undefined], [expect.anything(), "ref-3", undefined]]);
    const users = session.sessionManager.buildContextEntries().flatMap(e => e.type === "message" && e.message.role === "user" ? [e.message.content] : []);
    expect(users).toHaveLength(3);
    expect(users[0]).toEqual([{ type: "text", text: `[dynamic]\n${text}` }]);
  } finally {
    session?.dispose();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps command-only creation separate from drafts, extension inputs, continuation and ordinary work", () => {
  const sm = SessionManager.inMemory();
  const session = sm.getSessionId();
  const ctx = { sessionManager: sm } as any;
  const pi = { appendEntry: sm.appendCustomEntry.bind(sm), getCommands: () => [], getActiveTools: () => ["Agent"] } as any;
  const input = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  input("执行，使用 Crew");
  expect(ordinaryReminder(pi, ctx, [])).toContain("/crew <request>");
  expect(() => dispatchAssociation(pi, ctx)).toThrow("/crew");
  input("写个 Crew 方案");
  expect(() => dispatchAssociation(pi, ctx, "crew")).toThrow("Draft");
  input("仅引用“执行，使用 Crew”，不要派遣");
  expect(() => dispatchAssociation(pi, ctx, "crew")).toThrow("Draft");
  input("只批准 Swarm，禁止启动");
  expect(() => dispatchAssociation(pi, ctx, "swarm")).toThrow("Draft");
  input("不要执行旧计划，改用 Crew 做新任务");
  expect(() => dispatchAssociation(pi, ctx, "crew")).toThrow("/crew");
  input("自行检查代码");
  expect(dispatchAssociation(pi, ctx)).toBeUndefined();
  const text = "[crew] review module X";
  sm.appendCustomEntry("forge-cooperation-draft", { method: "crew", session, text });
  input(text);
  expect(() => dispatchAssociation(pi, ctx)).toThrow("Draft");
  input("按此执行");
  expect(() => dispatchAssociation(pi, ctx, "crew", "module X")).toThrow("/crew");
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const workId = input("用 Crew 执行 module X");
  expect(dispatchAssociation(pi, ctx, "crew", "module X")).toMatchObject({ sessionId: session, method: "crew", workId });
  vi.mocked(workflowChatAllowed).mockReturnValue(false);
  input("继续");
  expect(dispatchAssociation(pi, ctx)?.workId).toBe(workId);
  sm.appendCustomEntry("forge-extension-input", { session, text: "use swarm" });
  input("use swarm");
  expect(dispatchAssociation(pi, ctx, "swarm")).toBeUndefined();
  expect(ordinaryReminder(pi, ctx, [])).toBeUndefined();
  input("继续 module X");
  expect(dispatchAssociation(pi, ctx)?.workId).toBe(workId);
  input("结束 module X");
  expect(ordinaryReminder(pi, ctx, [])).toBeUndefined();
  input("继续 module X");
  expect(dispatchAssociation(pi, ctx)).toBeUndefined();
});

it.each(["写个 Crew 方案", "请写一个 Swarm 方案。"])("does not dispatch a requested draft with chat enabled: %s", text => {
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const sm = SessionManager.inMemory();
  const ctx = { sessionManager: sm } as any;
  const pi = { appendEntry: sm.appendCustomEntry.bind(sm) } as any;
  sm.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  expect(() => dispatchAssociation(pi, ctx, text.includes("Crew") ? "crew" : "swarm")).toThrow("Draft");
  expect(sm.getEntries().filter(entry => entry.type === "custom" && entry.customType === "forge-cooperation")).toHaveLength(0);
});

it.each([
  "使用 Crew，不要执行 shell 命令，只核对文档",
  "只写一个函数，用 Crew 并行审查",
  "Use Crew, do not start the server",
  "不要执行旧计划，改用 Crew 做新任务",
])("allows a new Crew assignment with an unrelated restriction: %s", text => {
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const sm = SessionManager.inMemory();
  const ctx = { sessionManager: sm } as any;
  const pi = { appendEntry: sm.appendCustomEntry.bind(sm) } as any;
  const workId = sm.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  expect(dispatchAssociation(pi, ctx, "crew")).toMatchObject({ sessionId: sm.getSessionId(), workId, method: "crew", document: expect.stringContaining("not saved") });
});

function cooperationSession() {
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const sm = SessionManager.inMemory();
  const ctx = { sessionManager: sm } as any;
  const pi = { appendEntry: sm.appendCustomEntry.bind(sm) } as any;
  const input = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  const dispatch = (method?: "crew" | "swarm", basis?: string) => dispatchAssociation(pi, ctx, method, basis);
  return { input, dispatch };
}

it("stops only the named work when the request also assigns ordinary work", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Crew 执行模块A");
  dispatch("crew", "模块A");
  input("停止模块A，另外派普通子代理审查模块B");
  expect(dispatch()).toBeUndefined();
  expect(() => dispatch("crew", "模块A")).toThrow("stop");
  input("继续模块A");
  expect(dispatch()).toBeUndefined();
});

it("keeps ordinary work with a distinct basis outside Crew in the same request", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Crew 执行模块A，同时另派普通子代理检查模块B");
  const a = dispatch("crew", "模块A");
  expect(a?.method).toBe("crew");
  expect(dispatch(undefined, "模块B")).toBeUndefined();
  expect(dispatch("swarm")).toEqual(a);
  expect(dispatch()).toEqual(a);
});

it("does not treat a mention of a basis as continuation", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Crew 执行模块A");
  const a = dispatch("crew", "模块A");
  expect(dispatch("swarm", "模块A")).toEqual(a);
  input("另派普通子代理检查模块A的文档");
  expect(dispatch()).toBeUndefined();
  input("继续模块A");
  expect(dispatch()).toEqual(a);
});

it.each([
  ["用 Crew 执行模块A，同时用 Swarm 执行模块B", "模块A", "模块B"],
  ["Use Crew for frontend review and Swarm for backend checks", "UI audit", "API tests"],
])("keeps distinct requested methods and bases separate: %s", (text, first, second) => {
  const { input, dispatch } = cooperationSession();
  input(text);
  const a = dispatch("crew", first);
  expect(dispatch("swarm", first)).toEqual(a);
  const b = dispatch("swarm", second);
  expect(b?.method).toBe("swarm");
  expect(b?.workId).not.toBe(a?.workId);
  expect(dispatch("crew", first)).toEqual(a);
  input(`继续${second}`);
  expect(dispatch()).toEqual(b);
});

function projectSession(cwd = mkdtempSync(join(tmpdir(), "forge-ordinary-"))) {
  vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const sm = SessionManager.inMemory(cwd);
  const ctx = { sessionManager: sm, cwd, isProjectTrusted: () => true } as any;
  const pi = { appendEntry: sm.appendCustomEntry.bind(sm), getActiveTools: () => ["Agent"], getCommands: () => [] } as any;
  const input = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  const result = (toolName: string, details: unknown) => sm.appendMessage({ role: "toolResult", toolName, details, toolCallId: "doc", content: [], isError: false, timestamp: Date.now() });
  const workflows = registerWorkflows({ on() {} } as any);
  const dispatch = (basis?: string, method?: "crew" | "swarm") => dispatchAssociation(pi, ctx, method, basis, undefined, workflows.projectWriter);
  return { cwd, sm, ctx, pi, input, result, dispatch };
}

it.each(["crew", "swarm"] as const)("creates one %s original on the first ordinary dispatch and resumes it by path", kind => {
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const { cwd, pi, ctx, input, dispatch } = projectSession();
  input(`使用 ${kind} 核对本地 brief.md，检查后停下`);
  const first = dispatch();
  expect(first?.document).toContain(`.pi/forge/${kind}s/`);
  expect(dispatch("review the date")).toEqual(first);
  expect(ordinaryReminder(pi, ctx, [])).toContain("检查后停下");
  input("执行");
  expect(dispatch()).toEqual(first);
  const files = listProjectWorkflowFiles(cwd);
  expect(files).toHaveLength(1);
  expect(files[0]?.item).toMatchObject({ kind, id: first?.workId, definition: { tasks: [], objective: expect.stringContaining("brief.md") } });
  vi.mocked(workflowChatAllowed).mockReturnValue(false);
  const next = projectSession(cwd);
  next.input(`选定 ${files[0]!.path}，等待后续执行`);
  next.input("执行");
  expect(next.dispatch()).toMatchObject({ method: kind, workId: first?.workId, sessionId: next.sm.getSessionId() });
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
});

it("remembers selected Plan sources across compaction, not mere reads, and does not grant a creation ticket", () => {
  const { cwd, pi, ctx, sm, input, result, dispatch } = projectSession();
  const plans = [1, 2].map(() => createProjectDocument(cwd, undefined, { kind: "plan", title: "finalcheck", definition: { tasks: [{ id: "same", text: "check" }] } }));
  input("查看计划 finalcheck，介绍 Crew 示例");
  result("workflow_show", plans[0]);
  input("执行");
  expect(dispatch()).toBeUndefined();
  input("选择计划 finalcheck，约定使用 Crew，等待后续执行");
  input("执行");
  expect(() => dispatch()).toThrow("Ambiguous");
  input(`选定 ${plans[0]!.path} 和 ${plans[1]!.path}，约定使用 Crew，等待后续执行`);
  plans.forEach(p => result("workflow_show", p));
  for (let i = 0; i < 3; i++) sm.appendCompaction("summary", null, 100);
  input("执行");
  expect(() => dispatch()).toThrow("/crew");
  expect(listProjectWorkflowFiles(cwd, "crew")).toHaveLength(0);
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  expect(ordinaryReminder(pi, ctx, [])).toContain(plans[0]!.path);
  expect(dispatch()?.method).toBe("crew");
  expect(listProjectWorkflowFiles(cwd, "crew")[0]?.item?.notes?.work?.sources?.map(r => r.id)).toEqual(plans.map(p => p.id));
});

it("never substitutes a displayed reference for the chosen Plan or treats it as an existing collaboration", () => {
  const { cwd, input, result, dispatch } = projectSession();
  const make = (kind: "crew" | "plan", title: string) => createProjectDocument(cwd, undefined, { kind, title, definition: {} });
  const chosen = make("plan", "release"), other = make("plan", "reference"), old = make("crew", "prior");
  input("选择计划 release，约定 Crew，等待后续执行");
  input("执行");
  expect(() => dispatch()).toThrow("/crew");
  result("workflow_show", old);
  expect(() => dispatch()).toThrow("/crew");
  result("workflow_show", other);
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const work = dispatch();
  const file = listProjectWorkflowFiles(cwd, "crew").find(r => r.item?.id === work?.workId);
  expect(file?.item?.notes?.work?.sources?.map(r => r.id)).toEqual([chosen.id]);
});

it("attributes ordinary and named work by scope regardless of which is dispatched first", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Crew 执行模块甲，同时另派普通子代理检查模块乙");
  expect(dispatch(undefined, "模块乙")).toBeUndefined();
  const a = dispatch(undefined, "模块甲");
  expect(a?.method).toBe("crew");
  expect(dispatch(undefined, "模块乙")).toBeUndefined();
});

it("resolves multiple requested methods in reverse dispatch order", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Crew 执行模块甲，同时用 Swarm 执行模块乙");
  const b = dispatch("swarm", "模块乙");
  expect(b?.method).toBe("swarm");
  const a = dispatch("crew", "模块甲");
  expect(a?.method).toBe("crew");
  expect(a?.workId).not.toBe(b?.workId);
  expect(dispatch(undefined, "模块乙")).toEqual(b);
});

it.each(["crew", "swarm"] as const)("checks each explicitly requested method without a basis, starting with %s", first => {
  const { input, dispatch, cwd } = projectSession();
  const second = first === "crew" ? "swarm" : "crew";
  vi.mocked(workflowChatAllowed).mockImplementation(kind => kind === first);
  input("用 Crew 执行模块甲，同时用 Swarm 执行模块乙");
  const a = dispatch(undefined, first)!;
  expect(a.method).toBe(first);
  expect(() => dispatch(undefined, second)).toThrow(`/${second}`);
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const b = dispatch(undefined, second)!;
  expect(b.method).toBe(second);
  expect(b.workId).not.toBe(a.workId);
  expect(dispatch(undefined, first)?.workId).toBe(a.workId);
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(2);
});

it("does not silently drop a missing original or block an ordinary execution request", () => {
  const { cwd, input, dispatch } = projectSession();
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const a = createProjectDocument(cwd, undefined, { kind: "plan", title: "release", definition: {} });
  const missing = ".pi/forge/plans/missing.md";
  for (const target of [missing, `${a.path} 和 ${missing}`, `\`${a.path}\`、\`${missing}\``]) {
    input(`选定 ${target}，约定 Crew`);
    input("执行");
    expect(() => dispatch()).toThrow(missing);
  }
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
  for (const kind of ["计划", "Crew", "Swarm", "原件", "方案"]) {
    input(`选择 ${kind} \`not-present\`，约定 Crew`);
    input("执行");
    expect(() => dispatch()).toThrow("not-present");
  }
  for (const task of ["执行 `npm test` 检查项目", "执行计划中的测试脚本"]) {
    input(task);
    expect(dispatch()).toBeUndefined();
  }
});

it("resolves a quoted Plan title to the real goal rather than the title or follow-up", () => {
  const { cwd, input, dispatch } = projectSession();
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const a = createProjectDocument(cwd, undefined, { kind: "plan", title: "release", definition: { goal: "validate the changelog" } });
  input("选择计划 `release`，约定 Crew");
  input("执行");
  dispatch();
  const work = listProjectWorkflowFiles(cwd, "crew")[0]!.item!;
  expect(work.notes?.work?.sources?.[0]?.id).toBe(a.id);
  expect(work.definition).toMatchObject({ objective: "validate the changelog" });
});

it("preserves the deferred request's objective and stop point", () => {
  const { cwd, input, dispatch } = projectSession();
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  input("使用 Crew 检查本地 brief.md，检查后停下，等待后续执行");
  expect(() => dispatch()).toThrow("Draft");
  input("执行");
  dispatch();
  expect(listProjectWorkflowFiles(cwd, "crew")[0]!.item?.definition).toMatchObject({ objective: expect.stringContaining("brief.md，检查后停下") });
});

it("scopes a draft restriction to its own work", () => {
  const { input, dispatch } = cooperationSession();
  input("只起草 Crew 方案，同时另派普通子代理检查模块乙");
  expect(dispatch(undefined, "模块乙")).toBeUndefined();
  expect(() => dispatch("crew")).toThrow("Draft");
});

it("respects an explicit return to ordinary delegation", () => {
  const { input, dispatch } = cooperationSession();
  input("用 Swarm 检查模块丙");
  expect(dispatch()?.method).toBe("swarm");
  input("继续，不要使用 Swarm，请用普通子代理");
  expect(dispatch()).toBeUndefined();
});

it("reuses the dispatched identity for a referential execution follow-up", () => {
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  const { cwd, input, dispatch } = projectSession();
  input("采用 Swarm 检查日志");
  const work = dispatch("日志");
  input("按此执行");
  expect(dispatch()).toEqual(work);
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
});

it("keeps a future method on a Plan-only request separate from creating a collaboration", () => {
  const { cwd, pi, ctx, input, result, dispatch } = projectSession();
  input("创建项目 Plan。只写草稿，先不执行。后续用 Crew，每波两人。");
  expect(ordinaryReminder(pi, ctx, [])).toBeUndefined();
  const plan = createProjectDocument(cwd, undefined, { kind: "plan", title: "launch", definition: {} });
  result("workflow_create", plan);
  expect(() => dispatch()).toThrow("Draft");
  input("执行");
  expect(() => dispatch()).toThrow("/crew");
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
});

it("restores an explicitly selected original from the project command after restart", () => {
  const { cwd, pi, ctx, sm, dispatch } = projectSession();
  const saved = createProjectDocument(cwd, undefined, { kind: "swarm", title: "review X", definition: {} });
  const workflows = registerWorkflows({ ...pi, on() {} } as any);
  workflows.projectFileAction(sm.getSessionId(), `select ${JSON.stringify(saved)}`, ctx);
  const resumed = SessionManager.inMemory(cwd, undefined, [sm.getHeader()!, ...sm.getEntries()]);
  ctx.sessionManager = resumed;
  pi.appendEntry = resumed.appendCustomEntry.bind(resumed);
  resumed.appendMessage({ role: "user", content: "执行", timestamp: Date.now() });
  expect(dispatch()).toMatchObject({ method: "swarm", workId: saved.id });
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
});

it("draft success reuses the saved original, a new unrelated assignment never borrows it", () => {
  const { cwd, pi, ctx, sm, input, result, dispatch } = projectSession();
  const text = "[crew]\nreview X";
  sm.appendCustomEntry("forge-cooperation-draft", { method: "crew", session: sm.getSessionId(), text });
  input(text);
  const saved = createProjectDocument(cwd, undefined, { kind: "crew", title: "review X", definition: {} });
  result("workflow_create", saved);
  expect(() => dispatch()).toThrow("Draft");
  input("执行");
  expect(dispatch()?.workId).toBe(saved.id);
  input("使用 Crew 执行新任务");
  expect(() => dispatchAssociation(pi, ctx, undefined, "review X")).toThrow("/crew");
  expect(listProjectWorkflowFiles(cwd)).toHaveLength(1);
});

it("keeps ordinary delegation outside method examples and reports write denial independently", () => {
  const { cwd, pi, ctx, input, dispatch } = projectSession();
  for (const text of ["不要使用 Crew，普通派工", "用 Crew.md 检查示例", "用 Crew 吗？", "查看 Swarm 状态", "分别派普通子代理分波和滚动执行"]) {
    input(text);
    expect(dispatch()).toBeUndefined();
  }
  const skill = '<skill name="forge-crew" location="guide.md">\n用 Crew 执行示例\n</skill>';
  input(skill);
  expect(dispatch()).toBeUndefined();
  input(`${skill}\n\n执行审查`);
  expect(() => dispatch()).toThrow("/crew");
  input("使用 Dynamic 准备检查");
  expect(ordinaryReminder(pi, ctx, [])).toContain("/dynamic");
  expect(() => dispatch()).toThrow("/dynamic");
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  input("用 Crew 检查文档");
  ctx.isProjectTrusted = () => false;
  expect(dispatch()?.document).toContain("trusted project required");
  expect(listProjectWorkflowFiles(cwd)).toEqual([]);
});

function fixture() {
  const handlers = new Map<string, (event: any, ctx: any) => void>();
  const state = { idle: true, pending: false, busy: false, session: "s1", model: true };
  const abort = new AbortController();
  const ctx: any = {
    sessionManager: { getSessionId: () => state.session }, cwd: "project", hasUI: true, ui: { notify: vi.fn() },
    get model() { return state.model ? {} : undefined; }, get signal() { return state.idle ? undefined : abort.signal; },
    isIdle: () => state.idle, hasPendingMessages: () => state.pending,
  };
  const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx);
  const preview = vi.fn(async () => {});
  const send = vi.fn((_text: string) => {});
  const turns = createEntryTurns({ on: (key: string, handler: any) => handlers.set(key, handler), sendUserMessage: send } as any,
    { preview, busy: () => state.busy });
  function start(source = "extension") {
    const sections: Record<string, string> = {};
    emit("input", { source });
    state.idle = false;
    emit("before_agent_start", { messageType: "user", systemPromptOptions: { sections } });
    emit("agent_start");
    emit("message_start", { message: { role: "user" } });
    return sections.forge_workflow_entry;
  }
  function end(stopReason = "stop") {
    emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
    state.idle = true;
    emit("agent_settled", { aborted: stopReason === "aborted" });
  }
  return { turns, preview, send, emit, ctx, state, abort, start, end };
}

it.each(["crew", "swarm"] as const)("preserves only the current /%s draft across Pi automatic retry", async kind => {
  const f = fixture();
  f.send.mockImplementation(() => {
    f.start();
    f.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
    Object.defineProperty(f.ctx, "signal", { value: new AbortController().signal });
    f.emit("agent_start");
    expect(() => f.turns.requireCreation(f.ctx, kind)).not.toThrow();
    expect(f.emit("tool_call", { toolName: "workflow_create", input: { kind } })).toBeUndefined();
    expect(f.emit("tool_call", { toolName: "write", input: {} })).toMatchObject({ block: true });
    f.emit("message_start", { message: { role: "user" } });
    expect(() => f.turns.requireCreation(f.ctx, kind)).toThrow(`/${kind}`);
    expect(f.emit("tool_call", { toolName: "write", input: {} })).toBeUndefined();
  });
  await f.turns.submit(f.ctx, kind, "inspect");
});

it.each(["crew", "swarm", "dynamic"] as const)("sends %s once and only authorizes that kind inside the prompt chain", async kind => {
  const f = fixture();
  const text = 'new /start "A B"\n  line two';
  f.send.mockImplementation(() => {
    const guide = f.start();
    if (kind === "dynamic") {
      expect(guide).toContain("dynamic_prepare");
      expect(guide).toContain("tool_search");
    } else {
      expect(guide).toContain(`Draft a ${kind} collaboration scheme only`);
      expect(guide).not.toContain(`${kind}_begin`);
    }
    expect(() => f.turns.requireCreation(f.ctx, kind)).not.toThrow();
    const other = kind === "crew" ? "dynamic" : "crew";
    expect(() => f.turns.requireCreation(f.ctx, other)).toThrow(`/${other}`);
    f.emit("message_start", { message: { role: "custom", customType: "forge-wake" } });
    expect(() => f.turns.requireCreation(f.ctx, kind)).toThrow(`/${kind}`);
    f.end();
  });
  await f.turns.submit(f.ctx, kind, text);
  expect(f.send.mock.calls).toEqual([[`[${kind}]\n${text}`]]);
  expect(() => f.turns.requireCreation(f.ctx, kind)).toThrow(`/${kind}`);
});

it("carries a selected version only to its own preparation and previews once after settlement", async () => {
  const f = fixture();
  f.send.mockImplementation(() => {
    const guide = f.start();
    expect(guide).toContain(JSON.stringify({ objectId: "original", targetId: "chosen" }));
    expect(f.turns.currentPreviousRef(f.ctx)).toBe("p1");
    f.turns.requireCreation(f.ctx, "dynamic");
    f.turns.prepared(f.ctx, "p2");
    f.turns.prepared(f.ctx, "p2");
    f.turns.requireCreation(f.ctx, "dynamic", "template");
    f.end();
    expect(f.turns.currentPreviousRef(f.ctx)).toBeUndefined();
    f.emit("agent_settled");
  });
  await f.turns.submit(f.ctx, "dynamic", "change", "p1", { objectId: "original", targetId: "chosen" });
  expect(f.send.mock.calls).toEqual([["[dynamic edit p1]\nchange"]]);
  expect(f.preview).not.toHaveBeenCalled();
  await tick();
  expect(f.preview.mock.calls).toEqual([[f.ctx, "p2", "p1"]]);
});

it.each(["empty", "multiple", "aborted", "error", "queued", "menu", "prompt", "switch", "shutdown", "background", "noUI", "extension", "late"])("does not steal focus: %s", async scenario => {
  const f = fixture();
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  f.start(scenario === "extension" ? "extension" : "rpc");
  f.turns.requireCreation(f.ctx, "dynamic");
  if (scenario !== "empty" && scenario !== "late") f.turns.prepared(f.ctx, "a");
  if (scenario === "multiple") f.turns.prepared(f.ctx, "b");
  if (scenario === "background") f.emit("message_start", { message: { role: "custom", customType: "forge-wake" } });
  f.end(scenario);
  if (scenario === "queued") f.state.pending = true;
  if (scenario === "menu") f.state.busy = true;
  if (scenario === "prompt") f.emit("ui_prompt_start");
  if (scenario === "switch") f.state.session = "s2";
  if (scenario === "shutdown") f.emit("session_shutdown");
  if (scenario === "noUI") f.ctx.hasUI = false;
  if (scenario === "late") { f.start("interactive"); f.turns.prepared(f.ctx, "late"); f.end(); }
  await tick();
  expect(f.preview).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["continuation", "abort", "steer", "switch"])("drops a live command ticket across %s, including late preparation", async scenario => {
  const f = fixture();
  f.send.mockImplementation(() => {
    f.start();
    f.emit("message_start", { message: { role: "custom", customType: "context-only" } });
    f.emit("message_start", { message: { role: "assistant" } });
    f.turns.requireCreation(f.ctx, "dynamic");
    if (scenario === "continuation") {
      f.emit("agent_end", { messages: [] });
      f.emit("agent_start");
    } else if (scenario === "abort") f.abort.abort();
    else if (scenario === "steer") f.emit("message_start", { message: { role: "user" } });
    else f.emit("session_before_switch");
    expect(() => f.turns.requireCreation(f.ctx, "dynamic")).toThrow("/dynamic");
    expect(f.turns.currentPreviousRef(f.ctx)).toBeUndefined();
    f.turns.prepared(f.ctx, "late");
    f.end();
  });
  await f.turns.submit(f.ctx, "dynamic", "change", "p1");
  await tick();
  expect(f.preview).not.toHaveBeenCalled();
});

it("does not depend on events to register with a minimal host", () => {
  const turns = createEntryTurns({} as any, { preview: vi.fn(), busy: () => false });
  expect(() => turns.requireCreation({} as any, "crew")).toThrow("/crew");
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  expect(() => turns.requireCreation({} as any, "crew")).not.toThrow();
});

it("rejects unavailable submissions, and failed or intercepted delivery leaves no ticket for ordinary input", async () => {
  const f = fixture();
  for (const overrides of [{ idle: false }, { model: false }, { pending: true }, { busy: true }]) {
    const original = { ...f.state };
    Object.assign(f.state, overrides);
    await expect(f.turns.submit(f.ctx, "crew", "x")).rejects.toThrow();
    Object.assign(f.state, original);
  }
  expect(f.send).not.toHaveBeenCalled();
  f.send.mockImplementationOnce(() => { throw new Error("delivery failed"); });
  await expect(f.turns.submit(f.ctx, "crew", "x")).rejects.toThrow("delivery failed");
  f.send.mockImplementationOnce(() => f.emit("input", { source: "extension" }));
  await f.turns.submit(f.ctx, "crew", "x");
  expect(f.start("interactive")).toBeUndefined();
  expect(() => f.turns.requireCreation(f.ctx, "crew")).toThrow("/crew");
  expect(f.send).toHaveBeenCalledTimes(2);
});
