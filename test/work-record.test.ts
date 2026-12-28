import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import { portableWorkflowState, listProjectWorkflowFiles } from "../src/forge/workflows/project-workflow-files.js";
import { resolveWorkRecord } from "../src/forge/workflows/work-record.js";
import { fixture } from "./workflow-admission-fixture.js";

it.each(["crew", "swarm"])("persists %s arrangements separately from feedback and checks explicit links", mode => {
  const f = fixture(), root = canonicalClaimPath(f.directory);
  f.ledger.attachFiles(f.runId, () => root);
  const tasks = [{id:"review", description:"review", dependencies:[], acceptance:["report"], agent:"reader", state:"reported",
    attempts:[{ number:1, callId:"unconfirmed", status:"reported", report:"see report.md" }]}];
  expect(resolveWorkRecord(root, tasks, {agreement:"only swarm"}).sources).toBeUndefined();
  expect(listProjectWorkflowFiles(root)).toHaveLength(0);
  const plan = renderPlan({goal:"same",context:"notes",approach:"review",tasks:["task"],risks:"none",acceptance:["report"]},"now");
  const plans = [1,2,3,4,5].flatMap(n => portableWorkflowState({ object:`p${n}`, plan }));
  f.ledger.saveWorkflowFiles(root, plans);
  const dir = path.join(root,"openspec/changes/check");
  mkdirSync(path.join(dir,"specs"),{recursive:true});
  for (const file of ["proposal.md","design.md","tasks.md","specs/spec.md"]) writeFileSync(path.join(dir,file),file);
  writeFileSync(path.join(root,"brief.md"),"review");
  const workRecord = resolveWorkRecord(root, tasks, { agreement:"read only", tentative:["next wave"], feedback:["adjust"], stopPoint:"review report",
    sources:[...plans.slice(0,4).map(p=>({kind:"plan" as const,id:p.id,task:"review",entry:"task-1"})),
      {kind:"file",id:"brief.md"},{kind:"openspec",id:"check"}] });
  expect(() => resolveWorkRecord(root,tasks,{sources:[{kind:"plan",id:"same"}]})).toThrow();
  f.ledger.workflowBind(f.runId,f.ownerGeneration,f.session,"work",JSON.stringify({object:"work",session:f.session,mode,workRecord,
    swarm:{objective:"same",tasks,seats:1,state:"active"}, wave:mode === "crew" ? {review:1}:undefined}));
  const files = listProjectWorkflowFiles(root);
  expect(files).toHaveLength(6);
  const item = files.find(x=>x.item?.kind === mode)?.item;
  expect(item?.notes?.work).toEqual(workRecord);
  expect(item?.notes?.stopPoint).toBe("review report");
  expect(item?.notes?.results?.join(" ")).toContain("stop unconfirmed · see report.md");
  expect(item?.progress).toEqual([]);
  expect(item?.pending).toEqual(["review"]);
  expect(files.filter(x=>x.item?.kind === "plan").every(x=>!x.item?.progress?.length)).toBe(true);
  writeFileSync(path.join(root,"brief.md"),"modified");
  expect(() => resolveWorkRecord(root,tasks,workRecord)).toThrow(/changed/);
});

it("saves only the explicit standalone agreement, never ordinary conversation or a template", () => {
  const f = fixture(), root = canonicalClaimPath(f.directory);
  f.ledger.attachFiles(f.runId, () => root);
  f.ledger.workflowBind(f.runId, f.ownerGeneration, f.session, "chat", JSON.stringify({ object:"chat", session:f.session, rawConversation:"private" }));
  expect(listProjectWorkflowFiles(root)).toHaveLength(0);
  const workRecord = resolveWorkRecord(root, [], {agreement:"Swarm only", stopPoint:"check report.md"});
  f.ledger.workflowBind(f.runId,f.ownerGeneration,f.session,"job",JSON.stringify({object:"job",session:f.session,mode:"swarm",workRecord,
    swarm:{objective:"review",tasks:[],seats:1,state:"active"}}));
  const files = listProjectWorkflowFiles(root);
  expect(files.map(x=>x.item?.kind)).toEqual(["swarm"]);
  expect(files[0]?.item?.notes?.work?.agreement).toBe("Swarm only");
  expect(files[0]?.item?.notes?.stopPoint).toBe("check report.md");
});
