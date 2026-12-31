import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentConfig, registerAgents } from "./agent-types.js";
import { loadAgentSourceCopiesSync, type AgentSourceCopies } from "./custom-agents.js";
import { resolveRole } from "./forge/role-resolution.js";
import { resolveAgentInvocationConfig, resolveEffectiveModelSelection } from "./invocation-config.js";
import type { AgentRecord } from "./types.js";
import { readAvailableModels, type ModelRegistry } from "./model-resolver.js";
import { clearTrustedProjectRoot, isProjectRootTrusted, setTrustedProjectRoot } from "./project-trust.js";
import { buildRoleTargetSnapshot, findRoleSourceCopy, type RoleTargetContext } from "./role-targets.js";
import { currentTrust } from "./current-trust.js";
import { loadSettings } from "./settings.js";

export interface EffectiveRole {
  name: string;
  source: "project" | "global" | "builtin";
  description: string;
}

function publicSummary(value: string): string {
  // Only frontmatter, never the role body, location or display metadata.
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  // Do not guess where a path starts: CJK punctuation, Markdown and inline
  // code can all adjoin paths without an ASCII word or whitespace boundary.
  if (/[\\/]|\.pi(?:\b|$)/iu.test(text.normalize("NFKC"))) return "";
  return Array.from(text).slice(0, 180).join("");
}

/** Project only the single highest-priority copy. Never retry a lower source on validation failure. */
export function projectEffectiveRoles(copies: AgentSourceCopies, context: RoleTargetContext): EffectiveRole[] {
  const snapshot = buildRoleTargetSnapshot(copies, "", context);
  const roles: EffectiveRole[] = [];
  for (const target of snapshot.targets) {
    if (!target.selectable || target.status !== "effective") continue;
    if (/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[^\S ]/u.test(target.name) ||
        target.name.trim() !== target.name) continue;
    const copy = findRoleSourceCopy(snapshot, target);
    if (!copy || copy.name !== target.name || copy.config.name !== target.name) continue;
    try {
      resolveAgentInvocationConfig(copy.config, {});
      const selection = resolveEffectiveModelSelection({
        ...context, roleName: target.name, agentModel: copy.config.model, agentThinking: copy.config.thinking,
      });
      if (!selection.ok || selection.modelRef !== target.model || selection.modelMode !== target.modelMode ||
          selection.reasoning !== target.reasoning) continue;
    } catch { continue; }
    roles.push({ name: target.name, source: target.source, description: publicSummary(target.description ?? "") });
  }
  return roles;
}

export { currentTrust };

type DispatchSelection = Pick<RoleTargetContext, "explicitModel" | "explicitThinking">;
export function readEffectiveRoles(pi: ExtensionAPI, ctx: ExtensionContext, task?: DispatchSelection) {
  const agentDir = getAgentDir();
  const projectTrusted = currentTrust(ctx, agentDir);
  const copies = loadAgentSourceCopiesSync(ctx.cwd, { agentDir, projectTrusted, strict: true });
  const hostModelOverride = loadSettings(ctx.cwd, { projectTrusted }).subagentModel;
  const parentThinking = ctx.thinkingLevel ?? pi.getThinkingLevel?.();
  // Use one host availability verdict per query, not two registry reads per role.
  const available = readAvailableModels(ctx.modelRegistry);
  const registry: ModelRegistry = {
    getAvailable: () => available.ok ? available.models : [],
    getAll: () => ctx.modelRegistry.getAll(),
    find: (provider, id) => ctx.modelRegistry.find(provider, id),
  };
  const context = { parentModel: ctx.model, parentThinking, registry, hostModelOverride };
  const roles = projectEffectiveRoles(copies, { ...context, ...task });
  return { roles, copies, projectTrusted, context };
}

/** Only execution updates the legacy manager's registry, using the very same parsed objects. */
export function resolveDispatchRole<T extends ExtensionContext>(pi: ExtensionAPI, ctx: T, requested: string, task?: DispatchSelection) {
  const { roles, copies, projectTrusted, context: roleContext } = readEffectiveRoles(pi, ctx, task);
  if (projectTrusted) setTrustedProjectRoot(ctx.cwd);
  else if (isProjectRootTrusted(ctx.cwd)) clearTrustedProjectRoot();
  registerAgents(new Map([...copies.global, ...copies.project].map(copy => [copy.name, copy.config])));
  const role = typeof requested === "string" && roles.find(r => r.name.toLowerCase() === requested.toLowerCase());
  let error: string | undefined;
  if (!role && task && typeof requested === "string") {
    const base = projectEffectiveRoles(copies, roleContext).find(r => r.name.toLowerCase() === requested.toLowerCase());
    const baseCopy = base && copies[base.source].find(c => c.name === base.name);
    if (baseCopy) {
      try {
        resolveAgentInvocationConfig(baseCopy.config, { model: task.explicitModel, thinking: task.explicitThinking });
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
    }
  }
  const config = role && getAgentConfig(role.name);
  const copy = role && copies[role.source].find(c => c.name === role.name);
  // Only preStartCheck binds the dispatch verdict. Keep the live host context:
  // AgentManager rechecks currentTrust on the root owner for every authorization.
  const context = ctx;
  if (!copy || !config || (copy.source === "builtin" ? !config.isDefault : copy.config !== config)) {
    return { context, roles, name: undefined, error };
  }
  const { name, source, contentHash } = copy;
  const cwd = ctx.cwd;
  const session = ctx.sessionManager.getSessionId();
  const agentDir = getAgentDir();
  const registered = JSON.stringify(config);
  const preStartCheck = (): string | void => {
    try {
      if (ctx.cwd !== cwd || getAgentDir() !== agentDir || ctx.sessionManager.getSessionId() !== session ||
          currentTrust(ctx, agentDir) !== projectTrusted) return "Session, workspace or trust changed before Agent start";
      const fresh = readEffectiveRoles(pi, ctx, task);
      if (fresh.projectTrusted !== projectTrusted || !fresh.roles.some(r => r.name === name && r.source === source) ||
          !fresh.copies[source].some(c => c.name === name && c.contentHash === contentHash) ||
          JSON.stringify(getAgentConfig(name)) !== registered) return "Agent role changed or became unavailable before start";
    } catch { return "Could not revalidate Agent role before start"; }
  };
  const canResume = (record: AgentRecord): boolean => {
    const snapshot = record.roleSnapshot;
    if (record.type !== name || snapshot?.roleName !== name || snapshot.source !== source || !snapshot.configDigest) return false;
    const current = resolveRole({ role: name, sources: { [source]: [copy.config] }, projectTrusted });
    return current.configDigest === snapshot.configDigest && !preStartCheck();
  };
  return { context, roles, name, preStartCheck, canResume };
}
