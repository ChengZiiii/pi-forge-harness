/**
 * adaptive-tick.ts — Self-rescheduling setTimeout loop shared by live widgets.
 *
 * Prevents render pileup (unlike setInterval) and keeps active/idle cadence
 * in one place so AgentWidget and AgentTopWidget do not fork timer logic.
 */
export class AdaptiveTick {
    isAlive;
    onTick;
    timer;
    intervalMs;
    constructor(isAlive, onTick, initialIntervalMs) {
        this.isAlive = isAlive;
        this.onTick = onTick;
        this.intervalMs = initialIntervalMs;
    }
    get currentIntervalMs() {
        return this.intervalMs;
    }
    setIntervalMs(ms) {
        this.intervalMs = ms;
    }
    get running() {
        return this.timer !== undefined;
    }
    ensure(intervalMs) {
        if (intervalMs !== undefined)
            this.intervalMs = intervalMs;
        if (!this.timer)
            this.schedule(this.intervalMs);
    }
    /** Restart the loop immediately with the given interval (or current). */
    reschedule(intervalMs) {
        if (intervalMs !== undefined)
            this.intervalMs = intervalMs;
        this.schedule(this.intervalMs);
    }
    stop() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
    schedule(intervalMs) {
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (!this.isAlive())
                return;
            this.onTick();
            // Continue only when stop() was not called during onTick.
            // (reschedule/ensure during onTick leaves a live handle — replace it.)
            if (this.timer !== undefined) {
                this.schedule(this.intervalMs);
            }
        }, intervalMs);
    }
}
