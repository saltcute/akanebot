import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Clock } from "../lib/clock.ts";
import { type Proposal, proposalSchema } from "../skills/recipe.ts";

const image = "akanebot-learning:1";
const container = "akanebot-learning";
const docker = promisify(execFile);

// Stage only locked dependencies and the fixed worker. No repo, config, login or live data in the build context.
export function buildWorker() {
    if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Build on Linux x64 or arm64.");
    const root = mkdtempSync(join(tmpdir(), "akane-build-"));
    try {
        const sdk = import.meta.resolve("@openai/codex-sdk");
        const cli = createRequire(sdk).resolve("@openai/codex/package.json");
        const platform = createRequire(cli).resolve(`@openai/codex-linux-${process.arch}/package.json`);
        const target = process.arch === "x64" ? "x86_64" : "aarch64";
        copyFileSync(join(dirname(platform), "vendor", `${target}-unknown-linux-musl`, "bin/codex"), join(root, "codex"));
        const app = join(root, "app");
        mkdirSync(join(app, "llm"), { recursive: true });
        mkdirSync(join(app, "skills"));
        copyFileSync(join(import.meta.dirname, "learning-worker.ts"), join(app, "llm/learning-worker.ts"));
        copyFileSync(join(import.meta.dirname, "../skills/recipe.ts"), join(app, "skills/recipe.ts"));
        cpSync(new URL("../", sdk), join(app, "node_modules/@openai/codex-sdk"), {
            recursive: true,
            filter: (source) => !source.endsWith("/node_modules"),
        });
        cpSync(new URL("./", import.meta.resolve("zod")), join(app, "node_modules/zod"), { recursive: true });
        writeFileSync(
            join(root, "Dockerfile"),
            `FROM node:24-bookworm-slim
COPY codex /usr/local/bin/codex
COPY app /app
RUN mkdir /account && chown node:node /account && chmod 700 /account
USER node
WORKDIR /tmp
ENTRYPOINT ["timeout", "--kill-after=5s", "180s", "node", "/app/llm/learning-worker.ts"]
`,
        );
        execFileSync("docker", ["build", "--network=none", "-t", image, root], { stdio: "inherit" });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

export function workerArgs(action: "scene" | "login" | "status") {
    return [
        "run",
        "--rm",
        "--init",
        "--pull=never",
        "--name",
        container,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=node",
        "--memory=768m",
        "--cpus=1",
        "--pids-limit=96",
        "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,mode=1777",
        "--mount=type=volume,src=akanebot-learning-account,dst=/account",
        image,
        action,
    ];
}

export function account(action: "login" | "status") {
    execFileSync("docker", workerArgs(action), { stdio: "inherit" });
}

export async function runWorker(clock: Clock, signal: AbortSignal): Promise<Proposal> {
    signal.throwIfAborted();
    const deadline = new AbortController();
    const stop = clock.setTimer(120_000, () => deadline.abort());
    const combined = AbortSignal.any([signal, deadline.signal]);
    try {
        const { stdout } = await docker("docker", workerArgs("scene"), { signal: combined, maxBuffer: 16_384 });
        combined.throwIfAborted();
        return proposalSchema.parse(JSON.parse(stdout));
    } catch {
        if (combined.aborted) throw new Error("Learning job cancelled or timed out.");
        throw new Error("Learning failed. Check pnpm learn status and the subscription limits.");
    } finally {
        stop();
    }
}
