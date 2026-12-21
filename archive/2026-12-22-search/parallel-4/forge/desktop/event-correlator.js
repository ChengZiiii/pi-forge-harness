export class ExecutionCorrelator {
    sessions = new Map();
    waiters = new Map();
    terminals = [];
    deletions = [];
    disconnected = null;
    state(id) {
        let state = this.sessions.get(id);
        if (!state) {
            state = { last: 0, gap: false, open: null, messages: new Map(), deleted: false };
            this.sessions.set(id, state);
        }
        return state;
    }
    registerPending(sessionID, messageID) {
        if (sessionID && messageID)
            this.state(sessionID);
    }
    lookup(id, message) {
        if (this.disconnected)
            return { status: "reduced", reason: this.disconnected };
        const state = this.state(id);
        if (state.deleted)
            return { status: "reduced", reason: "session deleted" };
        const span = state.messages.get(message);
        if (span)
            return span.reliable
                ? { status: "matched", executionKey: span.key, seq: span.seq }
                : { status: "reduced", reason: "durable seq gap inside this span" };
        if (state.gap)
            return { status: "reduced", reason: "durable seq gap observed" };
        return null;
    }
    correlate(sessionID, messageID, timeoutMs = 2000) {
        const found = this.lookup(sessionID, messageID);
        if (found)
            return Promise.resolve(found);
        return new Promise((resolve) => {
            const pending = this.waiters.get(sessionID) ?? new Set();
            this.waiters.set(sessionID, pending);
            const waiter = { messageID, settle: (result) => {
                    clearTimeout(timer);
                    pending.delete(waiter);
                    resolve(result);
                } };
            const timer = setTimeout(() => waiter.settle(this.lookup(sessionID, messageID) ??
                (this.state(sessionID).last === 0
                    ? { status: "reduced", reason: "no host events observed for this session" }
                    : { status: "timeout" })), timeoutMs);
            pending.add(waiter);
        });
    }
    observe(event) {
        if (!event || typeof event !== "object" || this.disconnected)
            return;
        const e = event;
        if (typeof e.type !== "string")
            return;
        const id = e.data?.sessionID ?? e.durable?.aggregateID;
        const seq = e.durable?.seq;
        if (typeof id !== "string" || !id || e.durable?.aggregateID !== id || typeof seq !== "number" || !Number.isSafeInteger(seq))
            return;
        const state = this.state(id);
        if (state.deleted || seq <= state.last)
            return;
        if (state.last && seq !== state.last + 1) {
            state.gap = true;
            if (state.open)
                state.open.reliable = false;
        }
        state.last = seq;
        if ((e.type.startsWith("session.execution.") || e.type === "session.step.started" || e.type === "session.deleted") && e.data?.sessionID !== id) {
            state.gap = true;
            if (state.open)
                state.open.reliable = false;
            return;
        }
        if (e.type === "session.execution.started") {
            if (typeof e.id !== "string" || !e.id) {
                if (state.open)
                    state.open.reliable = false;
                state.open = null;
                state.gap = true;
            }
            else {
                if (state.open)
                    state.open.reliable = false;
                state.open = { key: e.id, seq, reliable: true };
                state.gap = false;
            }
        }
        else if (e.type === "session.step.started" && typeof e.data?.assistantMessageID === "string") {
            if (state.open)
                state.messages.set(e.data.assistantMessageID, state.open);
            else
                this.settle(id, e.data.assistantMessageID, { status: "reduced", reason: "step without an observed execution start" });
        }
        else if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type)) {
            const span = state.open;
            const notice = { sessionID: id, kind: e.type.split(".").at(-1), executionKey: span?.key ?? null, seq, reliable: !!span?.reliable && !state.gap };
            state.open = null;
            // Synchronous tombstones must precede waking pending admission work.
            for (const cb of this.terminals)
                cb(notice);
        }
        else if (e.type === "session.deleted") {
            state.deleted = true;
            for (const cb of this.deletions)
                cb({ sessionID: id, seq });
        }
        for (const waiter of [...this.waiters.get(id) ?? []]) {
            const result = this.lookup(id, waiter.messageID);
            if (result)
                waiter.settle(result);
        }
    }
    settle(id, message, result) {
        for (const waiter of [...this.waiters.get(id) ?? []])
            if (waiter.messageID === message)
                waiter.settle(result);
    }
    onTerminal(cb) { this.terminals.push(cb); }
    onDeleted(cb) { this.deletions.push(cb); }
    diagnostic(id) {
        const state = this.sessions.get(id);
        const reason = this.disconnected ?? (state?.deleted ? "session deleted" : state?.gap ? "durable seq gap observed" : !state?.last ? "no host events observed for this session yet" : !state.open && !state.messages.size ? "no execution start observed" : null);
        return { reduced: reason !== null, reason };
    }
    abortAll(reason) {
        this.disconnected = reason;
        for (const pending of this.waiters.values())
            for (const waiter of [...pending])
                waiter.settle({ status: "reduced", reason });
    }
}
