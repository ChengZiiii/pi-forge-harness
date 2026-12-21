/**
 * swarm-join.ts — Swarm coordination for dynamic agent groups
 *
 * Manages runtime join/leave swarms with configurable delivery strategies
 * (live streaming, quorum, batch). Unlike fixed GroupJoinManager, swarms
 * accept agents at runtime and deliver results via aggregation strategies.
 */
import { logger } from "./logger.js";
// ============================================================================
// Constants
// ============================================================================
const DEFAULT_SWARM_TIMEOUT = 30_000;
const STRAGGLER_TIMEOUT = 15_000;
const DEFAULT_QUORUM_PERCENT = 0.5;
const DEFAULT_MAX_DELIVERY_RATE = 10; // per second
const RATE_LIMIT_WINDOW_MS = 1_000;
// ============================================================================
// SwarmCoordinator
// ============================================================================
export class SwarmCoordinator {
    swarms = new Map();
    agentToSwarm = new Map();
    deliverCb;
    defaultSwarmTimeout;
    /** Global metrics aggregator. */
    metrics;
    constructor(deliverCb, defaultSwarmTimeout) {
        this.deliverCb = deliverCb;
        this.defaultSwarmTimeout = defaultSwarmTimeout ?? DEFAULT_SWARM_TIMEOUT;
        this.metrics = new SwarmMetricsCollector();
    }
    createSwarm(configOrName) {
        const config = typeof configOrName === "string"
            ? { name: configOrName || `Swarm ${this.swarms.size + 1}` }
            : (configOrName || {});
        const swarmId = config.swarmId || `swarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const fullConfig = {
            swarmTimeout: this.defaultSwarmTimeout,
            stragglerTimeout: STRAGGLER_TIMEOUT,
            quorumMin: 1,
            quorumPercent: DEFAULT_QUORUM_PERCENT,
            maxDeliveryRate: DEFAULT_MAX_DELIVERY_RATE,
            autoCleanup: true,
            name: config.name ?? `Swarm ${this.swarms.size + 1}`,
            strategy: "live",
            ...config,
            swarmId,
        };
        const swarm = {
            config: fullConfig,
            agents: new Map(),
            completedRecords: new Map(),
            deliveredRecordIds: new Set(),
            delivered: false,
            isStraggler: false,
            epoch: 0,
            deliveryTimestamps: [],
        };
        this.swarms.set(swarmId, swarm);
        this.emit(swarm, { type: "swarm:created", timestamp: Date.now() });
        logger.info(`Swarm created`, { swarmId, name: fullConfig.name, strategy: fullConfig.strategy });
        return swarmId;
    }
    /**
     * Dispose a swarm and clean up all resources.
     */
    disposeSwarm(swarmId) {
        const swarm = this.swarms.get(swarmId);
        if (!swarm)
            return false;
        if (swarm.timeoutHandle)
            clearTimeout(swarm.timeoutHandle);
        for (const [agentId] of swarm.agents) {
            this.agentToSwarm.delete(agentId);
        }
        this.swarms.delete(swarmId);
        this.emit(swarm, { type: "swarm:disposed", timestamp: Date.now() });
        logger.info(`Swarm disposed`, { swarmId });
        return true;
    }
    // --------------------------------------------------------------------------
    // Agent Membership
    // --------------------------------------------------------------------------
    /**
     * Add an agent to a swarm at runtime. Core primitive for dynamic collaboration.
     */
    addAgentToSwarm(swarmId, agentId) {
        if (!this.swarms.has(swarmId)) {
            this.createSwarm({ swarmId, name: `Swarm ${this.swarms.size + 1}` });
        }
        const swarm = this.swarms.get(swarmId);
        if (swarm.delivered) {
            logger.warn(`Cannot join swarm ${swarmId}: already delivered`, { agentId });
            return false;
        }
        // Remove from previous swarm if any
        const prevSwarmId = this.agentToSwarm.get(agentId);
        if (prevSwarmId && prevSwarmId !== swarmId) {
            this.removeAgentFromSwarm(agentId);
        }
        const state = {
            agentId,
            status: "idle",
            joinedAt: Date.now(),
        };
        swarm.agents.set(agentId, state);
        this.agentToSwarm.set(agentId, swarmId);
        this.emit(swarm, { type: "agent:joined", agentId, timestamp: Date.now() });
        return true;
    }
    /**
     * Remove an agent from its swarm. Supports graceful leave.
     */
    removeAgentFromSwarm(agentId) {
        const swarmId = this.agentToSwarm.get(agentId);
        if (!swarmId)
            return false;
        const swarm = this.swarms.get(swarmId);
        if (!swarm)
            return false;
        const agent = swarm.agents.get(agentId);
        if (agent) {
            agent.status = "left";
            this.emit(swarm, { type: "agent:left", agentId, reason: "manual", timestamp: Date.now() });
        }
        swarm.agents.delete(agentId);
        swarm.completedRecords.delete(agentId);
        this.agentToSwarm.delete(agentId);
        // Cleanup empty swarm
        if (swarm.config.autoCleanup && swarm.agents.size === 0) {
            this.disposeSwarm(swarmId);
        }
        return true;
    }
    // --------------------------------------------------------------------------
    // Completion & Delivery
    // --------------------------------------------------------------------------
    /**
     * Called when a swarm agent completes its task.
     *
     * Strategies:
     * - "live":   Deliver immediately (streaming collaboration)
     * - "quorum": Deliver when quorum reached
     * - "batch":  Traditional batch, hold until all complete or timeout
     */
    onAgentComplete(record) {
        const swarmId = this.agentToSwarm.get(record.id);
        if (!swarmId)
            return "pass";
        const swarm = this.swarms.get(swarmId);
        if (!swarm || swarm.delivered)
            return "pass";
        if (swarm.completedRecords.has(record.id))
            return "pass";
        const agent = swarm.agents.get(record.id);
        if (!agent)
            return "pass";
        agent.status = "completed";
        agent.completedAt = Date.now();
        agent.record = record;
        swarm.completedRecords.set(record.id, record);
        this.emit(swarm, { type: "agent:completed", agentId: record.id, record, timestamp: Date.now() });
        const strategy = swarm.config.strategy || "live";
        const allCompleted = swarm.completedRecords.size >= swarm.agents.size;
        // Check quorum
        const quorumRequired = this.computeQuorumRequired(swarm);
        const quorumMet = swarm.completedRecords.size >= quorumRequired;
        if (allCompleted) {
            // Everyone done — deliver full batch
            this.deliverBatch(swarm, false, { quorumMet: true, timedOut: false });
            return "delivered";
        }
        if (strategy === "live" && quorumMet) {
            // Live delivery: stream results as they come in, but respect rate limits
            if (this.checkRateLimit(swarm)) {
                this.deliverBatch(swarm, true, { quorumMet: true, timedOut: false });
            }
        }
        else if (strategy === "quorum" && quorumMet) {
            this.deliverBatch(swarm, false, { quorumMet: true, timedOut: false });
            return "delivered";
        }
        // Start timeout on first completion
        if (!swarm.timeoutHandle) {
            const timeout = swarm.isStraggler ? swarm.config.stragglerTimeout : swarm.config.swarmTimeout;
            swarm.timeoutHandle = setTimeout(() => this.onTimeout(swarm), timeout);
        }
        return strategy === "live" && quorumMet ? "delivered" : "held";
    }
    // --------------------------------------------------------------------------
    // Timeout & Delivery Internals
    // --------------------------------------------------------------------------
    onTimeout(swarm) {
        if (swarm.delivered)
            return;
        swarm.timeoutHandle = undefined;
        const completedIds = [...swarm.completedRecords.keys()];
        const remaining = new Set();
        for (const [id, agent] of swarm.agents) {
            if (!swarm.completedRecords.has(id) && agent.status !== "left" && agent.status !== "failed") {
                remaining.add(id);
            }
        }
        const completedThisWave = completedIds
            .filter((id) => !swarm.deliveredRecordIds.has(id))
            .map((id) => swarm.completedRecords.get(id))
            .filter((record) => record !== undefined);
        if (completedThisWave.length > 0) {
            const quorumMet = swarm.completedRecords.size >= this.computeQuorumRequired(swarm);
            this.deliverBatch(swarm, true, { quorumMet, timedOut: true });
        }
        this.emit(swarm, { type: "timeout", pendingAgents: [...remaining], timestamp: Date.now() });
        // Reset for next wave
        swarm.completedRecords.clear();
        swarm.deliveredRecordIds.clear();
        swarm.isStraggler = true;
        swarm.epoch++;
        if (remaining.size === 0) {
            this.disposeSwarm(swarm.config.swarmId);
            return;
        }
        // Shrink active set to remaining agents
        for (const id of completedIds) {
            this.agentToSwarm.delete(id);
        }
        for (const [id, agent] of swarm.agents) {
            if (!remaining.has(id)) {
                swarm.agents.delete(id);
            }
            else {
                agent.status = "running";
                agent.record = undefined;
                agent.completedAt = undefined;
            }
        }
    }
    deliverBatch(swarm, partial, opts) {
        if (swarm.timeoutHandle) {
            clearTimeout(swarm.timeoutHandle);
            swarm.timeoutHandle = undefined;
        }
        const records = [...swarm.completedRecords.values()];
        if (records.length === 0)
            return;
        swarm.epoch++;
        const pendingCount = swarm.agents.size - swarm.completedRecords.size;
        const meta = {
            strategy: swarm.config.strategy || "live",
            contributorCount: records.length,
            pendingCount: Math.max(0, pendingCount),
            epoch: swarm.epoch,
            timedOut: opts.timedOut,
            quorumMet: opts.quorumMet,
            ...(swarm.config.missingMembers ? { missingMembers: swarm.config.missingMembers } : {}),
        };
        // Track rate limit
        swarm.deliveryTimestamps.push(Date.now());
        this.cleanupRateLimit(swarm);
        // Mark delivered records
        for (const record of records) {
            swarm.deliveredRecordIds.add(record.id);
        }
        // Metrics
        this.metrics.recordDelivery(swarm.config.swarmId, records.length, partial, opts.timedOut);
        // Safe delivery with error boundary
        try {
            this.deliverCb(records, partial, swarm.config.swarmId, meta);
        }
        catch (err) {
            logger.error(`Swarm delivery callback failed`, {
                swarmId: swarm.config.swarmId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
        this.emit(swarm, { type: "delivery", records, partial, meta, timestamp: Date.now() });
        if (!partial) {
            swarm.delivered = true;
            if (swarm.config.autoCleanup) {
                // Delayed cleanup to allow post-delivery queries
                setTimeout(() => this.disposeSwarm(swarm.config.swarmId), 5_000);
            }
        }
    }
    // --------------------------------------------------------------------------
    // Rate Limiting
    // --------------------------------------------------------------------------
    checkRateLimit(swarm) {
        this.cleanupRateLimit(swarm);
        const maxRate = swarm.config.maxDeliveryRate || DEFAULT_MAX_DELIVERY_RATE;
        return swarm.deliveryTimestamps.length < maxRate;
    }
    cleanupRateLimit(swarm) {
        const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
        swarm.deliveryTimestamps = swarm.deliveryTimestamps.filter((ts) => ts > cutoff);
    }
    // --------------------------------------------------------------------------
    // Quorum
    // --------------------------------------------------------------------------
    computeQuorumRequired(swarm) {
        const total = swarm.agents.size;
        const min = swarm.config.quorumMin || 1;
        const pct = swarm.config.quorumPercent || DEFAULT_QUORUM_PERCENT;
        return Math.max(min, Math.ceil(total * pct));
    }
    // --------------------------------------------------------------------------
    // Event Emission
    // --------------------------------------------------------------------------
    emit(swarm, event) {
        try {
            swarm.config.onStateChange?.(swarm.config.swarmId, event);
        }
        catch (err) {
            logger.warn(`Swarm stateChange handler failed`, {
                swarmId: swarm.config.swarmId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    // --------------------------------------------------------------------------
    // Query APIs (Dashboard / UI)
    // --------------------------------------------------------------------------
    listSwarms() {
        return [...this.swarms.values()].map((swarm) => ({
            swarmId: swarm.config.swarmId,
            name: swarm.config.name,
            agentCount: swarm.agents.size,
            strategy: swarm.config.strategy || "live",
        }));
    }
    getSwarmMetrics(swarmId) {
        return this.metrics.getMetrics(swarmId);
    }
    dispose() {
        for (const swarm of this.swarms.values()) {
            if (swarm.timeoutHandle)
                clearTimeout(swarm.timeoutHandle);
        }
        this.swarms.clear();
        this.agentToSwarm.clear();
        this.metrics.reset();
    }
}
class SwarmMetricsCollector {
    data = {
        totalDeliveries: 0,
        totalRecordsDelivered: 0,
        partialDeliveries: 0,
        timedOutDeliveries: 0,
        bySwarm: {},
    };
    latencies = [];
    recordDelivery(swarmId, recordCount, partial, timedOut) {
        this.data.totalDeliveries++;
        this.data.totalRecordsDelivered += recordCount;
        if (partial)
            this.data.partialDeliveries++;
        if (timedOut)
            this.data.timedOutDeliveries++;
        if (!this.data.bySwarm[swarmId]) {
            this.data.bySwarm[swarmId] = { deliveries: 0, records: 0, partials: 0, timeouts: 0 };
        }
        const s = this.data.bySwarm[swarmId];
        s.deliveries++;
        s.records += recordCount;
        if (partial)
            s.partials++;
        if (timedOut)
            s.timeouts++;
    }
    recordLatency(ms) {
        this.latencies.push(ms);
        if (this.latencies.length > 1000)
            this.latencies.shift();
    }
    getMetrics(swarmId) {
        const avg = this.latencies.length > 0
            ? this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length
            : undefined;
        return {
            ...this.data,
            averageLatencyMs: avg,
            bySwarm: swarmId ? { [swarmId]: this.data.bySwarm[swarmId] || { deliveries: 0, records: 0, partials: 0, timeouts: 0 } } : { ...this.data.bySwarm },
        };
    }
    reset() {
        this.data = {
            totalDeliveries: 0,
            totalRecordsDelivered: 0,
            partialDeliveries: 0,
            timedOutDeliveries: 0,
            bySwarm: {},
        };
        this.latencies = [];
    }
}
// ============================================================================
// Singleton & UI Helpers
// ============================================================================
let activeSwarmCoordinator = null;
export function setActiveSwarmCoordinator(coordinator) {
    activeSwarmCoordinator = coordinator;
}
export function getSwarmCoordinator() {
    return activeSwarmCoordinator;
}
/**
 * Backwards-compat convenience: create or join a swarm from the UI layer.
 */
export function uiCreateOrJoinSwarm(agentIds, suggestedName) {
    const coord = getSwarmCoordinator();
    if (!coord || agentIds.length === 0)
        return null;
    const swarmId = coord.createSwarm(suggestedName);
    for (const id of agentIds) {
        coord.addAgentToSwarm(swarmId, id);
    }
    return swarmId;
}
