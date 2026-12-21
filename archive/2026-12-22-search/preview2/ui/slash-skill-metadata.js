import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, parse, resolve } from "node:path";
import { formatSkillsForPrompt, parseFrontmatter } from "@earendil-works/pi-coding-agent";
const MAX_HEADER = 16 * 1024;
/** Only an already loaded, unique, trusted, enabled command may reach here.
 * Match Pi's first newline + '---' delimiter. Never read past its third dash,
 * even to validate a trailing newline. A missing delimiter fails closed. */
export function readSkillHeader(file) {
    if (!isAbsolute(file) || normalize(file) !== file || /^[/\\]{2}/.test(file) ||
        file.slice(parse(file).root.length).includes(":") || !/\.md$/i.test(file))
        return;
    let fd;
    try {
        for (let parent = dirname(file); parent !== dirname(parent); parent = dirname(parent)) {
            if (!lstatSync(parent).isDirectory())
                return;
        }
        const before = lstatSync(file, { bigint: true });
        if (!before.isFile() || before.nlink !== 1n || realpathSync.native(file) !== resolve(file))
            return;
        fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const same = () => {
            const stat = fstatSync(fd, { bigint: true });
            return stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino &&
                stat.ctimeNs === before.ctimeNs && stat.size === before.size;
        };
        if (!same())
            return;
        const buf = Buffer.alloc(MAX_HEADER);
        for (let i = 0; i < buf.length; i++) {
            if (readSync(fd, buf, i, 1, i) !== 1)
                return;
            if (i === 3 && buf[0] !== 0xef && !/^---[\r\n]/.test(buf.toString("latin1", 0, 4)))
                return;
            if (i < 6 || buf[i] !== 45 || buf[i - 1] !== 45 || buf[i - 2] !== 45 ||
                (buf[i - 3] !== 10 && buf[i - 3] !== 13))
                continue;
            const header = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, i + 1));
            if (!/^---[\r\n]/.test(header) || !same())
                return;
            return parseFrontmatter(header).frontmatter;
        }
    }
    catch {
        return;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/** Pi 1.10 has no structured options on the startup context. Reconstruct the
 * complete ordered block and require its actual slot after project/addendum,
 * immediately before the host-rendered model and cwd. Never search arbitrary
 * text for individual names, paths or hand-written XML. */
export function coldSkillCatalog(ctx, commands, eligible, reader) {
    const model = ctx.model;
    if (!model || eligible.size === 0 || eligible.size > 128)
        return [];
    const details = model.name === model.id ? `provider: ${model.provider}` : `id: ${model.id}, provider: ${model.provider}`;
    const tail = `\n\n<model>\nYou are powered by the model ${model.name} (${details}).\n</model>\n\n<cwd>\n${ctx.cwd.replaceAll("\\", "/")}\n</cwd>`;
    const prompt = ctx.getSystemPrompt();
    if (!prompt.endsWith(`</skills>${tail}`))
        return [];
    const catalog = [];
    for (const command of commands) {
        if (command.source !== "skill")
            continue;
        const { sourceInfo, description } = command;
        if (!command.name.startsWith("skill:") || !description || !sourceInfo.path)
            return [];
        const filePath = sourceInfo.path;
        const baseDir = dirname(filePath);
        const name = command.name.slice(6);
        let disableModelInvocation = false;
        if (eligible.has(command)) {
            const header = readSkillHeader(filePath);
            if (!header || (header.name || basename(baseDir)) !== name || header.description !== description)
                return [];
            const manual = header["disable-model-invocation"];
            if (manual !== undefined && typeof manual !== "boolean")
                return [];
            disableModelInvocation = manual === true;
        }
        // Other host-loaded rows (e.g. temporary extension skills) contribute
        // only their public command metadata to the comparison, never a file read
        // or a selectable item. An unverifiable full block yields no candidates.
        catalog.push({ name, description, sourceInfo, filePath, baseDir, disableModelInvocation });
    }
    const block = formatSkillsForPrompt(catalog, reader).trim();
    return block && prompt.endsWith(`\n\n<skills>\n${block}\n</skills>${tail}`) ? catalog : [];
}
