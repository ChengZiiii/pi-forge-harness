import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Resolver-to-spawn proof decision (change: support-pi-web-bash).
 *
 * The installed Pi SDK resolver selects Git Bash, Cygwin/MSYS2, WSL launchers
 * (System32/Sysnative bash.exe, WindowsApps aliases, PATH fallback) and custom
 * wrappers. A Windows Job Object tracks only Windows processes, and arbitrary
 * command text can delegate writers into WSL or another broker outside the
 * Job, so spawnShell must withhold the whole-tree proof for every real shell
 * backend while preserving the existing resolver/transport and Job cleanup.
 */

const { spawnMock, windowsJobMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  windowsJobMock: vi.fn(),
}));

vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});
vi.mock("../src/forge/shell/win-job.js", () => ({ windowsJob: windowsJobMock }));

import { spawnShell } from "../src/forge/shell/process.js";

let sentPayloads: Array<Record<string, any>> = [];
let currentJob: {
  assign: ReturnType<typeof vi.fn>;
  empty: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function makeJob() {
  return {
    assign: vi.fn(),
    empty: vi.fn(() => true),
    terminate: vi.fn(),
    close: vi.fn(),
  };
}

function makeFakeChild() {
  const child: any = Object.assign(new EventEmitter(), {
    pid: 43210,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    connected: true,
    kill: vi.fn(),
    unref: vi.fn(),
    disconnect: vi.fn(),
    send: vi.fn((payload: Record<string, any>, callback?: (error?: Error | null) => void) => {
      sentPayloads.push(payload);
      callback?.(null);
      child.emit("message", { started: true });
    }),
  });
  return child;
}

function setEnv(overrides: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function withTemp(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "forge-shell-proof-"));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function writeExecutablePlaceholder(path: string) {
  mkdirSync(win32.dirname(path), { recursive: true });
  writeFileSync(path, "");
}

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => makeFakeChild());
  sentPayloads = [];
  currentJob = makeJob();
  windowsJobMock.mockReset();
  windowsJobMock.mockImplementation(() => currentJob);
});

afterEach(() => {
  vi.clearAllTimers();
});

