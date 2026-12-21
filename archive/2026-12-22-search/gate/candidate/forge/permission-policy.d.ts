type Purpose = 'git-config' | 'git-ignore' | 'directory' | 'file';
export type SearchPurpose = Purpose;
export declare function searchPrompt(resources: string[], purpose?: Purpose): string;
type Ask = (resources: string[], signal: AbortSignal, purpose: Purpose) => Promise<boolean>;
export declare function clearSessionGrants(sessionId: string): void;
export declare function invalidatePermissionGrants(): void;
/** Internal search seam. No request field can override the session, mode or principal. */
export declare function searchPermission(input: {
    project: string;
    sessionId: string;
    principal: string;
    action: 'grep' | 'glob';
    ask?: Ask;
    owner?: AbortSignal;
}): {
    assert: (raw: unknown, caller?: AbortSignal) => Promise<void>;
    signal: AbortSignal;
};
export {};
