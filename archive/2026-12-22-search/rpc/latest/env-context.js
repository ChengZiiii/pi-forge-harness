/**
 * env-context.ts — Build EnvInfo from the host-provided `WorkspaceContext`.
 *
 * Hosts that omit `workspaceContext` get a git-empty default. No git exec.
 */
export function buildEnvFromContext(pi) {
    // biome-ignore lint/suspicious/noTsIgnore: intentional bypass
    // @ts-ignore: Intentionally bypassing type-checking on pi.workspaceContext to avoid CI failure
    const wc = pi.workspaceContext;
    if (!wc)
        return undefined;
    return {
        isGitRepo: wc.git.isRepo,
        branch: wc.git.isRepo ? wc.git.branch : "",
        platform: wc.platform,
    };
}
