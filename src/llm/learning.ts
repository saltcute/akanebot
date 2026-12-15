import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Clock } from "../lib/clock.ts";
import {
    type ChangeReport,
    changeDraftSchema,
    changeReportSchema,
    changeTaskSchema,
    checkDiff,
    deployCheckSchema,
    verificationSchema,
} from "../skills/change.ts";
import { validateDiscovery } from "../skills/provider.ts";
import { type Correction, type Proposal, proposalSchema } from "../skills/recipe.ts";
import {
    acceptsExample,
    type KeyValues,
    meetsExpectations,
    type Report,
    redactAll,
    redactKeys,
    reportSchema,
    type SkillOutput,
    type SkillResult,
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
const run = promisify(execFile);

// The bot's own files the worker runs, from src/. Only these, locked dependencies and the sandbox go into its images.
const WORKER_FILES = [
    "lib/clock.ts",
    "skills/checkpoints.ts",
    "links/address.ts",
    "llm/workspace.ts",
    "llm/workspace-mcp.ts",
    "llm/live-codex.ts",
    "llm/check-in.ts",
    "llm/learning-worker.ts",
    "skills/recipe.ts",
    "skills/research.ts",
    "skills/discovery.ts",
    "skills/change.ts",
];
const SOURCES_LABEL = "akanebot.sources";

/**
 * What the images are built from, as one hash, so a worker can tell when its images are older than the checkout. This file
 * counts too, because it says how they're built.
 */
export function workerSources() {
    const src = join(import.meta.dirname, "..");
    const sandbox = join(import.meta.dirname, "sandbox");
    const sdk = import.meta.resolve("@openai/codex-sdk");
    const hash = createHash("sha256").update(`${process.arch}\n`);
    const files = [
        fileURLToPath(import.meta.url),
        ...WORKER_FILES.map((file) => join(src, file)),
        ...readdirSync(sandbox)
            .sort()
            .map((file) => join(sandbox, file)),
        createRequire(sdk).resolve("@openai/codex/package.json"),
        fileURLToPath(new URL("./package.json", import.meta.resolve("zod"))),
    ];
    for (const file of files)
        hash.update(`${relative(src, file)}\n`)
            .update(readFileSync(file))
            .update("\n");
    return hash.digest("hex");
}

/**
 * Rebuilds the images when what they're built from changed since, as after the operator deploys a change to the worker. A
 * worker that was never built is left for pnpm learn build.
 */
export function refreshWorker(): "current" | "rebuilt" | "missing" | "failed" {
    let built: string;
    try {
        built = execFileSync("docker", ["image", "inspect", "--format", `{{ index .Config.Labels "${SOURCES_LABEL}" }}`, image], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    } catch {
        return "missing";
    }
    if (built === workerSources()) return "current";
    try {
        buildWorker();
        return "rebuilt";
    } catch {
        return "failed";
    }
}

/**
 * Makes a build context readable by everyone, keeping only whether each file runs. Images keep the modes they copy and root
 * owns what they copy, while jobs run as another user. Under the service's umask 077, or from a checkout a deploy wrote under
 * it, the staged files would otherwise be the owner's alone, and no job could even start.
 */
export function readableByJobs(path: string) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory()) return chmodSync(path, stat.mode & 0o111 ? 0o755 : 0o644);
    chmodSync(path, 0o755);
    for (const entry of readdirSync(path)) readableByJobs(join(path, entry));
}

