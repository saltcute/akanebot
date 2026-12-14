// This file runs only in the uncredentialed disposable container.
import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";

const maxOutput = 64 * 1024;
// Pictures a skill saved for the bot, and a change's diff. Only plain files directly in this directory can be read back.
const outDir = "/work/out";
const maxFile = 4 * 1024 * 1024;
// The bot's source for a change job, as a tar. Unpacked once into /work/repo.
const repoDir = "/work/repo";
const maxUpload = 32 * 1024 * 1024;

async function unpack(req: import("node:http").IncomingMessage) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > maxUpload) throw new Error("Too large");
        chunks.push(chunk);
    }
    await mkdir(repoDir);
    await new Promise<void>((resolve, reject) => {
        const child = spawn("tar", ["-x", "--no-same-owner", "--no-same-permissions", "-C", repoDir], { stdio: ["pipe", "ignore", "ignore"] });
        child.once("error", reject);
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("Bad archive"))));
        child.stdin.end(Buffer.concat(chunks));
    });
}

// Keys the operator gave a skill. The suffix keeps them from replacing anything the workspace relies on, like PATH or the proxy.
const keyName = /^[A-Z][A-Z0-9_]{0,40}_(?:KEY|TOKEN|SECRET)$/;
function keys(env: unknown): Record<string, string> {
    if (env === undefined) return {};
    if (!env || typeof env !== "object" || Array.isArray(env)) throw new Error("Invalid job");
    const entries = Object.entries(env);
    if (entries.length > 4 || entries.some(([name, value]) => !keyName.test(name) || typeof value !== "string" || value.length > 4096))
        throw new Error("Invalid job");
    return Object.fromEntries(entries);
}

function run(script: string, stdin: string, seconds: number, env: Record<string, string>) {
    return new Promise<{ exitCode: number; output: string; truncated: boolean }>((resolve, reject) => {
        const child = spawn("/usr/bin/timeout", ["--kill-after=3s", String(seconds), "/bin/bash", "-c", script], {
            cwd: "/work",
            env: { ...process.env, ...env },
        });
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

async function outFile(name: unknown) {
    if (typeof name !== "string" || !/^[\w.-]{1,64}$/.test(name) || name.startsWith(".")) throw new Error("Invalid file");
    const path = `${outDir}/${name}`;
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > maxFile || (await realpath(path)) !== path) throw new Error("Invalid file");
    return readFile(path);
}

// Only reachable on this job's internal Docker network. No host port is published.
createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/upload" && req.headers["content-type"] === "application/x-tar" && !req.headers.origin) {
        try {
            await unpack(req);
            res.writeHead(204).end();
        } catch {
            res.writeHead(400).end();
        }
        return;
    }
    if (
        req.headers.origin ||
        req.method !== "POST" ||
        (req.url !== "/run" && req.url !== "/file") ||
        req.headers["content-type"] !== "application/json"
    ) {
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
        const body = JSON.parse(text);
        if (req.url === "/file") {
            const bytes = await outFile(body.name);
            res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
            return;
        }
        const { script, stdin = "", seconds = 90 } = body;
        if (typeof script !== "string" || typeof stdin !== "string" || !Number.isInteger(seconds) || seconds < 1 || seconds > 180)
            throw new Error("Invalid job");
        const result = await run(script, stdin, seconds, keys(body.env));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
        res.writeHead(400).end();
    }
}).listen(8080, "0.0.0.0");
