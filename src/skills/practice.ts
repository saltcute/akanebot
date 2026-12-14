import { chmodSync } from "node:fs";
import { createServer, request } from "node:http";
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import type { Discovery } from "./discovery.ts";
import { validateDiscovery } from "./provider.ts";
import { type Proposal, proposalSchema } from "./recipe.ts";

export type Train = (clock: Clock, signal: AbortSignal) => Promise<Proposal>;
export const LEARNING_SOCKET = "data/learn.sock";

// Only a fixed job can cross this boundary. There is no parameter for chat text, images or commands.
export function practice(signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    return callJob("/scene", signal, socketPath).then((value) => proposalSchema.parse(value));
}
export function discover(signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    return callJob("/discover", signal, socketPath).then(validateDiscovery);
}
function callJob(path: string, signal: AbortSignal, socketPath: string) {
    return new Promise<unknown>((resolve, reject) => {
        const req = request({ socketPath, method: "POST", path, signal }, (response) => {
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
    const server = createServer(async (req, res) => {
        if (req.method !== "POST" || (req.url !== "/scene" && !(req.url === "/discover" && discoverJob))) {
            res.writeHead(404).end();
            return;
        }
        const job = new AbortController();
        res.on("close", () => job.abort());
        try {
            if (!catalog.reservePractice()) {
                res.writeHead(429).end();
                return;
            }
            const proposal =
                req.url === "/discover" && discoverJob
                    ? validateDiscovery(await discoverJob(clock, job.signal))
                    : proposalSchema.parse(await train(clock, job.signal));
            job.signal.throwIfAborted();
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proposal));
        } catch {
            res.writeHead(503).end();
        }
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
    return server;
}
