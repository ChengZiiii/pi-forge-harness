import { type ExtensionAPI, type ExtensionContext, type Skill, type SkillFrontmatter } from "@earendil-works/pi-coding-agent";
export type SkillCommand = ReturnType<ExtensionAPI["getCommands"]>[number];
/** Only an already loaded, unique, trusted, enabled command may reach here.
 * Match Pi's first newline + '---' delimiter. Never read past its third dash,
 * even to validate a trailing newline. A missing delimiter fails closed. */
export declare function readSkillHeader(file: string): SkillFrontmatter | undefined;
/** Pi 1.10 has no structured options on the startup context. Reconstruct the
 * complete ordered block and require its actual slot after project/addendum,
 * immediately before the host-rendered model and cwd. Never search arbitrary
 * text for individual names, paths or hand-written XML. */
export declare function coldSkillCatalog(ctx: ExtensionContext, commands: SkillCommand[], eligible: Set<SkillCommand>, reader: "read" | "bash"): Skill[];
