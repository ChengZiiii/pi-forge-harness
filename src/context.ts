/**
 * context.ts — Extract parent conversation context for subagent inheritance.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Extract plain text from a message content block array.
 *
 * Filters for objects with `type: "text"` and joins their `text` fields.
 * Non-text blocks (images, tool calls, etc.) are silently skipped.
 *
 * Single-pass loop instead of `.filter().map().join("\n")` — avoids
 * 3 intermediate array allocations per call. Called once per assistant
 * message in `buildParentContext`, so for a 200-message conversation
 * that's 200 × 3 = 600 fewer intermediate arrays.
 *
 * @param content - Array of message content blocks (typically from assistant messages)
 * @returns Concatenated text of all text blocks, joined by newlines
 */
export function extractText(content: unknown[]): string {
  if (!content || content.length === 0) return "";
  const parts: string[] = [];
  for (const c of content as any[]) {
    if (c && c.type === "text") {
      parts.push(c.text ?? "");
    }
  }
  return parts.join("\n");
}

/**
 * Build a text representation of the parent conversation context.
 * Used when inherit_context is true to give the subagent visibility
 * into what has been discussed/done so far.
 */
export function buildParentContext(ctx: ExtensionContext): string {
  const parts: string[] = [];
  for (const msg of ctx.sessionManager.buildSessionProjection().messages) {
    if (msg.role === "user" || msg.role === "assistant") {
      const text = (typeof msg.content === "string" ? msg.content : extractText(msg.content)).trim();
      if (text) parts.push(`[${msg.role === "user" ? "User" : "Assistant"}]: ${text}`);
    } else if (msg.role === "compactionSummary" && msg.summary) {
      parts.push(`[Summary]: ${msg.summary}`);
    }
  }

  if (parts.length === 0) return "";

  return `# Parent Conversation Context
The following is the conversation history from the parent session that spawned you.
Use this context to understand what has been discussed and decided so far.

${parts.join("\n\n")}

---
# Your Task (below)
`;
}
