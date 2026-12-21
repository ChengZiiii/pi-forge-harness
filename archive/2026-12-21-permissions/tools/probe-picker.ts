import { resolveRole } from "../../../src/forge/role-resolution.js";

const s = resolveRole({ role: "x", sources: { global: [{ name: "x", config: { name: "x", description: "d", disallowedTools: ["*"] } }] } });
process.stdout.write(`omit+star-deny: ${JSON.stringify(s.tools)}\n`);
const s2 = resolveRole({ role: "y", sources: { global: [{ name: "y", config: { name: "y", description: "d", builtinToolNames: ["*"], disallowedTools: ["*"] } }] } });
process.stdout.write(`star+star-deny: ${JSON.stringify(s2.tools)}\n`);
const s3 = resolveRole({ role: "z", sources: { global: [{ name: "z", config: { name: "z", description: "d", disallowedTools: ["write"] } }] } });
process.stdout.write(`omit+write-deny: ${JSON.stringify(s3.tools)}\n`);
const s4 = resolveRole({ role: "w", sources: { global: [{ name: "w", config: { name: "w", description: "d", builtinToolNames: ["*"], disallowedTools: ["bash"] } }] } });
process.stdout.write(`star+bash-deny: ${JSON.stringify(s4.tools)}\n`);