describe.skipIf(process.platform !== "win32")("Windows resolver-to-spawn shell proof", () => {
  it("keeps the known native resolver path and Job cleanup but withholds enforced-boundary proof for arbitrary commands", () => {
    withTemp(root => {
      const programFiles = join(root, "Program Files");
      const gitBash = win32.join(programFiles, "Git", "bin", "bash.exe");
      writeExecutablePlaceholder(gitBash);
      const restore = setEnv({
        ProgramFiles: programFiles,
        "ProgramFiles(x86)": join(root, "Program Files (x86)"),
      });
      try {
        const tree = spawnShell(
          "printf native",
          root,
          { ...process.env, FORGE_KEEP: "yes" },
          undefined,
          true,
        );
        // Native Git Bash is resolved by the real SDK resolver, but arbitrary
        // command text can still invoke wsl.exe/WindowsApps/brokers outside
        // the Job, so the whole-tree proof must fail closed.
        expect(tree.treeProof).toBe("none");
        expect(tree.degraded).toBe(false);
        expect(currentJob.assign).toHaveBeenCalledOnce();
        expect(sentPayloads).toHaveLength(1);
        expect(sentPayloads[0].shell).toBe(gitBash);
        expect(sentPayloads[0].args[0]).toBe("-c");
        expect(sentPayloads[0].env.PI_BASH_COMMAND).toBe("printf native");
        expect(sentPayloads[0].env.FORGE_KEEP).toBe("yes");
        expect(sentPayloads[0].input).toBeUndefined();

        // Failing closed must not remove Job-based cleanup or timeout support.
        expect(tree.empty()).toBe(true);
        tree.terminate();
        expect(currentJob.terminate).toHaveBeenCalledOnce();
        tree.dispose();
        expect(currentJob.close).toHaveBeenCalledOnce();
      } finally { restore(); }
    });
  });

  it.each(["System32", "Sysnative"])(
    "withholds proof for the SDK-resolved legacy WSL launcher under %s",
    directory => {
      withTemp(root => {
        const systemRoot = join(root, "Windows");
        const wslBash = win32.join(systemRoot, directory, "bash.exe");
        writeExecutablePlaceholder(wslBash);
        const restore = setEnv({ SystemRoot: systemRoot });
        try {
          const tree = spawnShell("printf wsl", root, { ...process.env }, wslBash, true);
          expect(tree.treeProof).toBe("none");
          expect(tree.degraded).toBe(false);
          expect(sentPayloads[0].shell).toBe(wslBash);
          expect(sentPayloads[0].args).toEqual(["-s"]);
          expect(sentPayloads[0].input).toBe("printf wsl");
          expect(currentJob.assign).toHaveBeenCalledOnce();
          tree.dispose();
        } finally { restore(); }
      });
    },
  );

  it("withholds proof for the SDK-resolved WindowsApps WSL alias", () => {
    withTemp(root => {
      const wslBash = win32.join(root, "WindowsApps", "bash.exe");
      writeExecutablePlaceholder(wslBash);
      const tree = spawnShell("printf store-wsl", root, { ...process.env }, wslBash, true);
      expect(tree.treeProof).toBe("none");
      expect(tree.degraded).toBe(false);
      expect(sentPayloads[0].shell).toBe(wslBash);
      expect(sentPayloads[0].args).toEqual(["-c", "printf store-wsl"]);
      expect(sentPayloads[0].input).toBeUndefined();
      expect(currentJob.assign).toHaveBeenCalledOnce();
      tree.dispose();
    });
  });

  it("withholds proof when the SDK PATH fallback resolves a WSL launcher", () => {
    withTemp(root => {
      const systemRoot = join(root, "Windows");
      const fallbackDir = win32.join(systemRoot, "System32");
      const wslBash = win32.join(fallbackDir, "bash.exe");
      writeExecutablePlaceholder(wslBash);
      const emptyProgramFiles = join(root, "no Program Files");
      mkdirSync(emptyProgramFiles, { recursive: true });
      const realSystem32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      const restore = setEnv({
        SystemRoot: systemRoot,
        ProgramFiles: emptyProgramFiles,
        "ProgramFiles(x86)": emptyProgramFiles,
        PATH: [fallbackDir, realSystem32].join(";"),
      });
      try {
        const tree = spawnShell("printf fallback-wsl", root, process.env, undefined, true);
        expect(tree.treeProof).toBe("none");
        expect(tree.degraded).toBe(false);
        expect(sentPayloads[0].shell.toLowerCase()).toBe(wslBash.toLowerCase());
        expect(sentPayloads[0].args).toEqual(["-s"]);
        expect(sentPayloads[0].input).toBe("printf fallback-wsl");
        expect(currentJob.assign).toHaveBeenCalledOnce();
        tree.dispose();
      } finally { restore(); }
    });
  });

  it.each([
    {
      label: "a custom batch wrapper",
      path: (root: string) => {
        const wrapper = join(root, "custom-bash.cmd");
        writeFileSync(wrapper, "@echo off\r\n");
        return wrapper;
      },
      argv: ["-c", "printf wrapper"],
      usesEnvTransport: false,
    },
    {
      label: "an unknown bash.exe wrapper outside known installs",
      path: (root: string) => {
        const wrapper = win32.join(root, "custom-tools", "bin", "bash.exe");
        writeExecutablePlaceholder(wrapper);
        return wrapper;
      },
      argv: ["-c"],
      usesEnvTransport: true,
    },
  ])("withholds proof for $label", ({ path, argv, usesEnvTransport }) => {
    withTemp(root => {
      const wrapper = path(root);
      const tree = spawnShell("printf wrapper", root, { ...process.env }, wrapper, true);
      expect(tree.treeProof).toBe("none");
      expect(tree.degraded).toBe(false);
      expect(sentPayloads[0].shell).toBe(wrapper);
      expect(sentPayloads[0].args[0]).toBe("-c");
      expect(sentPayloads[0].args).toHaveLength(2);
      if (usesEnvTransport) {
        expect(sentPayloads[0].env.PI_BASH_COMMAND).toBe("printf wrapper");
      } else {
        expect(sentPayloads[0].args).toEqual(argv);
      }
      expect(sentPayloads[0].input).toBeUndefined();
      tree.dispose();
    });
  });
});
