import type { ExtensionAPI, ExtensionContext, AgentSession } from "@earendil-works/pi-coding-agent";
import type { ForgeLedger } from "../forge/ledger.js";
import { type MessageReceipt } from "./protocol.js";
import type { AgentRecord } from "../types.js";
export declare const REPLY_TOOL_NAME = "respond_to_coordinator";
export interface MessagingAgentManager {
    getRecord(id: string): AgentRecord | undefined;
    ownsAgent?(id: string, ctx: unknown): boolean;
    spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: any, prompt: string, options: any): string;
}
export interface MessagingHost {
    pi: ExtensionAPI;
    ctx: ExtensionContext;
    sessionId: string;
    projectRoot: string;
    trustedProject: boolean;
    runId: string;
    generation: number;
    epoch: number;
    ledger: ForgeLedger;
    manager: MessagingAgentManager;
    isCurrent: () => boolean;
    isReady: () => boolean;
    isDispatchAllowed: () => boolean;
    getMode: () => string;
}
export interface ReplyEligibility {
    agentId: string;
    toolNames: string[];
    deniedTools: string[];
    isReadOnly: boolean;
    scopedFiles: boolean;
    toolsSpecified: boolean;
    isolation?: string;
    type: string;
}
export declare class CoordinatorMessaging {
    private host?;
    private bindings;
    private payloads;
    private queues;
    private childChains;
    private parentQueue;
    private parentProcessing;
    private parentRoutes;
    private eventSink?;
    private continuationAuth;
    setEventSink(sink: (event: string, payload: Record<string, unknown>) => void): void;
    private emit;
    attach(host: MessagingHost): void;
    detach(reason: string): void;
    private settleBindingMessages;
    private hostReady;
    private validateParentHost;
    private validateChildHost;
    registerSpawn(record: AgentRecord, options: Record<string, any>, prompt: string): void;
    /** Runner asks this before building the child session. Eligibility is decided on original surface. */
    createReplyTool(e: ReplyEligibility): {
        name: string;
        tool: any;
    } | undefined;
    private subscribeChild;
    private observeChildMessage;
    onSessionCreated(id: string, session: AgentSession): void;
    onBeforePrompt(id: string, session: AgentSession): Promise<void>;
    private flushDownQueue;
    onStopping(id: string, _reason?: string): void;
    onFinalized(id: string, record: AgentRecord): void;
    onRemoved(id: string): void;
    private rowToReceipt;
    private reject;
    private assertBindingOwnership;
    sendTool(params: unknown, toolCallId: string, hostCtx: unknown): Promise<MessageReceipt>;
    legacySteer(agentId: string, message: string, toolCallId: string, hostCtx: unknown): Promise<MessageReceipt>;
    private sendInternal;
    private submitDownNow;
    submitReply(agentId: string, params: unknown, toolCallId: string, hostCtx: unknown): Promise<MessageReceipt>;
    private drainParentQueue;
    /** Host event for custom messages observed in the parent session. Details/type are host-owned, not payload-asserted. */
    observeParentMessage(message: any): void;
    /** Read-only message receipt query. Unauthorized and missing are indistinguishable. */
    queryMessage(agentId: string, messageId: string, hostCtx: unknown): MessageReceipt | undefined;
    authorizeBackgroundContinuation(agentId: string, hostCtx: unknown, evidence: string): {
        ok: boolean;
        reason?: string;
    };
    private sessionFileIntegrity;
    private waitForBindingStart;
    private resumeExistingBindingMessage;
    private resumeFromMessage;
    private resumeForExistingMessage;
}
