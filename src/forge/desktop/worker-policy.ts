/**
 * Worker desktop-tool eligibility. Pure and subtractive: role denial,
 * read-only/empty surfaces, strict file scope, explicit fixed tool lists and
 * explicit denials can only remove desktop tools; nothing here expands access.
 */

export const WORKER_DESKTOP_TOOL_NAMES = ["computer", "computer_status"] as const;

export interface WorkerDesktopPolicyInput {
  /** false means the role explicitly opted out (undefined defaults to enabled). */
  computerUse?: boolean;
  toolNames: readonly string[];
  toolsSpecified: boolean;
  disallowedTools?: readonly string[];
  isReadOnly: boolean;
  scopedFiles?: boolean;
}

export function selectWorkerDesktopTools(input: WorkerDesktopPolicyInput): string[] {
  if (input.computerUse === false) return [];
  if (input.isReadOnly || input.scopedFiles) return [];
  if (input.toolNames.length === 0) return [];
  const disallowed = new Set((input.disallowedTools ?? []).map((name) => String(name).trim()).filter(Boolean));
  if (disallowed.has("*")) return [];
  const candidates = WORKER_DESKTOP_TOOL_NAMES.filter((name) => !disallowed.has(name));
  if (input.toolsSpecified) {
    const declared = new Set(input.toolNames);
    return candidates.filter((name) => declared.has(name));
  }
  return [...candidates];
}
