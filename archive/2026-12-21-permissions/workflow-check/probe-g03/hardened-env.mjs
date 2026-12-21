import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Build a whitelist-only isolated environment for real Pi RPC fixtures. */
export function createIsolatedEnv(root, options = {}) {
  const dir = path.resolve(root);
  const agent = path.join(dir, 'agent');
  mkdirSync(agent, { recursive: true });
  mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    ComSpec: process.env.ComSpec,
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TEMP: path.join(dir, 'tmp'),
    TMP: path.join(dir, 'tmp'),
    XDG_CONFIG_HOME: dir,
    XDG_DATA_HOME: dir,
    XDG_STATE_HOME: dir,
    XDG_CACHE_HOME: dir,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: path.join(dir, 'sessions'),
    PI_FORGE_DATA_DIR: path.join(dir, 'forge'),
    PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: path.join(dir, 'network.jsonl'),
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
    ...(options.extra || {}),
  };
  if (options.port) env.OFFLINE_LOCAL_PORT = String(options.port);
  if (options.allowAnyLoopback) env.OFFLINE_ALLOW_ANY_LOOPBACK = '1';
  // Explicitly strip any inherited model credentials/providers.
  for (const key of Object.keys(process.env)) {
    if (!(key in env) && /(API_KEY|TOKEN|SECRET|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|OPENROUTER|MISTRAL|GROQ|DEEPSEEK|OLLAMA|PROVIDER)/i.test(key)) continue;
  }
  return { env, agent, dir, networkLog: env.OFFLINE_NETWORK_LOG };
}

export function readJsonl(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function assertLoopbackOnly(networkLog, port) {
  const rows = readJsonl(networkLog);
  for (const row of rows) {
    if (row.kind !== 'allowed-loopback' || (port !== undefined && row.port !== port)) {
      throw new Error(`unexpected network event: ${JSON.stringify(row)}`);
    }
  }
  return rows;
}

export function countProviderRequests(providerLog) {
  return readJsonl(providerLog).length;
}

export function assertZeroRealTokens(messages) {
  for (const message of messages) {
    const usage = message?.usage;
    if (!usage) continue;
    if ((usage.totalTokens ?? 0) !== 0 || (usage.input ?? 0) !== 0 || (usage.output ?? 0) !== 0) {
      throw new Error(`non-zero token usage in scripted test: ${JSON.stringify(usage)}`);
    }
  }
}
