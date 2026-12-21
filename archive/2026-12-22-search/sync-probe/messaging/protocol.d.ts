/**
 * Bidirectional coordinator/subagent message protocol (pure validation and
 * formatting). No host imports so it can be unit-tested and reused by tools,
 * runner injection, and transcript serialization.
 */
export declare const MESSAGE_SUMMARY_MAX = 200;
export declare const MESSAGE_BODY_MAX = 20000;
export declare const MESSAGE_PENDING_LIMIT = 32;
export declare const MESSAGE_SESSION_LIMIT = 256;
export declare const COORDINATOR_MESSAGE_TYPE = "forge-coordinator-message";
export declare const SUBAGENT_REPLY_TYPE = "forge-subagent-reply";
export type MessageDirection = "down" | "up";
export type MessagePhase = "pending" | "submitting" | "submitted" | "queued" | "observed" | "notice" | "cancelled" | "rejected" | "unknown";
export type MessageDelivery = "queued" | "steered" | "resumed_background";
export type MessageStatus = "accepted" | "rejected" | "cancelled" | "unknown";
export interface MessageReceipt {
    status: MessageStatus;
    messageId?: string;
    agentId: string;
    direction: MessageDirection;
    seq?: number;
    inReplyTo?: string;
    delivery?: MessageDelivery;
    phase?: MessagePhase;
    successorAgentId?: string;
    reason?: string;
    nextAction?: string;
}
export interface SendMessageInput {
    agent_id: string;
    summary: string;
    message: string;
    resume_if_ended?: boolean;
}
export interface ReplyMessageInput {
    summary: string;
    message: string;
    in_reply_to?: string;
}
export type ValidationResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    reason: string;
    field?: string;
};
/** Count Unicode code points, rejecting unpaired surrogate code units. */
export declare function codePointLength(value: string): number;
/** Validate main-controller send arguments. Identity fields are never accepted. */
export declare function validateSendInput(input: unknown): ValidationResult<Required<Pick<SendMessageInput, "agent_id" | "summary" | "message">> & {
    resume_if_ended: boolean;
}>;
/** Validate child reply arguments. Pointing at another recipient or attempt is impossible. */
export declare function validateReplyInput(input: unknown): ValidationResult<{
    summary: string;
    message: string;
    in_reply_to?: string;
}>;
export declare function fixedLegacySummary(): string;
export interface EnvelopeOptions {
    direction: MessageDirection;
    agentId: string;
    attempt: number;
    messageId: string;
    summary: string;
    message: string;
    inReplyTo?: string;
    fromLabel?: string;
    toLabel?: string;
}
/**
 * Render the model-visible and display-visible message content. Host conversion
 * of custom messages strips customType/details from model input, so the source
 * header MUST be part of content; user/approval impersonation inside the body
 * stays escaped as untrusted JSON data.
 */
export declare function buildEnvelopeText(options: EnvelopeOptions): string;
export declare function formatReceiptText(receipt: MessageReceipt): string;
export declare function isObjectMessage(value: unknown): value is Record<string, unknown>;
export declare function messageDetails(direction: MessageDirection, agentId: string, attempt: number, messageId: string, inReplyTo?: string): Record<string, unknown>;
export declare function redactMessageMetadata(record: {
    messageId: string;
    direction: string;
    agentId: string;
    phase: string;
    seq?: number;
}): Record<string, unknown>;
