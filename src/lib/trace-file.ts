import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TraceEvent } from "./trace.ts";

const DAY_MS = 86_400_000;
const FILE_PATTERN = /^trace-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function fileFor(at: number): string {
    return `trace-${new Date(at).toISOString().slice(0, 10)}.jsonl`;
}

/** Decisions are written one file per UTC day, so old ones can simply be deleted. */
export function appendTraceEvent(directory: string, event: TraceEvent): void {
    mkdirSync(directory, { recursive: true });
    appendFileSync(join(directory, fileFor(event.at)), `${JSON.stringify(event)}\n`);
}

export function deleteTracesBefore(directory: string, cutoff: number): void {
    let names: string[];
    try {
        names = readdirSync(directory);
    } catch {
        return;
    }
    for (const name of names) {
        const date = FILE_PATTERN.exec(name)?.[1];
        if (date && Date.parse(date) + DAY_MS < cutoff) rmSync(join(directory, name));
    }
}

export function readTraceEvents(directory: string): TraceEvent[] {
    let names: string[];
    try {
        names = readdirSync(directory);
    } catch {
        return [];
    }
    return names
        .filter((name) => FILE_PATTERN.test(name))
        .sort()
        .flatMap((name) =>
            readFileSync(join(directory, name), "utf8")
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as TraceEvent),
        );
}

/**
 * Events of one kind from the files on disk, for when the operator looks back further than the trace in memory keeps.
 * Each day's file is read once and then only for what was appended since, and only lines of that kind are parsed.
 */
export class TraceArchive {
    #directory: string;
    #kind: string;
    #needle: string;
    #files = new Map<string, { offset: number; events: TraceEvent[] }>();

    constructor(directory: string, kind: string) {
        this.#directory = directory;
        this.#kind = kind;
        this.#needle = `"kind":${JSON.stringify(kind)}`;
    }

    /** Events in [from, to), oldest first. */
    between(from: number, to: number): TraceEvent[] {
        let names: string[];
        try {
            names = readdirSync(this.#directory);
        } catch {
            return [];
        }
        const found: TraceEvent[] = [];
        for (const name of names.sort()) {
            const date = FILE_PATTERN.exec(name)?.[1];
            if (!date) continue;
            const dayStart = Date.parse(date);
            if (dayStart >= to || dayStart + DAY_MS <= from) continue;
            for (const event of this.#read(name)) if (event.at >= from && event.at < to) found.push(event);
        }
        for (const name of this.#files.keys()) if (!names.includes(name)) this.#files.delete(name);
        return found;
    }

    #read(name: string): TraceEvent[] {
        const path = join(this.#directory, name);
        let size: number;
        try {
            size = statSync(path).size;
        } catch {
            return [];
        }
        let cached = this.#files.get(name);
        if (!cached || size < cached.offset) {
            cached = { offset: 0, events: [] };
            this.#files.set(name, cached);
        }
        if (size === cached.offset) return cached.events;
        const buffer = Buffer.alloc(size - cached.offset);
        const descriptor = openSync(path, "r");
        try {
            readSync(descriptor, buffer, 0, buffer.length, cached.offset);
        } finally {
            closeSync(descriptor);
        }
        // A line still being written waits for the next read.
        const end = buffer.lastIndexOf(0x0a);
        if (end === -1) return cached.events;
        for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
            if (!line.includes(this.#needle)) continue;
            try {
                const event = JSON.parse(line) as TraceEvent;
                if (event.kind === this.#kind) cached.events.push(event);
            } catch {
                // A damaged line is skipped, as nothing else depends on it.
            }
        }
        cached.offset += end + 1;
        return cached.events;
    }
}
