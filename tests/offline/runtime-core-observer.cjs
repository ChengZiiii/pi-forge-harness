'use strict';

// Test-side observer only. Product code publishes on the public Node
// diagnostics_channel "pi-forge:runtime"; this preload subscribes and writes
// JSONL itself, so acceptance requires no product-side env/file backdoor.
const diagnostics = require('node:diagnostics_channel');
const fs = require('node:fs');
const { appendFileSync } = fs;
const moduleApi = require('node:module');

const output = process.env.RUNTIME_CORE_E2E_LOG;
if (output) {
  diagnostics.subscribe('pi-forge:runtime', (message) => {
    try {
      const record = message && typeof message === 'object' && !Array.isArray(message)
        ? { ...message }
        : { value: message };
      appendFileSync(output, JSON.stringify({ ...record, __observerAt: Date.now() }) + '\n');
    } catch {
      // Observation must never alter the runtime under test.
    }
  });
}

// Test-side SDK observation. Preload registers a synchronous ESM load hook that
// wraps only the public createAgentSession export from the installed SDK. The
// wrapper records, per real Worker session, the actual sessionManager
// persistence/file facts and the actual extension registrations returned by the
// resource loader. No product code or product-owned file is modified.
const sdkLog = process.env.RUNTIME_CORE_SDK_LOG;
const SDK_SPY = Symbol.for('runtime-core-e2e.sdk-spy');

function recordSdk(record) {
  if (!sdkLog) return;
  try {
    appendFileSync(sdkLog, JSON.stringify({ ...record, __observerAt: Date.now() }) + '\n');
  } catch {
    // Observation must never alter the runtime under test.
  }
}

function toolNamesOf(options) {
  if (Array.isArray(options.tools)) return options.tools.map(String);
  return [];
}

function customToolNamesOf(options) {
  const custom = options.customTools;
  if (Array.isArray(custom)) return custom.map((tool) => tool && tool.name).filter(Boolean);
  if (custom && typeof custom === 'object') return Object.keys(custom);
  return [];
}

function factoryNamesOf(options) {
  const factories = options.extensionFactories;
  if (!Array.isArray(factories)) return [];
  return factories.map((entry, index) => {
    if (typeof entry === 'function') return entry.name || `<function:${index}>`;
    return entry && entry.name ? String(entry.name) : `<factory:${index}>`;
  });
}

function sessionManagerFacts(sessionManager) {
  if (!sessionManager) return { present: false };
  const facts = { present: true };
  try { facts.persisted = typeof sessionManager.isPersisted === 'function' ? sessionManager.isPersisted() : null; } catch (error) { facts.persistedError = String(error); }
  try { facts.sessionFile = typeof sessionManager.getSessionFile === 'function' ? sessionManager.getSessionFile() ?? null : null; } catch (error) { facts.sessionFileError = String(error); }
  try { facts.sessionId = typeof sessionManager.getSessionId === 'function' ? sessionManager.getSessionId() : null; } catch (error) { facts.sessionIdError = String(error); }
  try { facts.cwd = typeof sessionManager.getCwd === 'function' ? sessionManager.getCwd() : null; } catch (error) { facts.cwdError = String(error); }
  try { facts.sessionDir = typeof sessionManager.getSessionDir === 'function' ? sessionManager.getSessionDir() ?? null : null; } catch (error) { facts.sessionDirError = String(error); }
  return facts;
}

function extensionFacts(extensionsResult) {
  if (!extensionsResult || !Array.isArray(extensionsResult.extensions)) {
    return { available: false };
  }
  const mapList = (value) => value instanceof Map ? [...value.keys()] : [];
  return {
    available: true,
    errors: Array.isArray(extensionsResult.errors)
      ? extensionsResult.errors.map((error) => ({ path: error && error.path ? String(error.path) : null, error: error && error.error ? String(error.error) : String(error) }))
      : [],
    extensions: extensionsResult.extensions.map((ext) => ({
      path: ext && ext.path ? String(ext.path) : null,
      commands: mapList(ext && ext.commands),
      tools: mapList(ext && ext.tools),
      messageRenderers: mapList(ext && ext.messageRenderers),
      entryRenderers: mapList(ext && ext.entryRenderers),
      shortcuts: mapList(ext && ext.shortcuts),
      flags: mapList(ext && ext.flags),
      handlers: ext && ext.handlers instanceof Map
        ? Object.fromEntries([...ext.handlers].map(([event, list]) => [event, Array.isArray(list) ? list.length : 0]))
        : {},
    })),
  };
}