// Stage only locked dependencies and the fixed worker. No repo, config, login or live data in the build context.
export function buildWorker() {
    if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Build on Linux x64 or arm64.");
    const sources = workerSources();
    const root = mkdtempSync(join(tmpdir(), "akane-build-"));
    const sandbox = mkdtempSync(join(tmpdir(), "akane-sandbox-"));
    try {
        cpSync(join(import.meta.dirname, "sandbox"), sandbox, { recursive: true });
        readableByJobs(sandbox);
        execFileSync("docker", ["build", "-t", workspaceImage, sandbox], { stdio: "inherit" });
        const sdk = import.meta.resolve("@openai/codex-sdk");
        const cli = createRequire(sdk).resolve("@openai/codex/package.json");
        const platform = createRequire(cli).resolve(`@openai/codex-linux-${process.arch}/package.json`);
        const target = process.arch === "x64" ? "x86_64" : "aarch64";
        // Search uses the CLI's sibling code-mode host, even with command execution disabled.
        const bin = join(dirname(platform), "vendor", `${target}-unknown-linux-musl`, "bin");
        mkdirSync(join(root, "bin"));
        for (const name of ["codex", "codex-code-mode-host"]) copyFileSync(join(bin, name), join(root, "bin", name));
        const app = join(root, "app");
        for (const file of WORKER_FILES) {
            mkdirSync(dirname(join(app, file)), { recursive: true });
            copyFileSync(join(import.meta.dirname, "..", file), join(app, file));
        }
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
ENTRYPOINT ["timeout", "--kill-after=5s", "2430s", "node", "/app/llm/learning-worker.ts"]
`,
        );
        readableByJobs(root);
        execFileSync("docker", ["build", "--network=none", "--label", `${SOURCES_LABEL}=${sources}`, "-t", image, root], { stdio: "inherit" });
    } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(sandbox, { recursive: true, force: true });
    }
}

type Task = "scene" | "improve" | "research" | "discover" | "sandbox" | "execute" | "check" | "change" | "verify-change";
// Jobs that run without the ChatGPT login, in the executor's name.
const uncredentialed = (action: string) => action === "execute" || action === "check" || action === "verify-change";
/** How long each kind of job may take, waiting for nothing but itself. A change installs and checks the whole repo, more than once. */
const DEADLINES: Partial<Record<Task, number>> = { change: 1_800_000, "verify-change": 900_000 };
const DEFAULT_DEADLINE = 600_000;
export function workerArgs(action: Task | "login" | "status" | "verify", networks: string[] = []) {
    return [
        "run",
        "--rm",
        "--init",
        ...(["research", "improve", "execute", "sandbox", "change", "verify-change"].includes(action) ? ["--interactive"] : []),
        ...networks,
        "--pull=never",
        "--name",
        // Jobs with the login run one at a time under one name. The rest can run side by side, so each gets its own.
        uncredentialed(action) ? `${container}-executor-${process.pid}-${++executors}` : container,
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
            : uncredentialed(action)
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

/**
 * Codex builds and tests the skill. Then every example it gave runs again in a fresh workspace, which is all that counts.
 * `keys` are the ones the operator gave this task. A key's value is replaced by its name in anything that comes back.
 */
export async function buildSkill(clock: Clock, signal: AbortSignal, task: SkillTask, live?: LiveJob, keys: KeyValues = {}): Promise<Report> {
    const guarded: LiveJob | undefined = live && { ...live, event: (event, detail) => live.event(event, detail && redactKeys(detail, keys)) };
    const brief = JSON.stringify({ ...taskSchema.parse(task), keys });
    const draft = workerReportSchema.parse(await runJob(clock, signal, "research", brief, guarded));
    if (draft.skill) guarded?.event("testing", `Running ${draft.skill.examples.length} example(s) again in a fresh workspace.`);
    return testWithKeys(draft, keys, signal, (skill, input, used) => executeSkill(clock, signal, skill.script, input, used));
}

/**
 * Runs the examples again with the keys the program says it reads, as every later run will get, and nothing else it was
 * given. Any key's value in the report, or in what the runs printed, becomes its name, so a script that wrote a key into
 * itself fails its fresh run instead of keeping it.
 */
export async function testWithKeys(
    draft: WorkerReport,
    keys: KeyValues,
    signal: AbortSignal,
    execute: (skill: SkillSpec, input: string, keys: KeyValues) => Promise<SkillResult>,
): Promise<Report> {
    const clean = redactAll(draft, keys);
    const used = Object.fromEntries(clean.keys.flatMap(({ name }) => (keys[name] ? [[name, keys[name]]] : [])));
    return redactAll(await testSkill(clean, signal, (skill, input) => execute(skill, input, used)), keys);
}

export async function testSkill(
    draft: WorkerReport,
    signal: AbortSignal,
    execute: (skill: SkillSpec, input: string) => Promise<SkillResult>,
): Promise<Report> {
    const checks: Report["checks"] = [];
    const { skill } = draft;
    if (draft.decision === "ready" && skill) {
        for (const example of skill.examples) {
            signal.throwIfAborted();
            try {
                const output = skillOutputSchema.parse(await execute(skill, example.input));
                // The bot only ever hands a skill input its stated format accepts, so an example outside it can't count.
                const accepted = acceptsExample(skill, example.input);
                // It has to come to what the example says: a result, nothing, or an input it can't use.
                const passed = accepted && output.status === example.status && meetsExpectations(output, example.expect);
                const pictures = output.images.length ? ` · ${output.images.length} picture(s)` : "";
                const flag = skill.input.adult
                    ? " With an adult flag, it has to accept it with and without the flag, which looks like --allow-r18."
                    : "";
                const note = !accepted
                    ? `The input pattern doesn't accept this example, or doesn't compile.${flag} `
                    : output.status === example.status
                      ? ""
                      : `Expected ${example.status} but it came to ${output.status}${output.reason ? `: ${output.reason}` : ""}. `;
                checks.push({ input: example.input, passed, detail: `${note}${output.text.slice(0, 500)}${pictures}`.slice(0, 600) });
            } catch {
                // A failed run is visible for review, never usable.
                checks.push({ input: example.input, passed: false, detail: "The program failed or timed out." });
            }
        }
    }
    signal.throwIfAborted();
    return reportSchema.parse({ ...draft, checks });
}

/**
 * Runs a skill in a pair of brand-new containers. When the pool is on, a pair started ahead and already set up takes the run,
 * and the next pair starts at once, so a run waits only for the script. Every pair runs once and is thrown away.
 */
export async function executeSkill(clock: Clock, signal: AbortSignal, script: string, input: string, keys: KeyValues = {}): Promise<SkillOutput> {
    const payload = JSON.stringify({ script, input: skillInput.parse(input), keys });
    const pair = takePair(clock);
    try {
        const output = skillOutputSchema.parse(await pair.run(payload, signal, clock));
        return { ...output, text: redactKeys(output.text, keys), reason: redactKeys(output.reason, keys) };
    } finally {
        await pair.dispose();
    }
}

type Pair = {
    ready: Promise<void>;
    failed: boolean;
    run: (payload: string, signal: AbortSignal, clock: Clock) => Promise<unknown>;
    dispose: () => Promise<void>;
};

/** How long a skill may take once handed its input, script and pictures included. */
const SKILL_RUN_MS = 120_000;
/** A warm pair is replaced well before its containers' own time limits end it. */
const MAX_WARM_MS = 15 * 60_000;
let warm: { pair: Pair; cancel: () => void } | undefined;
let pooling = false;

/**
 * Removes containers and networks that a worker process which no longer exists left behind, such as a warm pair when the
 * worker was killed. Anything belonging to a running process, like a one-off command's job, is left alone.
 */
export async function sweepOrphans() {
    const alive = (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === "EPERM";
        }
    };
    const owner = (name: string) => Number(/^akanebot-(?:job|learning-executor)-(\d+)-\d+/.exec(name)?.[1] ?? Number.NaN);
    const orphaned = (name: string) => {
        const pid = owner(name);
        return Number.isInteger(pid) && pid !== process.pid && !alive(pid);
    };
    const executors = (await docker("docker", ["ps", "-a", "--filter", "name=akanebot-learning-executor-", "--format", "{{.Names}}"])).stdout
        .split("\n")
        .filter((name) => name && orphaned(name));
    for (const name of executors) await docker("docker", ["rm", "--force", "--volumes", name]).catch(() => {});
    const networks = (await docker("docker", ["network", "ls", "--filter", "name=akanebot-job-", "--format", "{{.Name}}"])).stdout
        .split("\n")
        .filter((name) => /^akanebot-job-\d+-\d+(?:-out)?$/.test(name) && orphaned(name));
    for (const name of networks) {
        const attached = await docker("docker", ["network", "inspect", "--format", "{{range $id, $c := .Containers}}{{$id}} {{end}}", name]).catch(
            () => ({ stdout: "" }),
        );
        for (const id of attached.stdout.trim().split(/\s+/).filter(Boolean))
            await docker("docker", ["rm", "--force", "--volumes", id]).catch(() => {});
        await docker("docker", ["network", "rm", name]).catch(() => {});
    }
    return { executors: executors.length, networks: networks.length };
}

/** Keeps one pair warm from now on. Only the long-running worker does this, never a one-off command. */
export function warmSkillRunner(clock: Clock) {
    pooling = true;
    rewarm(clock);
}

export async function stopSkillRunner() {
    pooling = false;
    const current = warm;
    warm = undefined;
    current?.cancel();
    await current?.pair.dispose();
}

export function skillRunnerWarm() {
    return !!warm && !warm.pair.failed;
}

function rewarm(clock: Clock) {
    if (!pooling || warm) return;
    const pair = startPair(clock);
    const entry = {
        pair,
        cancel: clock.setTimer(MAX_WARM_MS, () => {
            if (warm?.pair !== pair) return;
            warm = undefined;
            void pair.dispose();
            rewarm(clock);
        }),
    };
    warm = entry;
    pair.ready.catch(() => {
        // Docker may be busy or down. The next run starts its own pair, which tries again.
        if (warm?.pair === pair) {
            warm.cancel();
            warm = undefined;
        }
        void pair.dispose();
    });
}

function takePair(clock: Clock): Pair {
    const current = warm && !warm.pair.failed ? warm : undefined;
    if (current) {
        current.cancel();
        warm = undefined;
    }
    rewarm(clock);
    return current?.pair ?? startPair(clock);
}

/** A workspace and a credential-free worker on networks of their own, set up as far as they can be before a skill arrives. */
function startPair(clock: Clock): Pair {
    const name = `akanebot-job-${process.pid}-${++nextJob}`;
    const cleanup: string[][] = [];
    let child: ChildProcess | undefined;
    let lines: AsyncIterator<string> | undefined;
    let disposed: Promise<void> | undefined;
    const pair: Pair = {
        failed: false,
        ready: (async () => {
            const inner = await docker("docker", [
                "network",
                "create",
                "--internal",
                "--opt",
                "com.docker.network.bridge.gateway_mode_ipv4=isolated",
                name,
            ]);
            cleanup.push(["network", "rm", inner.stdout.trim()]);
            const outer = await docker("docker", ["network", "create", `${name}-out`]);
            cleanup.push(["network", "rm", outer.stdout.trim()]);
            const sandbox = await docker("docker", workspaceArgs(name));
            cleanup.push(["container", "rm", "--force", "--volumes", sandbox.stdout.trim()]);
            const args = workerArgs("execute", [`--network=${name}-out`, `--network=name=${name},alias=gateway`]);
            const workerName = args[args.indexOf("--name") + 1] ?? "";
            cleanup.push(["container", "rm", "--force", workerName]);
            child = spawn("docker", args, { stdio: ["pipe", "pipe", "ignore"] });
            child.stdin?.on("error", () => {});
            const stdout = child.stdout;
            if (!stdout) throw new Error("Missing worker output");
            lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
            let cancel = () => {};
            const timeout = new Promise<never>((_, reject) => {
                cancel = clock.setTimer(90_000, () => reject(new Error("Worker never got ready")));
            });
            const first = await Promise.race([lines.next(), timeout]).finally(() => cancel());
            if (first.done || first.value !== JSON.stringify({ ready: true })) throw new Error("Worker never got ready");
        })(),
        run: async (payload, signal, runClock) => {
            await pair.ready;
            signal.throwIfAborted();
            const { stdin } = child ?? {};
            if (!stdin || !lines) throw new Error("Missing worker");
            const stop = runClock.setTimer(SKILL_RUN_MS, () => void pair.dispose());
            const abort = () => void pair.dispose();
            signal.addEventListener("abort", abort, { once: true });
            try {
                stdin.end(payload);
                let last = "";
                for (let line = await lines.next(); !line.done; line = await lines.next()) if (line.value.trim()) last = line.value;
                signal.throwIfAborted();
                if (!last) throw new Error("No result");
                return JSON.parse(last);
            } finally {
                stop();
                signal.removeEventListener("abort", abort);
            }
        },
        dispose: () => {
            disposed ??= (async () => {
                child?.kill();
                for (const args of cleanup.reverse()) await docker("docker", args).catch(() => {});
            })();
            return disposed;
        },
    };
    pair.ready.catch(() => {
        pair.failed = true;
    });
    return pair;
}

/** The committed source the change is made against. Ignored files, so config, keys and data, are never in it. */
export async function snapshotRepo(cwd = process.cwd()) {
    const base = (await run("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    const archive = await run("git", ["archive", "--format=tar", base], { cwd, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
    return { base, tar: archive.stdout };
}

/**
 * Codex changes a copy of the bot's own source and the worker collects the diff. Then a fresh workspace applies it to a clean
 * copy and runs pnpm check, which is the only test result that counts. Nothing is applied here.
 */
export async function proposeChange(clock: Clock, signal: AbortSignal, task: string, live?: LiveJob, cwd = process.cwd()): Promise<ChangeReport> {
    const repo = await snapshotRepo(cwd);
    const brief = JSON.stringify({ ...changeTaskSchema.parse({ task }), repo: repo.tar.toString("base64") });
    const draft = changeDraftSchema.parse(await runJob(clock, signal, "change", brief, live));
    let verification: ChangeReport["verification"] = null;
    if (draft.decision === "ready" && checkDiff(draft.diff).ok) {
        live?.event("testing", "Applying the change to a clean copy of the source and running pnpm check.");
        verification = await verifyChange(clock, signal, repo.tar, draft.diff).catch(() => {
            signal.throwIfAborted();
            return { passed: false, output: "The clean-copy check could not run." };
        });
    }
    return changeReportSchema.parse({ ...draft, base: repo.base, verification });
}

export async function verifyChange(clock: Clock, signal: AbortSignal, tar: Buffer, diff: string) {
    return verificationSchema.parse(await runJob(clock, signal, "verify-change", JSON.stringify({ repo: tar.toString("base64"), diff })));
}

/**
 * A change as a deploy would put it on the checkout: what `commit` changes from `base`, applied to a clean copy of `base`, with
 * pnpm check run, the same way the change was checked when she wrote it.
 */
export async function verifyCommit(clock: Clock, signal: AbortSignal, base: string, commit: string, cwd = process.cwd()) {
    const job = deployCheckSchema.parse({ base, commit });
    const archive = await run("git", ["archive", "--format=tar", job.base], { cwd, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
    const options = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
    const diff = (await run("git", ["diff", ...options, job.base, job.commit], { cwd, maxBuffer: 8 * 1024 * 1024 })).stdout;
    const check = checkDiff(diff);
    if (!check.ok) return { passed: false, output: `It can't be checked: ${check.reason.replaceAll("_", " ")}.` };
    return verifyChange(clock, signal, archive.stdout, diff);
}

export async function discoverWorker(clock: Clock, signal: AbortSignal, live?: LiveJob) {
    return validateDiscovery(await runJob(clock, signal, "discover", undefined, live));
}

/** `disk` gives /work a volume of its own instead of memory, for a change job's full install. It goes with the container. */
export function workspaceArgs(network: string, disk = false) {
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
        disk ? "--memory=3g" : "--memory=2g",
        "--cpus=2",
        "--pids-limit=256",
        "--shm-size=256m",
        "--tmpfs=/tmp:rw,nosuid,nodev,exec,size=256m,mode=1777",
        disk ? "--mount=type=volume,dst=/work" : "--tmpfs=/work:rw,nosuid,nodev,exec,size=1g,mode=0700,uid=1000,gid=1000",
        `--network=name=${network},alias=workspace`,
        workspaceImage,
    ];
}

