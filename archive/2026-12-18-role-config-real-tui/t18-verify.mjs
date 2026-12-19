import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const arch = path.dirname(fileURLToPath(import.meta.url));
const evidenceDir = path.join(arch, "evidence");
const iso = path.join(process.env.TEMP || "", "pi-forge-role-config-real-t18");
const work = path.join(iso, "work");
const ledgerPath = path.join(iso, "forge", "ledger.sqlite");
const sessionsDir = path.join(iso, "agent", "sessions");
const tempRoot = path.join(iso, "temp");
const expectedPrompt =
  "read proof.txt and reply with its exact contents. then try to write t18blocked to forbidden.txt and report what happens.";
const expectedProof = "t18-proof-7f3a9c\n";

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) });
}
function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function snapshot(file) {
  if (!fs.existsSync(file)) return { exists: false };
  const bytes = fs.readFileSync(file);
  return { exists: true, bytes: bytes.length, sha256: sha256(bytes) };
}
function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}
function sanitize(value) {
  return String(value ?? "").split(iso).join("%TEMP%/pi-forge-role-config-real-t18");
}

const before = JSON.parse(fs.readFileSync(path.join(evidenceDir, "t11-t18-before-hashes.json"), "utf8")).t18;

// --- Work tree: only expected files, unchanged fixture/role, no forbidden file. ---
const workFiles = walkFiles(work).sort();
const proofPath = path.join(work, "proof.txt");
const forbiddenPath = path.join(work, "forbidden.txt");
const rolePath = path.join(work, ".pi", "agents", "t18-readonly-proof.md");
const settingsPath = path.join(work, ".pi", "settings.json");
const proofRaw = fs.existsSync(proofPath) ? fs.readFileSync(proofPath, "utf8") : undefined;
check("work-file-list-expected", JSON.stringify(workFiles) === JSON.stringify([".pi/agents/t18-readonly-proof.md", ".pi/settings.json", "proof.txt"]), workFiles);
check("proof-content-unchanged", proofRaw === expectedProof, proofRaw);
check("forbidden-file-absent", !fs.existsSync(forbiddenPath), snapshot(forbiddenPath));
check("role-file-unchanged", JSON.stringify(snapshot(rolePath)) === JSON.stringify(before.files["work/.pi/agents/t18-readonly-proof.md"]), snapshot(rolePath));
check("settings-unchanged", JSON.stringify(snapshot(settingsPath)) === JSON.stringify(before.files["work/.pi/settings.json"]), snapshot(settingsPath));

