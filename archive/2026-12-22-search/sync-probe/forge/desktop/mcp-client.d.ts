export type TextContent = {
    type: "text";
    text: string;
};
export type ImageContent = {
    type: "image";
    data: string;
    mimeType?: string;
};
export type CallContent = TextContent | ImageContent;
export type CallResult = {
    content: CallContent[];
    isError?: boolean;
    structured?: Record<string, unknown>;
};
export interface McpTransport {
    write(line: string): void;
    onLine(cb: (line: string) => void): void;
    onExit(cb: (code: number | null) => void): void;
    kill(): void;
    /** Child pid when the transport owns a process (diagnostics / crash tests). */
    pid?(): number | undefined;
}
export declare const ENV_WHITELIST: string[];
export declare function buildChildEnv(extra: Record<string, string>): Record<string, string>;
/** Real transport over a spawned child process (stdout/stderr line-split). */
export declare function childTransport(cmd: string, args: string[], env: Record<string, string>): McpTransport;
export declare class McpClient {
    private nextId;
    private pending;
    /** Public so ordered-shutdown callers can skip end_session on a dead client. */
    disposed: boolean;
    private transport;
    private opts;
    crashed: boolean;
    serverTools: string[];
    /** Advertised input schemas by tool name (null entry = not advertised). */
    serverToolSchemas: Record<string, Record<string, unknown> | undefined>;
    /** true once tools/list produced at least one inputSchema (schema gate UP). */
    schemasAdvertised: boolean;
    serverInfo: Record<string, unknown> | null;
    constructor(transport: McpTransport, opts: {
        name: string;
        version: string;
        defaultTimeoutMs?: number;
    });
    private onLine;
    private onExit;
    private request;
    private notify;
    initialize(timeoutMs?: number): Promise<void>;
    /**
     * Schema gate: true only when the tool's ADVERTISED inputSchema carries a
     * `session` property. absent schema / no properties ⇒ no injection
     * (fail-soft); additionalProperties alone is NOT proof of lifecycle.
     */
    supportsSessionParam(tool: string): boolean;
    missingTools(required: string[]): string[];
    call(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CallResult>;
    dispose(): void;
}
