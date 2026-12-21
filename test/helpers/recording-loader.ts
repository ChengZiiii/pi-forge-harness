/**
 * Shared recording DefaultResourceLoader double for agent-runner unit tests.
 *
 * Mirrors the real SDK DefaultResourceLoader.loadExtensionFactories (Pi 1.10.0,
 * dist/core/resource-loader.js): reload() actually runs every inline factory
 * (including the shared harness core factory the runner injects) against a
 * recording ExtensionAPI, and getExtensions() returns the handlers/tools the
 * factories really installed. Factory failures land in `errors`, so the
 * runner's verifyHarnessExtensionLoaded core check observes a genuine
 * session_before_compact hook instead of a stubbed success, and a factory that
 * throws fails closed. Discovery stays disabled: only the factories the caller
 * passes in are executed, never arbitrary code.
 */
import type { InlineExtension, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";

/** Recording ExtensionAPI surface used by the inline factories under test. */
interface RecordingPi {
  on(event: string, handler: (...args: unknown[]) => Promise<unknown> | unknown): () => void;
  registerTool(tool: { name: string; [key: string]: unknown }): void;
}

interface RecordingOptions {
  extensionFactories?: InlineExtension[];
}

export interface LoaderRecording {
  /** Handlers per event, keyed exactly like the SDK Extension.handlers map. */
  handlers: Map<string, Array<(...args: unknown[]) => Promise<unknown>>>;
  /** Tools registered during loading, keyed by tool name. */
  tools: Map<string, { name: string; [key: string]: unknown }>;
}

/**
 * Build a loader double whose reload() runs the given inline factories for
 * real. `onConstruct` (optional) is called with the options in the constructor
 * so tests can keep capturing loader options (e.g. the systemPromptOverride
 * assertions in messaging-runner).
 */
export function createRecordingLoaderDouble(onConstruct?: (options: RecordingOptions) => void) {
  class DefaultResourceLoader {
    private readonly options: RecordingOptions;
    private extensionsResult: LoadExtensionsResult;

    constructor(options: RecordingOptions) {
      this.options = options;
      onConstruct?.(options);
      this.extensionsResult = { extensions: [], errors: [], warnings: [], runtime: undefined as never };
    }

    async reload(): Promise<void> {
      const extensions: LoadExtensionsResult["extensions"] = [];
      const errors: LoadExtensionsResult["errors"] = [];
      for (const [index, input] of (this.options.extensionFactories ?? []).entries()) {
        const named = typeof input !== "function";
        const factory = named ? input.factory : input;
        const path = `<inline:${named ? input.name : index + 1}>`;
        const recording: LoaderRecording = { handlers: new Map(), tools: new Map() };
        const pi: RecordingPi = {
          on(event, handler) {
            const list = recording.handlers.get(event) ?? [];
            list.push(handler);
            recording.handlers.set(event, list);
            return () => {
              const current = recording.handlers.get(event) ?? [];
              const at = current.indexOf(handler);
              if (at >= 0) current.splice(at, 1);
              if (current.length === 0) recording.handlers.delete(event);
            };
          },
          registerTool(tool) {
            recording.tools.set(tool.name, tool);
          },
        };
        try {
          await factory(pi as never);
          extensions.push({ path, resolvedPath: path, ...recording });
        } catch (error) {
          errors.push({ path, error: error instanceof Error ? error.message : String(error) });
        }
      }
      this.extensionsResult = { extensions, errors, warnings: [], runtime: undefined as never } as LoadExtensionsResult;
    }

    getExtensions(): LoadExtensionsResult {
      return this.extensionsResult;
    }
  }
  return DefaultResourceLoader;
}
