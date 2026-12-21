/**
 * policy.ts — shared command classification and second-based time budget for
 * every Forge-managed AI Bash call (spec: bound-shell-and-accelerate-search,
 * "AI 命令时限与跨角色保护").
 *
 * Categories (defaults / caps, in seconds):
 *   search   30 / 60    confirmed read-only searches (grep/rg/fd/find -type,
 *                       git grep, read-only pipelines of those)
 *   ordinary 120 / 600  everything else, including mixed/unknown pipelines
 *   build    600 / 3600 recognized build/test invocations
 *
 * Hard rules encoded here:
 * - A positive finite requested timeout is honored when shorter than the
 *   category cap; a value above the cap is clamped to the cap (the caller
 *   reports both numbers via `clamped`). Values are seconds — never guessed
 *   as milliseconds (120000 is not 120).
 * - Non-positive, non-finite or non-numeric timeouts throw before launch.
 * - A shorter remaining hard budget (worker/workflow deadline) always wins.
 * - Classification NEVER grants permission; it only picks the budget.
 * - Pipes/redirects/substitutions make a command non-search unless every
 *   segment is itself a confirmed read-only query.
 */
export const SEARCH_DEFAULT_SECONDS = 30;
export const SEARCH_MAX_SECONDS = 60;
export const ORDINARY_DEFAULT_SECONDS = 120;
export const ORDINARY_MAX_SECONDS = 600;
export const BUILD_DEFAULT_SECONDS = 600;
export const BUILD_MAX_SECONDS = 3600;
const DEFAULTS = {
    search: SEARCH_DEFAULT_SECONDS,
    ordinary: ORDINARY_DEFAULT_SECONDS,
    build: BUILD_DEFAULT_SECONDS,
};
const CAPS = {
    search: SEARCH_MAX_SECONDS,
    ordinary: ORDINARY_MAX_SECONDS,
    build: BUILD_MAX_SECONDS,
};
// Parse only the literal subset we can classify. Quoted fragments of one
// shell word must stay together (find -'delete' is still a write action).
function parse(command) {
    const segments = [];
    let words = [];
    let word = "", quote = "", quoted = false, start = 0, pipe = false;
    const flush = () => {
        if (word || quoted)
            words.push({ word, op: quoted ? "quote" : "plain" });
        word = "";
        quoted = false;
    };
    const finish = (end) => {
        flush();
        if (!words.length)
            return false;
        segments.push({ source: command.slice(start, end), words, pipe });
        words = [];
        return true;
    };
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote === "'") {
            if (ch === quote)
                quote = "";
            else
                word += ch;
            continue;
        }
        if (ch === "\\") {
            const next = command[++i];
            if (!next || next === "\n")
                return null;
            if (quote && !['$', '`', '"', '\\'].includes(next))
                word += "\\";
            word += next;
            continue;
        }
        // Expansions can hide evaluators, effectful options or command names.
        // A literal regex end anchor ($) alone does not expand.
        if (ch === "`" || (ch === "$" && (/[\w({@*?!#$-]/.test(command[i + 1] ?? "") ||
            (!quote && /['"]/.test(command[i + 1] ?? "")))))
            return null;
        if (quote) {
            if (ch === quote)
                quote = "";
            else
                word += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            quoted = true;
            continue;
        }
        if (ch === " " || ch === "\t") {
            flush();
            continue;
        }
        if (/[<>()\r\0]/.test(ch) || (ch === "#" && !word && !quoted))
            return null;
        if (/[|;&\n]/.test(ch)) {
            if (!finish(i))
                return null;
            const doubled = (ch === "|" || ch === "&") && command[i + 1] === ch;
            if (ch === "&" && !doubled)
                return null;
            pipe = ch === "|" && !doubled;
            if (doubled)
                i++;
            start = i + 1;
        }
        else
            word += ch;
    }
    return !quote && finish(command.length) ? segments : null;
}
export function splitShellWords(command) {
    return parse(command)?.flatMap(segment => segment.words) ?? [];
}
export function splitSegments(command) {
    return parse(command)?.map(segment => segment.source) ?? null;
}
const FIND_ACTIONS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
function isSearch(program, args) {
    switch (program) {
        case "grep":
        case "egrep":
        case "fgrep":
        case "ag":
        case "ack": return true;
        case "git": return args[0] === "grep" && !args.some(arg => /^(-O|--open-files-in-pager|--ext-grep|--textconv)/.test(arg));
        case "rg": return !args.some(arg => /^--(pre|hostname-bin)(=|$)/.test(arg));
        case "fd": return !args.some(arg => /^(-[^-]*[xX]|--exec(-batch)?(=|$))/.test(arg));
        case "find": return !args.some(arg => FIND_ACTIONS.has(arg) || (arg.includes("{") && arg.includes(",")));
        default: return false;
    }
}
// A filter can preserve a query pipeline but is never a search on its own.
// Exclude arbitrary interpreters, output operands and in-place editing.
function isFilter(program, args) {
    switch (program) {
        case "head":
        case "tail":
        case "wc":
        case "cut":
        case "tr":
        case "cat": return true;
        case "sort": return args.every(arg => /^-[bdfghiMnrRsuVk]+$/.test(arg));
        case "uniq": return args.every(arg => /^-[cdiu]+$/.test(arg));
        default: return false;
    }
}
function isBuild(program, args) {
    const [verb, target] = args;
    switch (program) {
        case "npm":
        case "pnpm":
        case "yarn":
        case "bun":
            if (verb === "run")
                return target === "build" || target === "test";
            return verb === "test" || (program !== "npm" && verb === "build");
        case "cargo":
        case "dotnet":
        case "go":
        case "deno":
            return verb === "build" || verb === "test";
        case "gradle":
        case "mvn":
            return args.length > 0 && args.every(arg => ["build", "test", "compile", "verify", "package"].includes(arg));
        case "make": return args.every(arg => /^(all|build|test|check|-j\d*)$/.test(arg));
        case "cmake": return verb === "--build";
        case "vite": return verb === "build";
        case "tsc":
        case "webpack":
        case "rollup":
        case "esbuild": return true;
        default: return false;
    }
}
/** A chain gets a special budget only when every stage agrees. */
export function classifyCommand(command) {
    if (typeof command !== "string")
        return "ordinary";
    const segments = parse(command);
    if (!segments)
        return "ordinary";
    let kind;
    for (const { words, pipe } of segments) {
        const [name, ...args] = words.map(token => token.word);
        const program = name.replace(/\.(exe|cmd|bat)$/i, "");
        if (kind === "search" && pipe && isFilter(program, args))
            continue;
        const next = isSearch(program, args) ? "search" : isBuild(program, args) ? "build" : "ordinary";
        if (next === "ordinary" || (kind && kind !== next))
            return "ordinary";
        kind = next;
    }
    return kind ?? "ordinary";
}
/**
 * Resolve the effective seconds for one AI Bash call.
 *
 * @param command raw command string (used for classification)
 * @param timeout requested timeout in seconds (Pi bash semantics); omitted → category default
 * @param remainingMs optional remaining hard budget in milliseconds (worker/workflow deadline)
 * @throws when `timeout` is present but not a positive finite number
 */
export function shellPolicy(command, timeout, remainingMs) {
    if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error(`Invalid timeout: must be a positive finite number of seconds, got ${String(timeout)}`);
    }
    const kind = classifyCommand(command);
    const cap = CAPS[kind];
    let seconds = DEFAULTS[kind];
    let clamped = false;
    if (timeout !== undefined) {
        if (timeout > cap) {
            seconds = cap;
            clamped = true;
        }
        else {
            seconds = timeout;
            clamped = false;
        }
    }
    if (remainingMs !== undefined) {
        // The remaining hard budget is authoritative: exhausted or broken
        // budgets refuse to start (no rounding up, no guessing); sub-second
        // remainders are kept as decimal seconds.
        if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs) || remainingMs <= 0) {
            throw new Error(`Invalid remaining budget: must be a positive finite number of milliseconds, got ${String(remainingMs)}`);
        }
        const remainingSeconds = remainingMs / 1000;
        if (remainingSeconds < seconds) {
            seconds = remainingSeconds;
            clamped = true;
        }
    }
    return { kind, seconds, clamped };
}
