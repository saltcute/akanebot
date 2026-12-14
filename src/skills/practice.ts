import { chmodSync } from "node:fs";
import { createServer, request } from "node:http";
import { z } from "zod";
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import type { Discovery } from "./discovery.ts";
import { validateDiscovery } from "./provider.ts";
import { type Proposal, proposalSchema } from "./recipe.ts";
import { publicTopicSchema, type Report, reportSchema } from "./research.ts";

export type Train = (clock: Clock, signal: AbortSignal) => Promise<Proposal>;
export type JobOrigin = "operator" | "automatic";
export const LEARNING_SOCKET = "data/learn.sock";
const jobInfo = z.strictObject({ kind: z.enum(["discovery", "training", "research"]), startedAt: z.number().int() });
const statusSchema = z.strictObject({
    startedAt: z.number().int(),
    available: z.boolean(),
    queued: z.number().int().nonnegative(),
    current: jobInfo.nullable(),
    last: jobInfo.extend({ finishedAt: z.number().int(), result: z.enum(["completed", "cancelled", "failed"]) }).nullable(),
});
export type WorkerStatus = z.infer<typeof statusSchema>;

/** Probe the listener without reserving a job or starting a container. */
export async function workerStatus(clock: Clock, socketPath = LEARNING_SOCKET): Promise<WorkerStatus | null> {
    const controller = new AbortController();
    const cancel = clock.setTimer(1500, () => controller.abort());
    try {
        return statusSchema.parse(await callWorker("/status", controller.signal, socketPath));
    } catch {
        return null;
    } finally {
        cancel();
    }
}

// The worker accepts fixed jobs and short public subjects. It never accepts a transcript, file or shell command.
export function researchTopic(topic: string, signal: AbortSignal, socketPath = LEARNING_SOCKET, origin: JobOrigin = "automatic") {
    return callWorker("/research", signal, socketPath, origin, publicTopicSchema.parse(topic)).then((value) => reportSchema.parse(value));
}
export function practice(signal: AbortSignal, socketPath = LEARNING_SOCKET, origin: JobOrigin = "automatic") {
    return callWorker("/scene", signal, socketPath, origin).then((value) => proposalSchema.parse(value));
}
export function discover(signal: AbortSignal, socketPath = LEARNING_SOCKET, origin: JobOrigin = "automatic") {
    return callWorker("/discover", signal, socketPath, origin).then(validateDiscovery);
}
function callWorker(
    path: "/status" | "/scene" | "/discover" | "/research",
    signal: AbortSignal,
    socketPath: string,
    origin: JobOrigin = "automatic",
    topic?: string,
) {
    return new Promise<unknown>((resolve, reject) => {
        const req = request(
            { socketPath, method: path === "/status" ? "GET" : "POST", path, signal, headers: { "x-learning-origin": origin } },
            (response) => {
                let data = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => {
                    data += chunk;
                    if (data.length > (path === "/research" ? 80000 : 16000)) response.destroy(new Error("Invalid learning report"));
                });
                response.on("error", reject);
                response.on("end", () => {
                    try {
                        if (response.statusCode !== 200) throw new Error("Learning unavailable");
                        resolve(JSON.parse(data));
                    } catch (err) {
                        reject(err);
                    }
                });
            },
        );
        req.on("error", reject);
        req.end(topic);
    });
}

export function serveLearning(
    socketPath: string,
    catalog: Catalog,
    clock: Clock,
    train: Train,
    discoverJob?: (clock: Clock, signal: AbortSignal) => Promise<Discovery>,
    researchJob?: (clock: Clock, signal: AbortSignal, brief: string) => Promise<Report>,
) {
    const startedAt = clock.now();
    let current: WorkerStatus["current"] = null;
    let last: WorkerStatus["last"] = null;
    // The named container and subscription login are shared. Only start the next job after the previous one exits.
    let tail = Promise.resolve();
    const waiting = new Set<AbortController>();
    const server = createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/status") {
            try {
                const status: WorkerStatus = { startedAt, current, last, queued: waiting.size, available: catalog.practiceAvailable() };
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(status));
            } catch {
                res.writeHead(503).end();
            }
            return;
        }
        if (
            req.method !== "POST" ||
            (req.url !== "/scene" && !(req.url === "/discover" && discoverJob) && !(req.url === "/research" && researchJob))
        ) {
            res.writeHead(404).end();
            return;
        }
        let topic = "";
        if (req.url === "/research") {
            try {
                for await (const part of req) {
                    topic += part;
                    if (topic.length > 140) throw new Error("Invalid subject");
                }
                topic = publicTopicSchema.parse(topic);
            } catch {
                res.writeHead(400).end();
                return;
            }
        }
        // Only the local, permission-checked runtime sets this header. The model cannot choose it.
        const operator = req.headers["x-learning-origin"] === "operator";
        if (!operator && !catalog.practiceAvailable()) {
            res.writeHead(429).end();
            return;
        }
        const job = new AbortController();
        res.on("close", () => {
            waiting.delete(job);
            job.abort();
        });
        const previous = tail;
        const finished = Promise.withResolvers<void>();
        tail = finished.promise;
        waiting.add(job);
        await previous;
        waiting.delete(job);
        try {
            if (job.signal.aborted || res.destroyed) return;
            if (!operator && !catalog.reservePractice()) {
                res.writeHead(429).end();
                return;
            }
            current = { kind: topic ? "research" : req.url === "/discover" ? "discovery" : "training", startedAt: clock.now() };
            const proposal =
                topic && researchJob
                    ? reportSchema.parse(
                          await researchJob(
                              clock,
                              job.signal,
                              `Read-only public information lookup for ${topic}. Research only the reusable method. Do not look up specific people or take actions.`,
                          ),
                      )
                    : req.url === "/discover" && discoverJob
                      ? validateDiscovery(await discoverJob(clock, job.signal))
                      : proposalSchema.parse(await train(clock, job.signal));
            job.signal.throwIfAborted();
            last = { ...current, finishedAt: clock.now(), result: "completed" };
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proposal));
        } catch {
            if (current) last = { ...current, finishedAt: clock.now(), result: job.signal.aborted ? "cancelled" : "failed" };
            res.writeHead(503).end();
        } finally {
            current = null;
            finished.resolve();
        }
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
    return server;
}
