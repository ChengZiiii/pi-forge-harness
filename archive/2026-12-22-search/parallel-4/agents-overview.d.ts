/**
 * agents-overview.ts — Pure projection and narrow read-only source contract
 * for the lightweight `/agents` overview (TUI keyboard + FrostPi RPC buttons).
 *
 * No host state is mutated here: the caller injects an already-collected
 * snapshot; summaries classify it and project one plain-text select payload.
 */
import type { AgentRecord } from "./types.js";
import type { WorkflowState } from "./forge/workflows/index.js";
export declare const OVERVIEW_LINE_WIDTH = 60;
export declare const OVERVIEW_ACTIONS: readonly [{
    readonly id: "runs";
    readonly en: "Runs";
    readonly zh: "运行管理";
}, {
    readonly id: "roles";
    readonly en: "Roles";
    readonly zh: "角色";
}, {
    readonly id: "workflows";
    readonly en: "Workflows";
    readonly zh: "工作流";
}, {
    readonly id: "settings";
    readonly en: "Settings & schedules";
    readonly zh: "设置与定时任务";
}, {
    readonly id: "diagnostics";
    readonly en: "Health & diagnostics";
    readonly zh: "健康检查与诊断";
}, {
    readonly id: "top-widget";
    readonly en: "Top widget";
    readonly zh: "顶部统计栏";
}];
export type OverviewActionId = (typeof OVERVIEW_ACTIONS)[number]["id"];
/** Current-language action labels in fixed order. */
export declare function overviewActions(): Array<{
    id: OverviewActionId;
    label: string;
}>;
export type SourceResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    reason?: string;
};
export interface RawScheduleState {
    active: boolean;
    boundSessionId?: string;
    load?: {
        readable: boolean;
        reason?: string;
    };
    jobs?: readonly unknown[];
}
export interface AgentsOverviewSnapshot {
    sessionId?: string;
    projectName?: string;
    /** Opaque source-owned fence; callers must not reinterpret or cache it. */
    fence?: string;
    agents: SourceResult<readonly AgentRecord[]>;
    workflows: SourceResult<readonly WorkflowState[]>;
    schedule: SourceResult<RawScheduleState>;
    schedulingEnabled: SourceResult<boolean>;
    circuit: SourceResult<string>;
    /** Explicit read-only detail callbacks; never invoked by the overview itself. */
    readForgeStatus?: () => unknown;
    readWorkflowStates?: () => SourceResult<readonly WorkflowState[]>;
}
export interface AgentsOverviewSource {
    read(ctx: unknown): AgentsOverviewSnapshot;
    /** Recheck that a snapshot still belongs to the live session/runtime. */
    isCurrent?(ctx: unknown, snapshot: AgentsOverviewSnapshot): boolean;
    /** Full workflow detail read, invoked only after explicit workflow selection. */
    readWorkflowStates?(ctx: unknown, snapshot: AgentsOverviewSnapshot): SourceResult<readonly WorkflowState[]>;
}
export type OverviewScheduleSummary = {
    kind: "off";
} | {
    kind: "unknown";
    reason?: string;
} | {
    kind: "ready";
    enabled: number;
    total: number;
};
export interface OverviewSummary {
    agents: {
        kind: "ready";
        running: number;
        queued: number;
    } | {
        kind: "unknown";
        reason?: string;
    };
    workflows: {
        kind: "ready";
        running: number;
        pendingApproval: number;
    } | {
        kind: "unknown";
        reason?: string;
    };
    schedule: OverviewScheduleSummary;
    health: {
        kind: "ready";
        attention: number;
        categories: string[];
    } | {
        kind: "unknown";
        reason?: string;
    };
}
export interface OverviewSelectPayload {
    title: string;
    options: string[];
    actions: Map<string, OverviewActionId>;
}
/** Strip controls, bidi overrides and path separators from a project basename. */
export declare function sanitizeProjectName(raw: string | undefined): string;
/** Lightweight health categories: agentError, schedulerInactive, circuitOpen. */
export declare const OVERVIEW_HEALTH_CATEGORIES: readonly ["agentError", "schedulerInactive", "circuitOpen"];
/** Build all four overview summary categories from one snapshot. */
export declare function summarizeAgentsOverview(snapshot: AgentsOverviewSnapshot): OverviewSummary;
/** Produce the exact title/options payload shared by TUI and RPC hosts. */
export declare function buildOverviewSelect(snapshot: AgentsOverviewSnapshot, fallbackCwd?: string): OverviewSelectPayload;
