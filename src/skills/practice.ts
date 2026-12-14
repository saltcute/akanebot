import { chmodSync, unlinkSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { z } from "zod";
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import { type ChangeReport, changeReportSchema, changeTaskSchema, deployCheckSchema, type Verification, verificationSchema } from "./change.ts";
import type { Discovery } from "./discovery.ts";
import { validateDiscovery } from "./provider.ts";
import { type Proposal, proposalSchema } from "./recipe.ts";
import {
    acceptsInput,
    invocationSchema,
    type KeyValues,
    type Report,
    reportSchema,
    type SkillOutput,
    type SkillResult,
    type SkillTask,
    skillOutputSchema,
    taskSchema,
} from "./research.ts";
import { type LiveJob, type SessionKey, sessionTask } from "./sessions.ts";

export type Train = (clock: Clock, signal: AbortSignal, live?: LiveJob) => Promise<Proposal>;
export type JobOrigin = "operator" | "automatic";
export const LEARNING_SOCKET = "data/learn.sock";
/** Why a skill didn't run, in words she can pass on. */
export const MISSING_KEY = "It needs a key the operator hasn't added in the web console's Learning tab.";
const SKILL_LANES = 2;
const jobInfo = z.strictObject({
    kind: z.enum(["discovery", "training", "research", "skill", "change", "verification"]),
    startedAt: z.number().int(),
});
const statusSchema = z.strictObject({
    startedAt: z.number().int(),
    available: z.boolean(),
    queued: z.number().int().nonnegative(),
    current: jobInfo.nullable(),
    last: jobInfo.extend({ finishedAt: z.number().int(), result: z.enum(["completed", "cancelled", "failed"]) }).nullable(),
    /** Skill runs have a lane of their own, so they never wait behind learning. */
    skills: z.strictObject({ running: z.number().int().nonnegative(), queued: z.number().int().nonnegative(), warm: z.boolean() }),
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

// The worker accepts fixed jobs, an operator's task and a skill ID with one input. Never a transcript, file or shell command.
export async function runSkill(id: number, input: string, signal: AbortSignal, socketPath = LEARNING_SOCKET): Promise<SkillOutput> {
    const payload = invocationSchema.parse({ id, input });
    return skillOutputSchema.parse(await callWorker("/skill", signal, socketPath, "operator", JSON.stringify(payload)));
}

/** A change to her own source, for the operator to review. Only an operator's request can start one. */
export function requestChange(task: string, signal: AbortSignal, socketPath = LEARNING_SOCKET, session?: SessionKey) {
    const body = JSON.stringify(changeTaskSchema.parse({ task }));
    return callWorker("/change", signal, socketPath, "operator", body, session).then((value) => changeReportSchema.parse(value));
}

/** Checks a change again before the operator deploys it, as `commit` applied to a clean copy of `base`. */
export function verifyDeploy(base: string, commit: string, signal: AbortSignal, socketPath = LEARNING_SOCKET) {
    const body = JSON.stringify(deployCheckSchema.parse({ base, commit }));
    return callWorker("/verify", signal, socketPath, "operator", body).then((value) => verificationSchema.parse(value));
}

export function learnSkill(
    task: SkillTask,
    signal: AbortSignal,
    socketPath = LEARNING_SOCKET,
    origin: JobOrigin = "automatic",
    session?: SessionKey,
) {
    const body = JSON.stringify(taskSchema.parse(task));
    return callWorker("/research", signal, socketPath, origin, body, session).then((value) => reportSchema.parse(value));
}
export function practice(signal: AbortSignal, socketPath = LEARNING_SOCKET, origin: JobOrigin = "automatic", session?: SessionKey) {
    return callWorker("/scene", signal, socketPath, origin, undefined, session).then((value) => proposalSchema.parse(value));
}
export function discover(signal: AbortSignal, socketPath = LEARNING_SOCKET, origin: JobOrigin = "automatic", session?: SessionKey) {
    return callWorker("/discover", signal, socketPath, origin, undefined, session).then(validateDiscovery);
}
const RESPONSE_LIMIT = {
    "/status": 16000,
    "/scene": 16000,
    "/discover": 16000,
    "/research": 80000,
    "/skill": 16_000_000,
    "/change": 4_000_000,
    "/verify": 16000,
} as const;
function callWorker(
    path: keyof typeof RESPONSE_LIMIT,
    signal: AbortSignal,
    socketPath: string,
    origin: JobOrigin = "automatic",
    body?: string,
    session?: SessionKey,
) {
    return new Promise<unknown>((resolve, reject) => {
        const req = request(
            {
                socketPath,
                method: path === "/status" ? "GET" : "POST",
                path,
                signal,
                headers: { "x-learning-origin": origin, ...(session ? { "x-learning-session": `${session.id}.${session.run}` } : {}) },
            },
            (response) => {
                let data = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => {
                    data += chunk;
                    if (data.length > RESPONSE_LIMIT[path]) response.destroy(new Error("Invalid learning report"));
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
            },
        );
        req.on("error", reject);
        req.end(body);
    });
}

export function serveLearning(
    socketPath: string,
    catalog: Catalog,
    clock: Clock,
    train: Train,
    discoverJob?: (clock: Clock, signal: AbortSignal, live?: LiveJob) => Promise<Discovery>,
    researchJob?: (clock: Clock, signal: AbortSignal, task: SkillTask, live?: LiveJob, keys?: KeyValues) => Promise<Report>,
    execute?: (clock: Clock, signal: AbortSignal, script: string, input: string, keys?: KeyValues) => Promise<SkillResult>,
    changeJob?: (clock: Clock, signal: AbortSignal, task: string, live?: LiveJob) => Promise<ChangeReport>,
    skillRunnerWarm: () => boolean = () => false,
    verifyJob?: (clock: Clock, signal: AbortSignal, base: string, commit: string) => Promise<Verification>,
) {
    const startedAt = clock.now();
    let current: WorkerStatus["current"] = null;
    let last: WorkerStatus["last"] = null;
    // The named container and subscription login are shared. Only start the next job after the previous one exits.
    let tail = Promise.resolve();
    const waiting = new Set<AbortController>();
    // Skill runs share no queue with learning, which can take half an hour. A few run side by side, each in its own containers.
    let skillsRunning = 0;
    const skillWaiting: (() => void)[] = [];
    const skillSlot = (signal: AbortSignal) =>
        new Promise<(() => void) | undefined>((resolve) => {
            const take = () => {
                skillsRunning++;
                resolve(() => {
                    skillsRunning--;
                    skillWaiting.shift()?.();
                });
            };
            if (skillsRunning < SKILL_LANES) return take();
            const entry = () => {
                signal.removeEventListener("abort", drop);
                take();
            };
            const drop = () => {
                const at = skillWaiting.indexOf(entry);
                if (at >= 0) skillWaiting.splice(at, 1);
                resolve(undefined);
            };
            skillWaiting.push(entry);
            signal.addEventListener("abort", drop, { once: true });
        });
    const server = createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/status") {
            try {
                const status: WorkerStatus = {
                    startedAt,
                    current,
                    last,
                    queued: waiting.size,
                    available: catalog.practiceAvailable(),
                    skills: { running: skillsRunning, queued: skillWaiting.length, warm: skillRunnerWarm() },
                };
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(status));
            } catch {
                res.writeHead(503).end();
            }
            return;
        }
        if (
            req.method !== "POST" ||
            (req.url !== "/scene" &&
                !(req.url === "/discover" && discoverJob) &&
                !(req.url === "/research" && researchJob) &&
                !(req.url === "/skill" && execute) &&
                !(req.url === "/change" && changeJob) &&
                !(req.url === "/verify" && verifyJob))
        ) {
            res.writeHead(404).end();
            return;
        }
        let goal: SkillTask | undefined;
        let wanted: string | undefined;
        let task: z.infer<typeof invocationSchema> | undefined;
        let check: z.infer<typeof deployCheckSchema> | undefined;
        if (req.url === "/research" || req.url === "/skill" || req.url === "/change" || req.url === "/verify") {
            try {
                let body = "";
                req.setEncoding("utf8");
                for await (const part of req) {
                    body += part;
                    if (body.length > 2000) throw new Error("Invalid request");
                }
                if (req.url === "/skill") task = invocationSchema.parse(JSON.parse(body));
                else if (req.url === "/change") wanted = changeTaskSchema.parse(JSON.parse(body)).task;
                else if (req.url === "/verify") check = deployCheckSchema.parse(JSON.parse(body));
                else goal = taskSchema.parse(JSON.parse(body));
            } catch {
                res.writeHead(400).end();
                return;
            }
        }
        // Only the local, permission-checked runtime sets this header. The model cannot choose it.
        const operator = req.headers["x-learning-origin"] === "operator";
        // Changing her own source, or deploying a change, is never something she does on a whim.
        if ((wanted !== undefined || check) && !operator) {
            res.writeHead(403).end();
            return;
        }
        if (task && execute) {
            const run = new AbortController();
            res.on("close", () => run.abort());
            const release = await skillSlot(run.signal);
            if (!release) return;
            try {
                // Resolve the immutable ID only once it's this run's turn. No script comes from the socket.
                const skill = catalog.skill(task.id);
                if (!skill || !acceptsInput(skill, task.input)) {
                    res.writeHead(409).end();
                    return;
                }
                // Keys are read here, from the database, and never cross the socket. Without one it needs, it can't run.
                const keys = catalog.skillKeys(task.id);
                if (!keys) {
                    const missing = skillOutputSchema.parse({ status: "unavailable", text: "", images: [], reason: MISSING_KEY });
                    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(missing));
                    return;
                }
                const output = skillOutputSchema.parse(await execute(clock, run.signal, skill.script, task.input, keys));
                run.signal.throwIfAborted();
                if (catalog.skill(task.id)?.script !== skill.script) throw new Error("Revoked");
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(output));
            } catch {
                if (!res.headersSent) res.writeHead(503).end();
            } finally {
                release();
            }
            return;
        }
        if (!operator && !catalog.practiceAvailable()) {
            res.writeHead(429).end();
            return;
        }
        const job = new AbortController();
        res.on("close", () => {
            waiting.delete(job);
            job.abort();
        });
        const previous = tail;
        const finished = Promise.withResolvers<void>();
        tail = finished.promise;
        waiting.add(job);
        await previous;
        waiting.delete(job);
        try {
            if (job.signal.aborted || res.destroyed) return;
            let live: LiveJob | undefined;
            let keys: KeyValues = {};
            const key = req.headers["x-learning-session"];
            if (key !== undefined) {
                if (typeof key !== "string" || !/^\d+\.\d+$/.test(key)) throw new Error("Invalid session");
                const [id, run] = key.split(".");
                const ref = { id: Number(id), run: Number(run) };
                const session = catalog.sessions.queued(ref);
                if (
                    !session ||
                    check ||
                    session.skill !==
                        (goal ? "program" : wanted !== undefined ? "change" : req.url === "/discover" ? "image_source" : "anime_scene") ||
                    (goal && sessionTask(session).task !== goal.task) ||
                    (wanted !== undefined && sessionTask(session).task !== wanted)
                )
                    throw new Error("Stale session");
                live = catalog.sessions.connect(ref);
                if (goal) keys = catalog.sessions.keys(ref.id);
            }
            if (!operator && !catalog.reservePractice()) {
                res.writeHead(429).end();
                return;
            }
            current = {
                kind: goal
                    ? "research"
                    : wanted !== undefined
                      ? "change"
                      : check
                        ? "verification"
                        : req.url === "/discover"
                          ? "discovery"
                          : "training",
                startedAt: clock.now(),
            };
            const proposal =
                goal && researchJob
                    ? reportSchema.parse(await researchJob(clock, job.signal, goal, live, keys))
                    : wanted !== undefined && changeJob
                      ? changeReportSchema.parse(await changeJob(clock, job.signal, wanted, live))
                      : check && verifyJob
                        ? verificationSchema.parse(await verifyJob(clock, job.signal, check.base, check.commit))
                        : req.url === "/discover" && discoverJob
                          ? validateDiscovery(await discoverJob(clock, job.signal, live))
                          : proposalSchema.parse(await train(clock, job.signal, live));
            job.signal.throwIfAborted();
            last = { ...current, finishedAt: clock.now(), result: "completed" };
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(proposal));
        } catch {
            if (current) last = { ...current, finishedAt: clock.now(), result: job.signal.aborted ? "cancelled" : "failed" };
            res.writeHead(503).end();
        } finally {
            current = null;
            finished.resolve();
        }
    });
    // A worker that was killed before it could close leaves its socket file behind. If nothing answers on it, it's that
    // leftover, so it goes. If something does, another worker is running, and this one doesn't start.
    server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EADDRINUSE") return server.emit("fatal", error);
        const probe = connect(socketPath);
        probe.once("connect", () => {
            probe.destroy();
            server.emit("fatal", error);
        });
        probe.once("error", () => {
            unlinkSync(socketPath);
            server.listen(socketPath, () => chmodSync(socketPath, 0o600));
        });
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
    return server;
}
