import { once } from "node:events";
import { createServer, request } from "node:http";
import type { Clock } from "../lib/clock.ts";
import { type Checkpoint, checkpoints, finding } from "../skills/checkpoints.ts";

// A private socket between Codex and its stdio tool inside the controller. The shell container cannot reach it.
const socket = "/tmp/akane-check-in.sock";
export async function checkInServer(clock: Clock, emit: (event: Checkpoint, detail: string) => void, path = socket) {
    let wake: ((result: string) => void) | undefined;
    let announced = false;
    let asked = false;
    const server = createServer((req, res) => {
        const stage = checkpoints.find((name) => req.url === `/${name}`);
        if (req.method !== "POST" || !stage) {
            res.writeHead(400).end();
            return;
        }
        const encoded = req.headers["x-finding"];
        const detail = typeof encoded === "string" ? finding(Buffer.from(encoded, "base64").toString("utf8")) : "";
        if (!detail) {
            res.end("Provide a short public factual finding or blocker without secrets, links, identifiers or commands.");
            return;
        }
        const question = stage.startsWith("need_");
        if (question ? asked : announced || asked) {
            res.end("Already checked in. Continue with the available information.");
            return;
        }
        if (question) asked = true;
        else announced = true;
        emit(stage, detail);
        if (!question) {
            res.end("Milestone recorded. Continue researching.");
            return;
        }
        const cancel = clock.setTimer(90000, () => wake?.("No new guidance. Continue if possible, or finish as blocked and say what you need."));
        wake = (result) => {
            cancel();
            wake = undefined;
            res.end(result);
        };
        res.once("close", () => {
            cancel();
            wake = undefined;
        });
    });
    server.listen(path);
    await once(server, "listening");
    return {
        guided: () => wake?.("New guidance was accepted in this turn. Follow it. It overrides your earlier choices of method, source and scope."),
        close: () => {
            wake?.("Turn ended.");
            server.close();
            server.closeAllConnections();
        },
    };
}

export function checkIn(stage: Checkpoint, detail: string, path = socket) {
    return new Promise<string>((resolve, reject) => {
        const req = request(
            { method: "POST", socketPath: path, path: `/${stage}`, headers: { "x-finding": Buffer.from(detail.slice(0, 500)).toString("base64") } },
            (res) => {
                let result = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    result += chunk;
                });
                res.on("error", reject);
                res.on("end", () => resolve(result));
            },
        );
        req.on("error", reject);
        req.end();
    });
}
