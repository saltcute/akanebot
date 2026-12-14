import { mkdirSync } from "node:fs";
import { SystemClock } from "../lib/clock.ts";
import { account, buildWorker, runWorker } from "../llm/learning.ts";
import { Catalog, SKILL_PATH } from "../skills/catalog.ts";
import { LEARNING_SOCKET, serveLearning } from "../skills/practice.ts";
import { evaluate } from "../skills/recipe.ts";

const clock = new SystemClock();
const [command, arg] = process.argv.slice(2);
async function main() {
    if (command === "build") return buildWorker();
    if (command === "login" || command === "status") return account(command);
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
                const server = serveLearning(LEARNING_SOCKET, catalog, clock, runWorker);
                await new Promise<void>((resolve, reject) => {
                    server.once("error", reject);
                    server.once("listening", () => console.log("Ready for one automatic practice job per UTC day."));
                    const finish = () => {
                        server.close(() => resolve());
                        server.closeAllConnections();
                    };
                    process.once("SIGINT", finish);
                    process.once("SIGTERM", finish);
                });
                break;
            }
            case "train": {
                const job = new AbortController();
                process.once("SIGINT", () => job.abort());
                process.once("SIGTERM", () => job.abort());
                const id = catalog.stage(await runWorker(clock, job.signal));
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
                console.log("pnpm learn build | login | status | demo | train | serve | list | approve <version> | disable");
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
