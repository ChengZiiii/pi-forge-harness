import { getAgentDir, ProjectTrustStore, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveProjectTrust } from "./project-trust.js";

export function currentTrust(ctx: ExtensionContext, agentDir?: string): boolean {
  try {
    // A persisted denial can precede the session's cached verdict. Null still
    // allows Pi's explicit "trust this session only" decision.
    return resolveProjectTrust(ctx) && new ProjectTrustStore(agentDir ?? getAgentDir()).get(ctx.cwd) !== false;
  } catch { return false; }
}