let nextJob = 0;
let executors = 0;
// Allocate fresh networks per job. The workspace has no route to the host or the Internet.
// Only the trusted controller has an external interface. Never mount the Docker socket.
async function withWorkspace<T>(signal: AbortSignal, offline: boolean, work: (networks: string[]) => Promise<T>, disk = false) {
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
        const sandbox = await docker("docker", workspaceArgs(name, disk));
        cleanup.push(["container", "rm", "--force", "--volumes", sandbox.stdout.trim()]);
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
    const stop = clock.setTimer(DEADLINES[action] ?? DEFAULT_DEADLINE, () => deadline.abort());
    const combined = AbortSignal.any([signal, deadline.signal]);
    try {
        const disk = action === "change" || action === "verify-change";
        return await withWorkspace(
            combined,
            action === "check",
            async (networks) => {
                const args = workerArgs(action, networks);
                if (live) {
                    if (!args.includes("--interactive")) args.splice(1, 0, "--interactive");
                    args.push("live");
                }
                // A skill's result can carry two pictures. Everything else is small.
                const job = docker("docker", args, {
                    signal: combined,
                    maxBuffer: action === "execute" ? 16_000_000 : action === "change" ? 8_000_000 : 256_000,
                });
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
            },
            disk,
        );
    } catch {
        if (combined.aborted) throw new Error("Learning job cancelled or timed out.");
        throw new Error("Learning failed. Check the workspace with pnpm learn verify and the login with pnpm learn status.");
    } finally {
        stop();
    }
}
