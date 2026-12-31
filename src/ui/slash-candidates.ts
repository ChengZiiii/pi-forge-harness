import { coldSkillCatalog } from "./slash-skill-metadata.js";
import { formatSkillsForPrompt, type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { t } from "../i18n.js";

export interface SlashRole {
  name: string;
  source: "builtin" | "global" | "project";
}

export interface SlashQuery {
  start: number;
  term: string;
  initial: boolean;
}

/** Offsets are UTF-16 like Pi's cursor, never terminal display columns. */
export function slashQuery(lines: string[], line: number, col: number): SlashQuery | undefined {
  const before = lines[line].slice(0, col);
  if (line === 0 && /^\/[^\s/\\]*$/u.test(before)) {
    return { start: 0, term: before.slice(1), initial: true };
  }
  const message = lines.slice(0, line).concat(before).join("\n").trimStart();
  if (message.startsWith("!") || lines[0].startsWith("/") || /@"[^"]*$/u.test(before)) return;
  if (message.startsWith("/") && /\s/u.test(message)) return;
  const start = before.lastIndexOf("/");
  if (start < 0) return;
  const left = before.slice(0, start);
  const term = before.slice(start + 1);
  if (left && !/[\s\p{Script=Han}，、。！？；：（【「]$/u.test(left)) return;
  const token = left.split(/[\s，、。！？；：（【「]/u).at(-1) ?? "";
  if (/(?:^|[=(\[{<])@|[/\\]/u.test(token)) return;
  if (!/^[\p{L}\p{N}_:-]*$/u.test(term)) return;
  return { start, term, initial: false };
}

export interface Mention extends SlashRole {
  kind: "role" | "skill";
  path?: string;
}

export function mentionText(item: Mention): string {
  return item.kind === "skill" ? `@skill:${item.name}` : `@${item.name}`;
}

export function mentionDescription(item: Mention): string {
  const source = {
    global: t("global", "全局"), project: t("project", "项目"), builtin: t("built-in", "内置"),
  }[item.source];
  return `${item.kind === "role" ? t("Role", "角色") : t("Skill", "技能")} · ${source}`;
}

/** Prefer the host's structured generation. Only the cold start may use
 * bounded command-file metadata plus the canonical host-rendered suffix. */
export function visibleSkills(pi: Pick<ExtensionAPI, "getCommands" | "getActiveTools">, ctx: ExtensionContext,
  trusted: boolean, native: readonly AutocompleteItem[], options?: NormalizedBuildSystemPromptOptions): Mention[] {
  if (!native.length) return [];
  const active = pi.getActiveTools();
  const reader = (["read", "bash"] as const).find(tool => active.includes(tool));
  if (!reader) return [];
  const commands = pi.getCommands();
  const commandCounts = new Map<string, number>();
  for (const command of commands) {
    const key = command.name.toLowerCase();
    commandCounts.set(key, (commandCounts.get(key) ?? 0) + 1);
  }
  const nativeByName = new Map<string, AutocompleteItem[]>();
  for (const item of native) {
    const key = item.value.toLowerCase();
    const entries = nativeByName.get(key) ?? [];
    entries.push(item);
    nativeByName.set(key, entries);
  }
  const eligible = new Set<typeof commands[number]>();
  for (const command of commands) {
    if (command.source !== "skill" || !command.name.startsWith("skill:")) continue;
    const { scope, path } = command.sourceInfo;
    if (!(scope === "user" || (trusted && scope === "project")) || !path) continue;
    const key = command.name.toLowerCase();
    if (commandCounts.get(key) !== 1) continue;
    const matches = nativeByName.get(key);
    if (matches?.length !== 1 || matches[0].value !== command.name) continue;
    eligible.add(command);
  }
  if (!eligible.size) return [];
  let skills;
  if (options) {
    if (options.forceSystemPrompt !== undefined || options.sections.skills !== undefined ||
      !options.selectedTools.includes(reader) || options.hiddenTools.includes(reader)) return [];
    skills = options.skills;
    const expected = formatSkillsForPrompt(skills, reader).trim();
    if (!expected || !ctx.getSystemPrompt().includes(`<skills>
${expected}
</skills>`)) return [];
  } else {
    skills = coldSkillCatalog(ctx, commands, eligible, reader);
  }
  const skillsByName = new Map<string, typeof skills>();
  for (const skill of skills) {
    const key = skill.name.toLowerCase();
    const entries = skillsByName.get(key) ?? [];
    entries.push(skill);
    skillsByName.set(key, entries);
  }
  const result: Mention[] = [];
  for (const command of eligible) {
    const { scope, path } = command.sourceInfo;
    const name = command.name.slice(6);
    const entries = skillsByName.get(name.toLowerCase());
    const entry = entries?.[0];
    if (entries?.length !== 1 || !entry || entry.disableModelInvocation !== false || entry.name !== name ||
      entry.filePath !== path || entry.sourceInfo.scope !== scope || entry.sourceInfo.path !== path) continue;
    result.push({ name, kind: "skill", source: scope === "user" ? "global" : "project", path });
  }
  return result;
}

export function matchesQuery(item: Mention, term: string): boolean {
  if (!item.name || /[\p{Cc}\p{Cf}]/u.test(item.name)) return false;
  const query = term.toLowerCase();
  return item.name.toLowerCase().startsWith(query) || mentionText(item).slice(1).toLowerCase().startsWith(query);
}