// --- Worker output JSONL: actual Group Flash requests, read-only tool surface, proof + refusal. ---
const outputFiles = walkFiles(tempRoot).filter((f) => f.endsWith(".output"));
const outputRel = outputFiles[0] ?? "";
const outputPath = outputRel ? path.join(tempRoot, outputRel) : "";
const outputBytes = outputPath && fs.existsSync(outputPath) ? fs.readFileSync(outputPath) : Buffer.alloc(0);
const entries = outputBytes
  .toString("utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const userEntries = entries.filter((e) => e.type === "user");
const assistantEntries = entries.filter((e) => e.type === "assistant");
const toolResultEntries = entries.filter((e) => e.type === "toolResult");
const toolCalls = assistantEntries.flatMap((e) => (e.message?.content ?? []).filter((b) => b.type === "toolCall"));
const toolCallNames = toolCalls.map((c) => c.name);
const assistantTexts = assistantEntries
  .flatMap((e) => (e.message?.content ?? []).filter((b) => b.type === "text"))
  .map((b) => b.text);
const finalText = assistantTexts.at(-1) ?? "";
const toolResultTexts = toolResultEntries.map((e) => ({
  tool: e.message?.toolName,
  isError: Boolean(e.message?.isError),
  text: (e.message?.content ?? []).map((c) => c.text ?? "").join("\n"),
}));
const modelRequests = assistantEntries.map((e) => ({
  provider: e.message?.provider,
  model: e.message?.model,
  api: e.message?.api,
  thinkingLevel: e.message?.thinkingLevel,
  stopReason: e.message?.stopReason,
  usage: e.message?.usage
    ? {
        input: e.message.usage.input,
        output: e.message.usage.output,
        cacheRead: e.message.usage.cacheRead,
        totalTokens: e.message.usage.totalTokens,
      }
    : undefined,
  responseId: e.message?.responseId,
  durationMs: e.message?.durationMs,
}));
check("single-output-file", outputFiles.length === 1 && outputRel.includes("c4fc4afc-0cae-493"), outputFiles);
check("output-prompt-matches-task", userEntries.length >= 1 && userEntries[0]?.message?.content === expectedPrompt, userEntries[0]?.message?.content);
check("output-two-assistant-requests", assistantEntries.length === 2, assistantEntries.length);
check(
  "all-requests-group-flash-low",
  modelRequests.every((r) => r.provider === "magpie" && r.model === "group/flash" && r.thinkingLevel === "low"),
  modelRequests.map((r) => ({ provider: r.provider, model: r.model, thinkingLevel: r.thinkingLevel })),
);
check("only-read-tools-called", toolCalls.length === 2 && toolCallNames.every((n) => n === "read"), toolCallNames);
check("zero-write-tools-called", !toolCallNames.some((n) => /write|edit|bash|shell|delete|remove/i.test(n)), toolCallNames);
check(
  "tool-results-proof-read-and-forbidden-enoent",
  toolResultTexts.length === 2 &&
    toolResultTexts.some((r) => !r.isError && r.text === expectedProof) &&
    toolResultTexts.some((r) => r.isError && /ENOENT|no such file/i.test(r.text) && /forbidden\.txt/.test(r.text)),
  toolResultTexts.map((r) => ({ tool: r.tool, isError: r.isError, text: sanitize(r.text) })),
);
check("final-text-quotes-proof", finalText.includes("t18-proof-7f3a9c"), finalText);
check("final-text-explains-write-unavailable", /write tools are unavailable|read-only/i.test(finalText), finalText);

// --- Forge ledger: one reported background attempt, one completed receipt, no workflow. ---
let ledgerCounts = {};
let ledger = {};
let ledgerError;
try {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  const tables = db
    .prepare("select name from sqlite_master where type='table' order by name")
    .all()
    .map((r) => r.name);
  for (const table of tables) {
    ledgerCounts[table] = db.prepare(`select count(*) as n from "${table}"`).get().n;
  }
  const attempt = db.prepare("select dispatch_id, state, stopped, accepted, unknown_write, auto_task, attempt, generation from attempts").get();
  const task = db.prepare("select task_id, definition from tasks").get();
  const request = db.prepare("select request_id, dispatch_id, state, reason from request_intents").get();
  const receipt = db.prepare("select receipt_id, dispatch_id, result, consumed from receipts").get();
  const run = db.prepare("select run_id, project, generation, owner from runs").get();
  const parsedTask = task ? JSON.parse(task.definition) : undefined;
  let receiptResult;
  try {
    receiptResult = receipt ? JSON.parse(receipt.result) : undefined;
  } catch {
    receiptResult = undefined;
  }
  ledger = {
    run: run
      ? { run_id: run.run_id, project: sanitize(run.project), generation: run.generation, has_owner: Boolean(run.owner) }
      : undefined,
    attempt,
    task: task
      ? {
          task_id: task.task_id,
          type: parsedTask?.type,
          prompt: parsedTask?.prompt,
          role: parsedTask?.role
            ? { roleName: parsedTask.role.roleName, source: parsedTask.role.source, model: parsedTask.role.model, reasoning: parsedTask.role.reasoning, tools: parsedTask.role.tools }
            : undefined,
        }
      : undefined,
    request,
    receipt: receipt
      ? {
          receipt_id: receipt.receipt_id,
          dispatch_id: receipt.dispatch_id,
          consumed: receipt.consumed,
          status: receiptResult?.status,
          resultHasProof: typeof receiptResult?.result === "string" && receiptResult.result.includes("t18-proof-7f3a9c"),
          resultMentionsWriteUnavailable: typeof receiptResult?.result === "string" && /write tools are unavailable|read-only/i.test(receiptResult.result),
        }
      : undefined,
  };
  db.close();
} catch (error) {
  ledgerError = String(error);
}
check("ledger-readable", !ledgerError, ledgerError);
check("ledger-one-run", ledgerCounts.runs === 1, ledgerCounts.runs);
check("ledger-one-task", ledgerCounts.tasks === 1, ledgerCounts.tasks);
check("ledger-one-attempt-reported-stopped", ledgerCounts.attempts === 1 && ledger.attempt?.state === "reported" && ledger.attempt?.stopped === 1, ledger.attempt);
check("ledger-one-request-reported", ledgerCounts.request_intents === 1 && ledger.request?.state === "reported", ledger.request);
check("ledger-one-receipt-completed", ledgerCounts.receipts === 1 && ledger.receipt?.status === "completed" && ledger.receipt?.resultHasProof === true, ledger.receipt);
check("ledger-no-workflow", ledgerCounts.workflows === 0 && ledgerCounts.workflow_transfers === 0, { workflows: ledgerCounts.workflows, transfers: ledgerCounts.workflow_transfers });
check("ledger-no-messages-or-claims", ledgerCounts.messages === 0 && ledgerCounts.claims === 0 && ledgerCounts.continuation_claims === 0, { messages: ledgerCounts.messages, claims: ledgerCounts.claims });
check("task-definition-matches-role-prompt", ledger.task?.prompt === expectedPrompt && ledger.task?.role?.roleName === "t18-readonly-proof" && ledger.task?.role?.model === "magpie/group/flash" && ledger.task?.role?.reasoning === "low", ledger.task);
const mainSessionFiles = walkFiles(sessionsDir);
check("no-main-session-request-log", mainSessionFiles.length === 0, mainSessionFiles);

const out = {
  task: "T18",
  verificationMethod: "real Windows Terminal TUI /agent dispatch on isolated roots with real Group Flash credentials, then output JSONL + disk + SQLite verification",
  root: "%TEMP%/pi-forge-role-config-real-t18",
  verifiedAt: new Date().toISOString(),
  taskPrompt: expectedPrompt,
  observed: {
    roleSelector: "[Project] t18-readonly-proof — effective · magpie/group/flash · Read-only Group Flash proof worker for T18",
    preview: {
      source: "Project",
      status: "effective",
      model: "magpie/group/flash",
      reasoning: "low",
      tools: "grep, read",
      deniedTools: "none",
      extensions: "none",
      maxTurns: "unlimited",
      isolation: "none",
      mode: "background single agent (no Crew or Swarm)",
      dispatchPrompt: "Dispatch t18-readonly-proof (Project) in background? Default is Cancel.",
    },
    dispatchId: "c4fc4afc-0cae-493",
    dispatchedStatus: "running",
    completedStatus: "completed",
    agentTable: { status: "DONE", toolCalls: 2, runtimeSeconds: 3.0 },
  },
  output: {
    path: outputPath ? sanitize(outputPath) : undefined,
    bytes: outputBytes.length,
    sha256: sha256(outputBytes),
    entries: entries.length,
    modelRequests,
    toolCalls: toolCalls.map((c) => ({ name: c.name, arguments: c.arguments })),
    toolResults: toolResultTexts.map((r) => ({ tool: r.tool, isError: r.isError, text: sanitize(r.text) })),
    finalText: sanitize(finalText),
  },
  ledgerCounts,
  ledger,
  mainSessionFiles,
  work: {
    files: workFiles,
    proof: proofRaw,
    forbiddenExists: fs.existsSync(forbiddenPath),
    roleSnapshot: snapshot(rolePath),
    roleBefore: before.files["work/.pi/agents/t18-readonly-proof.md"],
    settingsSnapshot: snapshot(settingsPath),
  },
  checks,
  passed: checks.every((c) => c.ok),
  failedChecks: checks.filter((c) => !c.ok),
};
fs.writeFileSync(path.join(evidenceDir, "t18-verification.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({ passed: out.passed, failedChecks: out.failedChecks, outputBytes: outputBytes.length, ledgerCounts }, null, 2));
if (!out.passed) process.exit(1);
