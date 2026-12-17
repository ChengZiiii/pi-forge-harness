import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "../../agent-types.js";
import { parseThinkingLevel } from "../../types.js";

/** Validate before touching the effective role file. */
export function validateRoleContent(content: string): void {
  if (!/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(content)) throw new Error("Role requires frontmatter delimiters");
  const { frontmatter: fm } = parseFrontmatter<Record<string, unknown>>(content);
  if (fm.thinking !== undefined && !parseThinkingLevel(fm.thinking)) throw new Error("Invalid thinking level");
  if (fm.model !== undefined && (typeof fm.model !== "string" || !/^[^/\s]+\/[^\s]+$/.test(fm.model))) throw new Error("Model must be provider/model");
  if (fm.tools !== undefined) {
    if (typeof fm.tools !== "string") throw new Error("Tools must be a comma-separated list");
    const tools = fm.tools.split(",").map((s) => s.trim()).filter(Boolean);
    if (tools.some((tool) => tool !== "none" && tool !== "*" && !BUILTIN_TOOL_NAMES.includes(tool))) throw new Error("Unknown tool in role");
    if (tools.includes("none") && tools.length !== 1) throw new Error("none cannot be combined with other tools");
  }
  if (fm.enabled !== undefined && ![true, false, "true", "false"].includes(fm.enabled as boolean | string)) throw new Error("Invalid enabled value");
}

/** Compare before replacement so an editor cannot silently overwrite a concurrent edit. */
export async function replaceRoleFile(path: string, original: string, content: string): Promise<void> {
  validateRoleContent(content);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", flag: "wx" });
    if (await readFile(path, "utf8") !== original) throw new Error("Role changed while editing; reload and try again");
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
