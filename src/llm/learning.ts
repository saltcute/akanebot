import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { Clock } from "../lib/clock.ts";
import { validateDiscovery } from "../skills/provider.ts";
import { type Correction, type Proposal, proposalSchema } from "../skills/recipe.ts";
import {
    meetsExpectations,
    type Report,
    reportSchema,
    type SkillOutput,
    type SkillSpec,
    type SkillTask,
    skillInput,
    skillOutputSchema,
    taskSchema,
    type WorkerReport,
    workerReportSchema,
} from "../skills/research.ts";
import type { LiveJob } from "../skills/sessions.ts";

const image = "akanebot-learning:1";
const workspaceImage = "akanebot-workspace:1";
const container = "akanebot-learning";
const docker = promisify(execFile);

// Stage only locked dependencies and the fixed worker. No repo, config, login or live data in the build context.
export function buildWorker() {
    if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Build on Linux x64 or arm64.");
    execFileSync("docker", ["build", "-t", workspaceImage, join(import.meta.dirname, "sandbox")], { stdio: "inherit" });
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
        mkdirSync(join(app, "links"));
        mkdirSync(join(app, "lib"));
        copyFileSync(join(import.meta.dirname, "../lib/clock.ts"), join(app, "lib/clock.ts"));
        copyFileSync(join(import.meta.dirname, "../skills/checkpoints.ts"), join(app, "skills/checkpoints.ts"));
        copyFileSync(join(import.meta.dirname, "../links/address.ts"), join(app, "links/address.ts"));
        for (const file of ["workspace.ts", "workspace-mcp.ts", "live-codex.ts", "check-in.ts"])
            copyFileSync(join(import.meta.dirname, file), join(app, "llm", file));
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
ENTRYPOINT ["timeout", "--kill-after=5s", "630s", "node", "/app/llm/learning-worker.ts"]
`,
        );
        execFileSync("docker", ["build", "--network=none", "-t", image, root], { stdio: "inherit" });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

type Task = "scene" | "improve" | "research" | "discover" | "sandbox" | "execute" | "check";
export function workerArgs(action: Task | "login" | "status" | "verify", networks: string[] = []) {
    return [
        "run",
        "--rm",
        "--init",
        ...(action === "research" || action === "improve" || action === "execute" || action === "sandbox" ? ["--interactive"] : []),
        ...networks,
        "--pull=never",
        "--name",
        action === "execute" || action === "check" ? `${container}-executor` : container,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=node",
        "--memory=768m",
        "--cpus=1",
        "--pids-limit=96",
        "--tmpfs=/tmp:rw,nosuid,nodev,size=128m,mode=1777",
        "--tmpfs=/home/node:rw,nosuid,nodev,size=64m,mode=0700,uid=1000,gid=1000",
        ...(action === "verify"
            ? ["--network=none"]
            : action === "execute" || action === "check"
              ? []
              : ["--mount=type=volume,src=akanebot-learning-account,dst=/account"]),
        image,
        action,
    ];
}

export function account(action: "login" | "status" | "verify") {
    execFileSync("docker", workerArgs(action), { stdio: "inherit" });
}

export async function runWorker(clock: Clock, signal: AbortSignal, correction?: Correction, live?: LiveJob): Promise<Proposal> {
    return proposalSchema.parse(await runJob(clock, signal, correction ? "improve" : "scene", correction && JSON.stringify(correction), live));
}

/** Codex builds and tests the skill. Then every example it gave runs again in a fresh workspace, which is all that counts. */
export async function buildSkill(clock: Clock, signal: AbortSignal, task: SkillTask, live?: LiveJob): Promise<Report> {
    const draft = workerReportSchema.parse(await runJob(clock, signal, "research", JSON.stringify(taskSchema.parse(task)), live));
    if (draft.skill) live?.event("testing", `Running ${draft.skill.examples.length} example(s) again in a fresh workspace.`);
    return testSkill(draft, signal, (skill, input) => executeSkill(clock, signal, skill.script, input));
}

export async function testSkill(
    draft: WorkerReport,
    signal: AbortSignal,
    execute: (skill: SkillSpec, input: string) => Promise<SkillOutput>,
): Promise<Report> {
    const checks: Report["checks"] = [];
    const { skill } = draft;
    if (draft.decision === "ready" && skill) {
        for (const example of skill.examples) {
            signal.throwIfAborted();
            try {
                const output = await execute(skill, example.input);
                const passed = meetsExpectations(output, example.expect);
                const pictures = output.images.length ? ` · ${output.images.length} picture(s)` : "";
                checks.push({ input: example.input, passed, detail: `${output.text.slice(0, 560)}${pictures}`.slice(0, 600) });
            } catch {
                // A failed run is visible for review, never usable.
                checks.push({ input: example.input, passed: false, detail: "The program failed or timed out." });
            }
        }
    }
    signal.throwIfAborted();
    return reportSchema.parse({ ...draft, checks });
}

export async function executeSkill(clock: Clock, signal: AbortSignal, script: string, input: string): Promise<SkillOutput> {
    return skillOutputSchema.parse(await runJob(clock, signal, "execute", JSON.stringify({ script, input: skillInput.parse(input) })));
}

export async function discoverWorker(clock: Clock, signal: AbortSignal, live?: LiveJob) {
    return validateDiscovery(await runJob(clock, signal, "discover", undefined, live));
}

export function workspaceArgs(network: string) {
    return [
        "run",
        "--rm",
        "--detach",
        "--init",
        "--pull=never",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=node",
        "--memory=2g",
        "--cpus=2",
        "--pids-limit=256",
        "--shm-size=256m",
        "--tmpfs=/tmp:rw,nosuid,nodev,exec,size=256m,mode=1777",
        "--tmpfs=/work:rw,nosuid,nodev,exec,size=1g,mode=0700,uid=1000,gid=1000",
        `--network=name=${network},alias=workspace`,
        workspaceImage,
    ];
}

let nextJob = 0;
// Allocate fresh networks per job. The workspace has no route to the host or the Internet.
// Only the trusted controller has an external interface. Never mount the Docker socket.
async function withWorkspace<T>(signal: AbortSignal, offline: boolean, work: (networks: string[]) => Promise<T>) {
    const name = `akanebot-job-${process.pid}-${++nextJob}`;
    const cleanup: string[][] = [];
    try {
        const inner = await docker("docker", [
            "network",
            "create",
            "--internal",
            "--opt",
            "com.docker.network.bridge.gateway_mode_ipv4=isolated",
            name,
        ]);
        cleanup.push(["network", "rm", inner.stdout.trim()]);
        const networks = [`--network=name=${name},alias=gateway`];
        if (!offline) {
            const outer = await docker("docker", ["network", "create", `${name}-out`]);
            cleanup.push(["network", "rm", outer.stdout.trim()]);
            networks.unshift(`--network=${name}-out`);
        }
        signal.throwIfAborted();
        const sandbox = await docker("docker", workspaceArgs(name));
        cleanup.push(["container", "rm", "--force", sandbox.stdout.trim()]);
        signal.throwIfAborted();
        return await work(networks);
    } finally {
        for (const args of cleanup.reverse()) await docker("docker", args).catch(() => console.error("Learning workspace cleanup failed"));
    }
}

export async function sandboxTask(clock: Clock, signal: AbortSignal, task: string) {
    if (!task.trim() || task.length > 16000) throw new Error("Supply a task of up to 16000 characters.");
    return runJob(clock, signal, "sandbox", task);
}

export async function checkWorkspace(clock: Clock) {
    return runJob(clock, new AbortController().signal, "check");
}

async function runJob(clock: Clock, signal: AbortSignal, action: Task, brief?: string, live?: LiveJob): Promise<unknown> {
    signal.throwIfAborted();
    const deadline = new AbortController();
    const stop = clock.setTimer(600_000, () => deadline.abort());
    const combined = AbortSignal.any([signal, deadline.signal]);
    try {
        return await withWorkspace(combined, action === "check", async (networks) => {
            const args = workerArgs(action, networks);
            if (live) {
                if (!args.includes("--interactive")) args.splice(1, 0, "--interactive");
                args.push("live");
            }
            // A skill's result can carry two pictures. Everything else is small.
            const job = docker("docker", args, { signal: combined, maxBuffer: action === "execute" ? 16_000_000 : 256_000 });
            if (live) {
                const { stdin, stdout: stream } = job.child;
                if (!stream || !stdin) throw new Error("Missing worker streams");
                const lines = createInterface({ input: stream });
                lines.on("line", (line) => {
                    try {
                        const packet = JSON.parse(line);
                        if (Number.isSafeInteger(packet.accepted)) live.accepted(packet.accepted);
                        if (packet.event) live.event(packet.event, packet.detail);
                    } catch {
                        deadline.abort();
                    }
                });
                const instructions = live.pending();
                const sent = new Set(instructions.map((item) => item.id));
                stdin.on("error", () => {});
                stdin.write(`${JSON.stringify({ brief: brief ?? "", context: live.context, instructions })}\n`);
                let cancel = () => {};
                const poll = () => {
                    try {
                        for (const item of live.pending())
                            if (!sent.has(item.id)) {
                                sent.add(item.id);
                                stdin.write(`${JSON.stringify(item)}\n`);
                            }
                        cancel = clock.setTimer(350, poll);
                    } catch {
                        deadline.abort();
                    }
                };
                poll();
                try {
                    const { stdout } = await job;
                    combined.throwIfAborted();
                    return JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "");
                } finally {
                    cancel();
                    lines.close();
                    stdin.end();
                }
            }
            if (brief !== undefined) {
                job.child.stdin?.on("error", () => deadline.abort());
                job.child.stdin?.end(brief);
            }
            const { stdout } = await job;
            combined.throwIfAborted();
            return JSON.parse(stdout);
        });
    } catch {
        if (combined.aborted) throw new Error("Learning job cancelled or timed out.");
        throw new Error("Learning failed. Check the workspace with pnpm learn verify and the login with pnpm learn status.");
    } finally {
        stop();
    }
}
