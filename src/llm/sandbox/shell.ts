// This file runs only in the uncredentialed disposable container.
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const maxOutput = 64 * 1024;

function run(script: string, stdin: string, seconds: number) {
    return new Promise<{ exitCode: number; output: string; truncated: boolean }>((resolve, reject) => {
        const child = spawn("/usr/bin/timeout", ["--kill-after=3s", String(seconds), "/bin/bash", "-c", script], { cwd: "/work" });
        const chunks: Buffer[] = [];
        let size = 0;
        function collect(chunk: Buffer) {
            if (size < maxOutput) chunks.push(chunk.subarray(0, maxOutput - size));
            size += chunk.length;
        }
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        child.stdin.on("error", () => {});
        child.once("error", reject);
        child.once("close", (code) => resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString("utf8"), truncated: size > maxOutput }));
        child.stdin.end(stdin);
    });
}

// Only reachable on this job's internal Docker network. No host port is published.
createServer(async (req, res) => {
    if (req.headers.origin || req.method !== "POST" || req.url !== "/run" || req.headers["content-type"] !== "application/json") {
        res.writeHead(404).end();
        return;
    }
    try {
        let text = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
            text += chunk;
            if (text.length > 100000) throw new Error("Invalid job");
        }
        const { script, stdin = "", seconds = 90 } = JSON.parse(text);
        if (typeof script !== "string" || typeof stdin !== "string" || !Number.isInteger(seconds) || seconds < 1 || seconds > 180)
            throw new Error("Invalid job");
        const result = await run(script, stdin, seconds);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
        res.writeHead(400).end();
    }
}).listen(8080, "0.0.0.0");
