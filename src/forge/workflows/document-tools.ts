import { Type, type Static } from "@sinclair/typebox";
import type { ProjectDocumentInput, ProjectDocumentPatch } from "./project-work.js";
import type { ProjectFileKind, WorkNotes } from "./project-workflow-files.js";

const strict = { additionalProperties: false };
const text = Type.String({ minLength: 1 });
const optional = Type.Optional;
const lines = Type.Array(text);
const kinds = ["plan", "crew", "swarm", "goal"];
const source = Type.Object({
  kind: Type.String({ enum: ["plan", "file", "openspec"] }), id: text, task: optional(text), entry: optional(text),
  revision: optional(Type.Union([Type.String(), Type.Integer()])),
  digest: optional(Type.String({ description: "Optional. Plan accepts workflow_show file digest; stores definition digest." })),
}, strict);
const task = {
  id: optional(text), role: optional(text), wave: optional(Type.Integer({ minimum: 1 })), dependsOn: optional(lines),
  acceptance: optional(lines), done: optional(Type.Boolean()), evidence: optional(lines),
};
const fields = {
  context: optional(Type.String()), approach: optional(Type.String()), risks: optional(Type.String()), acceptance: optional(lines),
  nonGoals: optional(lines), requirements: optional(lines), checkPurposes: optional(lines),
  maxTurns: optional(Type.Integer({ minimum: 1 })), maxMinutes: optional(Type.Number({ exclusiveMinimum: 0 })), stopConditions: optional(lines),
  stopPoint: optional(Type.String()), sources: optional(Type.Array(source)), feedback: optional(lines), reason: optional(text),
};
const ref = { path: text, digest: text };
export const documentSchemas = {
  create: Type.Object({ kind: Type.String({ enum: kinds }), title: text, goal: text, ...fields,
    tasks: optional(Type.Array(Type.Object({ ...task, text }, strict))),
  }, strict),
  update: Type.Object({ ...ref, patch: Type.Object({ title: optional(text), goal: optional(text), ...fields,
    tasks: optional(Type.Array(Type.Object({ ...task, text: optional(text), remove: optional(Type.Literal(true)) }, strict), { minItems: 1 })),
    closed: optional(Type.Boolean()), results: optional(lines),
  }, { ...strict, minProperties: 1 }) }, strict),
  list: Type.Object({ scope: optional(Type.String({ enum: ["project", "session"] })), search: optional(Type.String()),
    kind: optional(Type.String({ enum: [...kinds, "dynamic", "template"] })), status: optional(Type.String({ enum: ["open", "completed", "archived", "all"] })),
    offset: optional(Type.Integer({ minimum: 0 })), limit: optional(Type.Integer({ minimum: 1, maximum: 100 })),
  }, strict),
  show: Type.Object({ path: optional(text), object: optional(text) }, { ...strict, oneOf: [{ required: ["path"] }, { required: ["object"] }] }),
  validate: Type.Object({ path: text }, strict),
  archive: Type.Object(ref, strict),
};

type Patch = Static<typeof documentSchemas.update>["patch"];
export function documentFields(kind: ProjectFileKind, input: Patch): ProjectDocumentPatch {
  const { title, goal, tasks, stopPoint, closed, results, sources, feedback, reason, ...fields } = input;
  const definition: Record<string, unknown> = { ...fields };
  const notes: WorkNotes = {};
  if (kind !== "goal" && (fields.maxMinutes !== undefined || fields.maxTurns !== undefined || fields.stopConditions))
    throw Error("maxMinutes, maxTurns and stopConditions are Goal fields only");
  if (kind !== "plan" && (fields.nonGoals || fields.requirements || fields.checkPurposes))
    throw Error("nonGoals, requirements and checkPurposes are Plan fields only");
  if (goal !== undefined) definition[kind === "plan" ? "goal" : kind === "goal" ? "description" : "objective"] = goal;
  if (tasks) {
    if (kind === "goal") throw Error("Goal has no tasks; use stopConditions");
    definition.tasks = tasks.map(({ role, text, dependsOn, ...row }, i) => {
      if (row.remove && (!row.id || Object.keys(tasks[i]).length !== 2)) throw Error(`tasks[${i}]: remove needs only id and remove`);
      if (kind === "plan") {
        if (role || row.wave !== undefined || dependsOn || row.acceptance) throw Error(`tasks[${i}]: role, wave, dependsOn and task acceptance are collaboration fields`);
        return { ...row, ...(text !== undefined && { text }) };
      }
      return { ...row, ...(text !== undefined && { description: text }), ...(role !== undefined && { agent: role }), ...(dependsOn && { dependencies: dependsOn }) };
    });
  }
  if (stopPoint !== undefined) notes.stopPoint = stopPoint;
  if (closed !== undefined) notes.closed = closed;
  if (results) notes.results = results;
  if (sources || feedback || reason) notes.work = {
    ...(sources && { sources: sources as NonNullable<WorkNotes["work"]>["sources"] }), ...(feedback && { feedback }), ...(reason && { reason }),
  };
  return { title, definition, notes };
}

export function newDocument({ kind, title, ...fields }: Static<typeof documentSchemas.create>): ProjectDocumentInput {
  const { definition, notes } = documentFields(kind as ProjectFileKind, fields);
  return { kind: kind as ProjectDocumentInput["kind"], title, definition: definition!, notes };
}
