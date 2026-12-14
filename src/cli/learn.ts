import { mkdirSync, writeFileSync } from "node:fs";
import { SystemClock } from "../lib/clock.ts";
import { account, buildWorker, checkWorkspace, discoverWorker, executeProgram, research, runWorker, sandboxTask } from "../llm/learning.ts";
import { Catalog, evaluate, SKILL_PATH } from "../skills/catalog.ts";
import { LEARNING_SOCKET, serveLearning } from "../skills/practice.ts";
import { correctionSchema } from "../skills/recipe.ts";

const clock = new SystemClock();
const [command, arg] = process.argv.slice(2);
async function main() {
    if (command === "build") return buildWorker();
    if (command === "verify") {
        account(command);
        console.log(await checkWorkspace(clock));
        return;
    }
    if (command === "sandbox") {
        const job = new AbortController();
        process.once("SIGINT", () => job.abort());
        process.once("SIGTERM", () => job.abort());
        console.log(JSON.stringify(await sandboxTask(clock, job.signal, process.argv.slice(3).join(" ")), null, 2));
        return;
    }
    if (command === "login" || command === "status") return account(command);
    if (command === "research") {
        if (!arg || process.argv.length !== 4) throw new Error("Give one quoted public goal. Never include chat text or secrets.");
        const job = new AbortController();
        process.once("SIGINT", () => job.abort());
        process.once("SIGTERM", () => job.abort());
        const report = await research(clock, job.signal, arg);
        mkdirSync("data/research", { recursive: true, mode: 0o700 });
        const path = `data/research/${clock.now()}.json`;
        writeFileSync(path, JSON.stringify(report, null, 2), { mode: 0o600, flag: "wx" });
        console.log(`Review the untrusted report in ${path}. No connector was installed.`);
        return;
    }
    if (command === "demo") {
        const catalog = new Catalog(":memory:", clock);
        const id = catalog.stage({ recipe: { tool: "scene_match", crop: "black_borders", minimum: 90, margin: 4 }, rationale: "Synthetic demo" });
        catalog.activate(id);
        const active = catalog.active();
        if (active) console.log(active, evaluate(active.recipe));
        catalog.close();
        return;
    }
    mkdirSync("data", { recursive: true });
    const catalog = new Catalog(SKILL_PATH, clock);
    try {
        switch (command) {
            case "serve": {
                const server = serveLearning(
                    LEARNING_SOCKET,
                    catalog,
                    clock,
                    (c, s, live) => runWorker(c, s, undefined, live),
                    discoverWorker,
                    research,
                    executeProgram,
                );
                await new Promise<void>((resolve, reject) => {
                    server.once("error", reject);
                    server.once("listening", () => console.log("Ready for operator requests and one self-initiated job per UTC day."));
                    const finish = () => {
                        server.close(() => resolve());
                        server.closeAllConnections();
                    };
                    process.once("SIGINT", finish);
                    process.once("SIGTERM", finish);
                });
                break;
            }
            case "discover": {
                const job = new AbortController();
                process.once("SIGINT", () => job.abort());
                process.once("SIGTERM", () => job.abort());
                const id = catalog.stageProvider(await discoverWorker(clock, job.signal));
                console.log(`Provider report ${id} available in the Learning tab.`);
                break;
            }
            case "improve":
            case "train": {
                const feedback = correctionSchema.safeParse({ previous: catalog.active()?.recipe, problem: arg });
                if (command === "improve" && !feedback.success)
                    throw new Error("Approve a recipe first, then use improve borders, miss or false-credit.");
                const correction = command === "improve" ? feedback.data : undefined;
                const job = new AbortController();
                process.once("SIGINT", () => job.abort());
                process.once("SIGTERM", () => job.abort());
                const id = catalog.stage(await runWorker(clock, job.signal, correction), correction);
                console.log(`Candidate ${id} ready. Review with pnpm learn list.`);
                break;
            }
            case "list":
                for (const row of catalog.list()) console.log(JSON.stringify({ ...row, ...evaluate(row.recipe) }));
                break;
            case "approve":
                if (!arg || !/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg))) throw new Error("Specify a version number.");
                catalog.activate(Number(arg));
                console.log("Active version", arg);
                break;
            case "disable":
                catalog.activate(null);
                console.log("Scene matching disabled.");
                break;
            default:
                console.log(
                    "pnpm learn build | verify | login | status | sandbox <task> | demo | train | improve <problem> | discover | research <public goal> | serve | list | approve <version> | disable",
                );
        }
    } finally {
        catalog.close();
    }
}

try {
    await main();
} catch (error) {
    console.error(
        command === "login" || command === "status"
            ? "No verified ChatGPT session. Check the worker image and run pnpm learn login."
            : error instanceof Error
              ? error.message
              : "Learning failed.",
    );
    process.exitCode = 1;
}
