import { chmodSync } from "node:fs";
import { createServer, request } from "node:http";
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import { type Proposal, proposalSchema } from "./recipe.ts";

export type Train = (clock: Clock, signal: AbortSignal) => Promise<Proposal>;
export const LEARNING_SOCKET = "data/learn.sock";

// Only a fixed job can cross this boundary. There is no parameter for chat text, images or commands.
export function practice(signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    return new Promise<Proposal>((resolve, reject) => {
        const req = request({ socketPath, method: "POST", path: "/scene", signal }, (response) => {
            let data = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
                data += chunk;
                if (data.length > 8192) response.destroy(new Error("Invalid learning report"));
            });
            response.on("error", reject);
            response.on("end", () => {
                try {
                    if (response.statusCode !== 200) throw new Error("Learning unavailable");
                    resolve(proposalSchema.parse(JSON.parse(data)));
                } catch (err) {
                    reject(err);
                }
            });
        });
        req.on("error", reject);
        req.end();
    });
}

export function serveLearning(socketPath: string, catalog: Catalog, clock: Clock, train: Train) {
    const server = createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/scene") {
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
            const proposal = await train(clock, job.signal);
            job.signal.throwIfAborted();
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proposalSchema.parse(proposal)));
        } catch {
            res.writeHead(503).end();
        }
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
    return server;
}
