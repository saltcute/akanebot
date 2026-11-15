import type { Clock } from "./clock.ts";

export type TraceFields = {
    channel?: string;
    messageId?: string;
    detail?: Record<string, unknown>;
};

export type TraceEvent = TraceFields & { at: number; kind: string };

/** Records every decision. An agent that stays silent looks like a crash, so this is how you tell the two apart. */
export class DecisionTrace {
    #clock: Clock;
    #capacity: number;
    #events: TraceEvent[] = [];
    /** How many events fell off the front, so a position stays the same while newer ones arrive. */
    #dropped = 0;
    #sink: ((event: TraceEvent) => void) | undefined;

    constructor(clock: Clock, options: { capacity?: number; sink?: (event: TraceEvent) => void } = {}) {
        this.#clock = clock;
        this.#capacity = options.capacity ?? 10_000;
        this.#sink = options.sink;
    }

    record(kind: string, fields: TraceFields = {}): void {
        const event: TraceEvent = { at: this.#clock.now(), kind, ...fields };
        this.#events.push(event);
        if (this.#events.length > this.#capacity) {
            this.#events.shift();
            this.#dropped += 1;
        }
        this.#sink?.(event);
    }

    all(): readonly TraceEvent[] {
        return this.#events;
    }

    /** Newest first, each with its position among everything ever recorded, so a listing can carry on below the last one it showed. */
    newestFirst(query: { limit: number; before?: number | undefined; match?: (event: TraceEvent) => boolean }): { seq: number; event: TraceEvent }[] {
        const found: { seq: number; event: TraceEvent }[] = [];
        const start = Math.min(this.#events.length, (query.before ?? Number.POSITIVE_INFINITY) - this.#dropped) - 1;
        for (let index = start; index >= 0 && found.length < query.limit; index--) {
            const event = this.#events[index] as TraceEvent;
            if (!query.match || query.match(event)) found.push({ seq: index + this.#dropped, event });
        }
        return found;
    }

    ofKind(kind: string): TraceEvent[] {
        return this.#events.filter((event) => event.kind === kind);
    }

    forMessage(messageId: string): TraceEvent[] {
        return this.#events.filter((event) => event.messageId === messageId);
    }
}
