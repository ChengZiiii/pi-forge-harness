import { createHash } from "node:crypto";
import { decode, need, shape, text } from "./data.js";
import type { SourceSpan } from "./typed-compiler.js";

export type SourceDraft = { format: "typescript"; source: string; digest: string };
export type SourcePreparation = { raw: string; draft?: SourceDraft; locations?: Record<string, SourceSpan> };
const digest = (source: string) => createHash("sha256").update(source).digest("hex");

/** Adapt the draft envelope before the existing readCandidate/reviseDynamic path.
 * JSON envelopes pass through byte-for-byte and never load the compiler. */
export async function prepareAuthoringEnvelope(raw: string): Promise<SourcePreparation> {
  const input = decode<Record<string, unknown>>(raw, "draft");
  need(input && typeof input === "object" && !Array.isArray(input), "draft", "expected JSON object encoded once; serialize program and bindings separately");
  if (!Object.hasOwn(input, "format") || input.format === "json") {
    if (input.format === "json") {
      const { format: _, ...rest } = input;
      return { raw: JSON.stringify(rest) };
    }
    return { raw };
  }
  need(input.format === "typescript", "draft.format", "unknown format");
  text(input.program, "draft.program");
  text(input.bindings, "draft.bindings");
  need(!Object.hasOwn(input, "candidate") && !Object.hasOwn(input, "revision"), "draft.program", "source cannot accompany candidate or revision");
  const { compileTypedWorkflow } = await import("./typed-compiler.js");
  const compiled = compileTypedWorkflow(input.program, input.bindings);
  const { format: _, ...rest } = input;
  const adapted = { ...rest, program: compiled.program };
  return { raw: JSON.stringify(adapted), draft: { format: "typescript", source: input.program, digest: digest(input.program) }, locations: compiled.locations };
}

/** An optional source attachment can be stored alongside, never inside, the frozen program. */
export function sourceDraft(source: string): SourceDraft {
  text(source, "source");
  return { format: "typescript", source, digest: digest(source) };
}
export function sourceDraftStatus(saved: SourceDraft, current?: string) {
  shape(saved, "source", ["format", "source", "digest"]);
  need(saved.format === "typescript" && saved.digest === digest(saved.source), "source", "corrupt attachment");
  return { digest: saved.digest, status: current === undefined ? "missing" as const : digest(current) === saved.digest ? "unchanged" as const : "changed" as const };
}
