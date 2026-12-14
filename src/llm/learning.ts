import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Clock } from "../lib/clock.ts";
import { validateDiscovery } from "../skills/provider.ts";
import { type Correction, type Proposal, proposalSchema } from "../skills/recipe.ts";
import { briefSchema, reportSchema } from "../skills/research.ts";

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
        // Search uses the CLI's sibling code-mode host, even with command execution disabled.
        const bin = join(dirname(platform), "vendor", `${target}-unknown-linux-musl`, "bin");
        mkdirSync(join(root, "bin"));
        for (const name of ["codex", "codex-code-mode-host"]) copyFileSync(join(bin, name), join(root, "bin", name));
        const app = join(root, "app");
        mkdirSync(join(app, "llm"), { recursive: true });
        mkdirSync(join(app, "skills"));
        copyFileSync(join(import.meta.dirname, "learning-worker.ts"), join(app, "llm/learning-worker.ts"));
        copyFileSync(join(import.meta.dirname, "../skills/recipe.ts"), join(app, "skills/recipe.ts"));
        copyFileSync(join(import.meta.dirname, "../skills/research.ts"), join(app, "skills/research.ts"));
        copyFileSync(join(import.meta.dirname, "../skills/discovery.ts"), join(app, "skills/discovery.ts"));
        cpSync(new URL("../", sdk), join(app, "node_modules/@openai/codex-sdk"), {
            recursive: true,
            filter: (source) => !source.endsWith("/node_modules"),
        });
        cpSync(new URL("./", import.meta.resolve("zod")), join(app, "node_modules/zod"), { recursive: true });
        // The slim image has no system CA store. Supply the same public trust roots as Node to the native CLI.
        writeFileSync(
            join(root, "Dockerfile"),
            `FROM node:24-bookworm-slim
COPY bin/ /usr/local/bin/
COPY app /app
RUN mkdir /account && chown node:node /account && chmod 700 /account
RUN node -e 'require("node:fs").writeFileSync("/app/roots.pem",require("node:tls").rootCertificates.join("\\n")+"\\n")'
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

export function workerArgs(action: "scene" | "login" | "status" | "research" | "verify" | "improve" | "discover") {
    return [
        "run",
        "--rm",
        "--init",
        ...(action === "research" || action === "improve" ? ["--interactive"] : []),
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
        "--tmpfs=/home/node:rw,nosuid,nodev,size=64m,mode=0700,uid=1000,gid=1000",
        ...(action === "verify" ? ["--network=none"] : ["--mount=type=volume,src=akanebot-learning-account,dst=/account"]),
        image,
        action,
    ];
}

export function account(action: "login" | "status" | "verify") {
    execFileSync("docker", workerArgs(action), { stdio: "inherit" });
}

export async function runWorker(clock: Clock, signal: AbortSignal, correction?: Correction): Promise<Proposal> {
    return proposalSchema.parse(await runJob(clock, signal, correction ? "improve" : "scene", correction && JSON.stringify(correction)));
}

export async function research(clock: Clock, signal: AbortSignal, brief: string) {
    return reportSchema.parse(await runJob(clock, signal, "research", briefSchema.parse(brief)));
}

export async function discoverWorker(clock: Clock, signal: AbortSignal) {
    return validateDiscovery(await runJob(clock, signal, "discover"));
}

async function runJob(clock: Clock, signal: AbortSignal, action: "scene" | "improve" | "research" | "discover", brief?: string): Promise<unknown> {
    signal.throwIfAborted();
    const deadline = new AbortController();
    const stop = clock.setTimer(120_000, () => deadline.abort());
    const combined = AbortSignal.any([signal, deadline.signal]);
    try {
        const job = docker("docker", workerArgs(action), { signal: combined, maxBuffer: 160_000 });
        if (brief !== undefined) {
            job.child.stdin?.on("error", () => deadline.abort());
            job.child.stdin?.end(brief);
        }
        const { stdout } = await job;
        combined.throwIfAborted();
        return JSON.parse(stdout);
    } catch {
        if (combined.aborted) throw new Error("Learning job cancelled or timed out.");
        throw new Error("Learning failed. Check pnpm learn status and the subscription limits.");
    } finally {
        stop();
    }
}
