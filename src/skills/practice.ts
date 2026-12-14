import { chmodSync } from "node:fs";
import { createServer, request } from "node:http";
import { z } from "zod";
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import type { Discovery } from "./discovery.ts";
import { validateDiscovery } from "./provider.ts";
import { type Proposal, proposalSchema } from "./recipe.ts";

export type Train = (clock: Clock, signal: AbortSignal) => Promise<Proposal>;
export const LEARNING_SOCKET = "data/learn.sock";
const jobInfo = z.strictObject({ kind: z.enum(["discovery", "training"]), startedAt: z.number().int() });
const statusSchema = z.strictObject({
    startedAt: z.number().int(),
    available: z.boolean(),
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

// Only a fixed job can cross this boundary. There is no parameter for chat text, images or commands.
export function practice(signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    return callWorker("/scene", signal, socketPath).then((value) => proposalSchema.parse(value));
}
export function discover(signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    return callWorker("/discover", signal, socketPath).then(validateDiscovery);
}
function callWorker(path: "/status" | "/scene" | "/discover", signal: AbortSignal, socketPath: string) {
    return new Promise<unknown>((resolve, reject) => {
        const req = request({ socketPath, method: path === "/status" ? "GET" : "POST", path, signal }, (response) => {
            let data = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
                data += chunk;
                if (data.length > 16000) response.destroy(new Error("Invalid learning report"));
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
        });
        req.on("error", reject);
        req.end();
    });
}

export function serveLearning(
    socketPath: string,
    catalog: Catalog,
    clock: Clock,
    train: Train,
    discoverJob?: (clock: Clock, signal: AbortSignal) => Promise<Discovery>,
) {
    const startedAt = clock.now();
    let current: WorkerStatus["current"] = null;
    let last: WorkerStatus["last"] = null;
    const server = createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/status") {
            try {
                const status: WorkerStatus = { startedAt, current, last, available: catalog.practiceAvailable() };
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(status));
            } catch {
                res.writeHead(503).end();
            }
            return;
        }
        if (req.method !== "POST" || (req.url !== "/scene" && !(req.url === "/discover" && discoverJob))) {
            res.writeHead(404).end();
            return;
        }
        if (current) {
            res.writeHead(429).end();
            return;
        }
        const job = new AbortController();
        res.on("close", () => job.abort());
        try {
            if (!catalog.reservePractice()) {
                res.writeHead(429).end();
                return;
            }
            current = { kind: req.url === "/discover" ? "discovery" : "training", startedAt: clock.now() };
            const proposal =
                req.url === "/discover" && discoverJob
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
        }
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
    return server;
}
