import { Text } from "./tui-shim.js";
import { t } from "../i18n.js";

/** Render only: never alter the tool result passed to the model or RPC. */
export function workflowToolText(result: { content: readonly any[] }, expanded: boolean, isError = false): string {
  const raw = result.content.map(part => part.type === "text" ? part.text : `[${part.type}]`).join("\n");
  if (expanded) return raw;
  let summary = "";
  let nextAction = "";
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const fields = ["error", "reason", "message", "status", "object", "mode", "version", "cancelled", "approved", "started"];
      const fieldText = (key: string) => `${key}: ${typeof value[key] === "string" ? value[key] : JSON.stringify(value[key])}`;
      summary = fields.filter(key => value[key] !== undefined).map(fieldText).join(" · ");
      nextAction = ["next", "nextStep"].filter(key => value[key] !== undefined).map(fieldText).join(" · ");
    }
  } catch { /* Ordinary text remains readable. */ }
  if (!summary) {
    const lines = raw.trim().split("\n").filter(Boolean);
    summary = lines[0] ?? t("No text result", "无文本结果");
    nextAction ||= lines.slice(1).find(line => /^\s*(?:next(?:\s+step)?|下一步)\s*[:：]/i.test(line))?.trim() ?? "";
  }
  if (summary.length > 400) summary = `${summary.slice(0, 400)}…`;
  if (nextAction.length > 400) nextAction = `${nextAction.slice(0, 400)}…`;
  return `${isError ? `${t("Error", "错误")}: ` : ""}${summary}${nextAction ? ` · ${nextAction}` : ""}\n${t("Expand for full result", "展开查看完整结果")}`;
}

export function workflowToolResult(result: { content: readonly any[] }, expanded: boolean, isError = false): Text {
  return new Text(workflowToolText(result, expanded, isError), 0, 0);
}