let sdkSequence = 0;
function wrapCreateAgentSession(original) {
  if (typeof original !== 'function') return original;
  return async function runtimeCoreCreateAgentSession(options = {}) {
    const spy = globalThis[SDK_SPY];
    const snapshot = spy ? spy.before(options) : undefined;
    try {
      const result = await original.call(this, options);
      if (spy) spy.after(options, result, snapshot);
      return result;
    } catch (error) {
      if (spy) spy.error(options, error, snapshot);
      throw error;
    }
  };
}
globalThis[SDK_SPY] = {
  wrapVirtual(namespace) {
    if (!namespace || typeof namespace !== 'object') return namespace;
    let original;
    try { original = namespace.createAgentSession; } catch { return namespace; }
    if (typeof original !== 'function') return namespace;
    const wrapped = wrapCreateAgentSession(original);
    return new Proxy(namespace, {
      get(target, property, receiver) {
        if (property === 'createAgentSession') return wrapped;
        return Reflect.get(target, property, receiver);
      },
    });
  },
  before(options) {
    const seq = ++sdkSequence;
    const runtimeLoader = options && options.resourceLoader;
    let loaderExtensions;
    try {
      loaderExtensions = runtimeLoader && typeof runtimeLoader.getExtensions === 'function'
        ? extensionFacts(runtimeLoader.getExtensions())
        : { available: false };
    } catch (error) {
      loaderExtensions = { available: false, error: String(error) };
    }
    return {
      seq,
      cwd: options && options.cwd ? options.cwd : null,
      agentDir: options && options.agentDir ? options.agentDir : null,
      tools: toolNamesOf(options || {}),
      customTools: customToolNamesOf(options || {}),
      extensionFactories: factoryNamesOf(options || {}),
      sessionManager: sessionManagerFacts(options && options.sessionManager),
      loaderExtensions,
      loaderLabel: runtimeLoader && runtimeLoader.constructor ? runtimeLoader.constructor.name : null,
    };
  },
  after(options, result, snapshot) {
    const extensionsResult = result && result.extensionsResult;
    const sessionManager = result && result.session && result.session.sessionManager;
    recordSdk({
      phase: 'session_created',
      ...snapshot,
      resultExtensions: extensionFacts(extensionsResult),
      resultSessionManager: sessionManagerFacts(sessionManager),
      modelFallbackMessage: result && result.modelFallbackMessage ? String(result.modelFallbackMessage).slice(0, 240) : null,
    });
  },
  error(options, error, snapshot) {
    recordSdk({
      phase: 'session_error',
      ...(snapshot || {}),
      error: String(error && (error.stack || error.message) || error),
    });
  },
};

const SDK_FILE_PATTERN = /node_modules[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]core[\\/]sdk\.js$/;
const SDK_SOURCE_MARKER = 'export async function createAgentSession(options = {}) {';

function transformSdkSource(input) {
  if (input === undefined || input === null) return input;
  let source = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
  if (!source.includes(SDK_SOURCE_MARKER) || source.includes('__runtimeCoreE2EOriginalCreateAgentSession')) {
    return input;
  }
  source = source.replace(SDK_SOURCE_MARKER, 'async function __runtimeCoreE2EOriginalCreateAgentSession(options = {}) {');
  source += `\nexport async function createAgentSession(options = {}) {\n` +
    `  const spy = globalThis[Symbol.for('runtime-core-e2e.sdk-spy')];\n` +
    `  const snapshot = spy ? spy.before(options) : undefined;\n` +
    `  try {\n` +
    `    const result = await __runtimeCoreE2EOriginalCreateAgentSession(options);\n` +
    `    if (spy) spy.after(options, result, snapshot);\n` +
    `    return result;\n` +
    `  } catch (error) {\n` +
    `    if (spy) spy.error(options, error, snapshot);\n` +
    `    throw error;\n` +
    `  }\n` +
    `}\n`;
  return source;
}

// Also cover loaders (e.g. jiti for TS extensions) that read SDK files through
// fs rather than Node's ESM loader. Only the exact SDK sdk.js path is touched.
try {
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function runtimeCoreReadFileSync(file, options) {
    const result = originalReadFileSync.apply(this, arguments);
    try {
      if (typeof file === 'string' && SDK_FILE_PATTERN.test(file)) {
        const transformed = transformSdkSource(result);
        if (transformed !== result) return Buffer.isBuffer(result) ? Buffer.from(transformed, 'utf8') : transformed;
      }
    } catch {
      // Observation must never alter the runtime under test.
    }
    return result;
  };
  moduleApi.syncBuiltinESMExports();
} catch (error) {
  recordSdk({ phase: 'fs_hook_error', error: String(error && (error.stack || error.message) || error) });
}

try {
  if (typeof moduleApi.registerHooks === 'function') {
    moduleApi.registerHooks({
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        if (!result || !url) return result;
        // jiti (TS extension entry) resolves host-provided packages through the
        // Pi bundle's VIRTUAL_MODULES object instead of node_modules/sdk.js.
        // Wrap the virtual SDK namespace so the same createAgentSession spy
        // observes real Worker sessions for both dist and TS runs.
        if (/dist[\\/]bundle[\\/]chunks[\\/]virtual-modules-[^/?#]+\.js(?:[?#].*)?$/.test(url)) {
          const rawVirtual = result.source;
          if (rawVirtual !== undefined && rawVirtual !== null) {
            const source = (typeof rawVirtual === 'string' ? rawVirtual : Buffer.from(rawVirtual).toString('utf8'));
            const needle = '"@earendil-works/pi-coding-agent":dist_exports3';
            if (source.includes(needle)) {
              const replacement = '"@earendil-works/pi-coding-agent":(globalThis[Symbol.for("runtime-core-e2e.sdk-spy")]&&globalThis[Symbol.for("runtime-core-e2e.sdk-spy")].wrapVirtual)?globalThis[Symbol.for("runtime-core-e2e.sdk-spy")].wrapVirtual(dist_exports3):dist_exports3';
              return { ...result, format: 'module', source: source.replaceAll(needle, replacement) };
            }
          }
          return result;
        }
        if (!/node_modules[\\/]@earendil-works[\\/]pi-coding-agent[\\/]dist[\\/]core[\\/]sdk\.js(?:[?#].*)?$/.test(url)) {
          return result;
        }
        const raw = result.source;
        if (raw === undefined || raw === null) return result;
        const transformed = transformSdkSource(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        if (transformed === raw || (typeof raw === 'string' && transformed === raw)) return result;
        return { ...result, format: 'module', source: transformed };
      },
    });
  }
} catch (error) {
  recordSdk({ phase: 'hook_error', error: String(error && (error.stack || error.message) || error) });
}
