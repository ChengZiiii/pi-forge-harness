/**
 * win-serial.ts — isolated, default-off Windows Bash serial compatibility.
 *
 * Windows keeps normal launch concurrency by default. When the user opts in
 * with `PI_FORGE_WINDOWS_BASH_SERIAL=startup|host`, launches in this host
 * process share one FIFO gate:
 *
 *   startup  one shell launch may be in its startup phase (spawn + real
 *            startup receipt) at a time; commands then run concurrently.
 *   host     one shell lifetime per host process at a time (foreground,
 *            background, parent and child workers all share this gate).
 *
 * Queue wait counts against the caller's absolute deadline; a pre-aborted
 * request or one whose deadline expires while queued never spawns a process.
 * The gate never retries a failed launch and never inspects output/stderr.
 */

export const WINDOWS_BASH_SERIAL_ENV = "PI_FORGE_WINDOWS_BASH_SERIAL"

export type WindowsBashSerialMode = "off" | "startup" | "host"
export type WindowsBashSerialEnabledMode = Exclude<WindowsBashSerialMode, "off">

export function parseWindowsBashSerialMode(value: string | undefined): WindowsBashSerialMode {
  const normalized = (value ?? "").trim().toLowerCase()
  if (normalized === "startup") return "startup"
  if (normalized === "host") return "host"
  return "off"
}

/** Resolve the isolated option. It only applies on Windows; default is off. */
export function resolveWindowsBashSerialMode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WindowsBashSerialMode {
  if (platform !== "win32") return "off"
  return parseWindowsBashSerialMode(env[WINDOWS_BASH_SERIAL_ENV])
}

export class WindowsBashSerialTimeoutError extends Error {
  readonly serialMode: WindowsBashSerialEnabledMode
  readonly queueWaitMs: number

  constructor(mode: WindowsBashSerialEnabledMode, queueWaitMs: number) {
    super("Shell budget exhausted while waiting for Windows Bash serial launch slot")
    this.name = "WindowsBashSerialTimeoutError"
    this.serialMode = mode
    this.queueWaitMs = queueWaitMs
  }
}

export interface WindowsBashSerialSlot {
  mode: WindowsBashSerialEnabledMode
  queueWaitMs: number
  release(): void
}

interface SerialWaiter {
  enqueuedAt: number
  settled: boolean
  resolve(slot: WindowsBashSerialSlot): void
  reject(error: unknown): void
  cleanup(): void
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason !== undefined
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError")
}

class SerialGate {
  private holder = false
  private queue: SerialWaiter[] = []

  constructor(private readonly mode: WindowsBashSerialEnabledMode) {}

  acquire(options: { signal?: AbortSignal; deadline: number }): Promise<WindowsBashSerialSlot> {
    const { signal, deadline } = options
    const now = performance.now()
    if (signal?.aborted) return Promise.reject(abortError(signal))
    if (deadline <= now) return Promise.reject(new WindowsBashSerialTimeoutError(this.mode, 0))
    if (!this.holder) {
      this.holder = true
      return Promise.resolve(this.makeSlot(0))
    }
    return new Promise<WindowsBashSerialSlot>((resolve, reject) => {
      const waiter: SerialWaiter = {
        enqueuedAt: now,
        settled: false,
        resolve,
        reject,
        cleanup: () => {},
      }
      const abortListener = () => {
        if (waiter.settled) return
        this.removeWaiter(waiter)
        this.failWaiter(waiter, abortError(signal!))
      }
      const timer = setTimeout(() => {
        if (waiter.settled) return
        this.removeWaiter(waiter)
        this.failWaiter(waiter, new WindowsBashSerialTimeoutError(this.mode, Math.max(0, performance.now() - waiter.enqueuedAt)))
      }, Math.max(0, deadline - now))
      waiter.cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abortListener)
      }
      signal?.addEventListener("abort", abortListener, { once: true })
      this.queue.push(waiter)
    })
  }

  private removeWaiter(waiter: SerialWaiter): void {
    const index = this.queue.indexOf(waiter)
    if (index >= 0) this.queue.splice(index, 1)
  }

  private failWaiter(waiter: SerialWaiter, error: unknown): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.cleanup()
    waiter.reject(error)
  }

  private makeSlot(queueWaitMs: number): WindowsBashSerialSlot {
    let released = false
    return {
      mode: this.mode,
      queueWaitMs,
      release: () => {
        if (released) return
        released = true
        this.releaseHolder()
      },
    }
  }

  private releaseHolder(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!
      if (next.settled) continue
      next.settled = true
      next.cleanup()
      next.resolve(this.makeSlot(Math.max(0, performance.now() - next.enqueuedAt)))
      return // holder stays true, now owned by the granted waiter
    }
    this.holder = false
  }

  reset(): void {
    for (const waiter of this.queue.splice(0)) {
      if (waiter.settled) continue
      waiter.settled = true
      waiter.cleanup()
      waiter.reject(new Error("Windows Bash serial gate reset"))
    }
    this.holder = false
  }
}

const gates: Record<WindowsBashSerialEnabledMode, SerialGate> = {
  startup: new SerialGate("startup"),
  host: new SerialGate("host"),
}

/** Acquire the shared per-host-process slot for an enabled serial mode. */
export function acquireWindowsShellSerialSlot(
  mode: WindowsBashSerialEnabledMode,
  options: { signal?: AbortSignal; deadline: number },
): Promise<WindowsBashSerialSlot> {
  return gates[mode].acquire(options)
}

/** Test hook: clear both gates without touching any shell process. */
export function __resetWindowsShellSerialForTests(): void {
  gates.startup.reset()
  gates.host.reset()
}
