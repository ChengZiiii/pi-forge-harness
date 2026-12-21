// Physical transport ownership is separate from each host session's state.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { McpClient, childTransport } from "./mcp-client.js";
import { ComputerSession, REQUIRED_TOOLS, TELEMETRY_ENV, sessionEndedRefusal } from "./session.js";
import { LifecycleManager } from "./lifecycle.js";
export class SharedDriver {
    manager;
    client = null;
    starting = null;
    closed = false;
    handles = new Map();
    lease = new AsyncLocalStorage();
    prefix = `cu-${randomUUID()}`;
    pid;
    invalidatedClient = null;
    invocation;
    deps;
    opts;
    constructor(invocation, deps = {}, opts = {}) {
        this.invocation = invocation;
        this.deps = deps;
        this.opts = opts;
        this.manager = new LifecycleManager({
            call: async (tool, args, timeout) => {
                if (!this.isAlive())
                    return;
                const result = await this.client.call(tool, args, timeout);
                if (result.isError)
                    throw new Error(JSON.stringify(result.structured ?? result.content));
                return result;
            },
            isAlive: () => this.isAlive(),
            kill: () => this.kill(),
        }, deps);
        this.manager.correlator.onTerminal((notice) => this.manager.handleTerminal(notice));
        this.manager.correlator.onDeleted((notice) => {
            this.manager.handleDeleted(notice);
            this.handles.delete(notice.sessionID);
        });
    }
    owner(id) {
        if (!id?.trim())
            throw new Error("missing_session_id: desktop control requires a host session identity");
        if (this.closed)
            throw new Error("plugin is closing");
        let handle = this.handles.get(id);
        if (!handle) {
            handle = new ComputerSession(this.invocation, `${this.prefix}-${this.handles.size}`, this.deps, this.opts);
            handle.shared = this;
            handle.ownerID = id;
            if (!this.manager.ensureOwner(id, handle))
                throw new Error("stale_owner: host session was deleted");
            this.handles.set(id, handle);
        }
        return handle;
    }
    useLegacyEvents() { this.manager.legacyEvents = true; }
    register(id, message) { this.manager.registerExecution(id, message); }
    operation(handle, message, signal, work) {
        return this.manager.admit(handle.ownerID, message, (lease) => this.lease.run(lease, async () => {
            if (this.client?.crashed)
                this.invalidateCrash();
            return work();
        }), { signal });
    }
    isAlive() { return !!this.client && !this.client.crashed && !this.client.disposed; }
    currentDriverPid() { return this.pid; }
    async connect() {
        if (this.closed)
            throw new Error("plugin is closing");
        if (this.starting)
            return this.starting;
        if (this.isAlive())
            return this.client;
        if (this.client?.crashed)
            this.invalidateCrash();
        if (!this.starting) {
            const transport = (this.deps.spawnTransport ?? childTransport)(this.invocation.command, this.invocation.args, TELEMETRY_ENV);
            this.pid = transport.pid?.();
            const client = new McpClient(transport, { name: "opencode-computer-use", version: "0.5.1" });
            // Retain the starting child immediately: close can kill it during handshake.
            this.client = client;
            this.starting = (async () => {
                await client.initialize();
                if (this.closed)
                    throw new Error("plugin closed during driver initialization");
                const missing = client.missingTools(REQUIRED_TOOLS);
                if (missing.length)
                    throw new Error(`cua-driver lacks required MCP tools: ${missing.join(", ")}`);
                for (const name of ["start_session", "end_session"]) {
                    if (!client.supportsSessionParam(name))
                        throw new Error(`cua-driver ${name} does not advertise named session support`);
                }
                return client;
            })().catch((error) => { client.dispose(); throw error; }).finally(() => { this.starting = null; });
        }
        return this.starting;
    }
    call(handle, tool, args, timeout) {
        const work = () => this.dispatch(handle, tool, args, timeout);
        const lease = this.lease.getStore();
        const guarded = async () => {
            try {
                return await work();
            }
            catch (error) {
                if (this.client?.crashed)
                    this.invalidateCrash();
                throw error;
            }
        };
        return lease && lease === this.manager.currentLease() ? guarded() : this.manager.enqueueDirect(guarded);
    }
    async dispatch(handle, tool, args, timeout) {
        if (this.closed)
            throw new Error("plugin is closing");
        const owner = this.manager.owner(handle.ownerID);
        if (!owner || owner.handle !== handle)
            throw new Error("stale_owner: host session deleted");
        const revision = handle.revision;
        const client = await this.connect();
        if (revision !== handle.revision && !["get_window_state", "get_desktop_state", "list_apps", "list_windows", "get_cursor_position"].includes(tool))
            throw new Error("stale_target: driver changed before dispatch; capture again");
        if (this.closed)
            throw new Error("plugin is closing");
        if (!handle.lifecycleActive) {
            const started = await client.call("start_session", { session: owner.label }, 10_000);
            if (started.isError)
                throw new Error(`start_session refused: ${JSON.stringify(started.structured ?? started.content)}`);
            handle.lifecycleActive = true;
            if (this.closed)
                throw new Error("plugin closed during lifecycle start");
            if (client.serverTools.includes("set_agent_cursor_enabled") && client.supportsSessionParam("set_agent_cursor_enabled")) {
                await client.call("set_agent_cursor_enabled", { session: owner.label, enabled: this.opts.agentCursor === true }, 10_000);
            }
        }
        if (this.closed)
            throw new Error("plugin closed before dispatch");
        const { session: _ignored, ...safeArgs } = args;
        const addressed = client.supportsSessionParam(tool) ? { ...safeArgs, session: owner.label } : safeArgs;
        try {
            const result = await client.call(tool, addressed, timeout);
            if (sessionEndedRefusal(result) === null)
                return result;
            const namedWasActive = handle.lifecycleActive;
            handle.invalidateTarget();
            handle.lifecycleActive = namedWasActive;
            if (this.closed)
                throw new Error("plugin closed before session recovery");
            const revival = await client.call("start_session", client.supportsSessionParam(tool) ? { session: owner.label } : {}, 10_000);
            if (revival.isError)
                return revival;
            handle.lifecycleActive = true;
            handle.restarted = true;
            handle.restartReason = "session-ended";
            if (this.closed)
                throw new Error("plugin closed before recovery retry");
            if (!["get_window_state", "get_desktop_state", "get_accessibility_tree", "list_apps", "list_windows", "verify_state", "zoom"].includes(tool))
                throw new Error("input result unknown after session ended; capture and verify before any retry");
            const retried = await client.call(tool, addressed, timeout);
            if (sessionEndedRefusal(retried) !== null)
                throw new Error("cua-driver refused again with session_ended after one retry");
            return retried;
        }
        catch (error) {
            if (client.crashed)
                this.invalidateCrash();
            throw error;
        }
    }
    // Diagnostics do not create an anonymous lifecycle or launch a child.
    async health() {
        if (!this.isAlive())
            return { running: false, lifecycle: "lazy; no driver process" };
        return this.manager.enqueueDirect(async () => {
            try {
                const result = await this.client.call("health_report", {}, 10_000);
                return { ...(result.structured ?? {}), ...(result.isError ? { degraded: result.content } : {}) };
            }
            catch (error) {
                if (this.client?.crashed)
                    this.invalidateCrash();
                throw error;
            }
        });
    }
    close() {
        this.closed = true;
        return this.manager.close();
    }
    invalidateCrash() {
        if (this.invalidatedClient === this.client)
            return;
        this.invalidatedClient = this.client;
        for (const state of this.handles.values()) {
            state.invalidateTarget();
            state.restarted = true;
            state.restartReason = "crash";
        }
    }
    kill() { this.closed = true; this.client?.dispose(); }
}
