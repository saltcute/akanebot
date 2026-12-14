// biome-ignore-all lint/style/useNamingConvention: Codex configuration keys and process environment
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { Codex } from "@openai/codex-sdk";
import { z } from "zod";
import { prompt, proposalSchema } from "../skills/recipe.ts";

const home = "/tmp/session";
const account = "/account/auth.json";
const auth = `${home}/auth.json`;
const env = { HOME: "/tmp", CODEX_HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" };
const binary = "/usr/local/bin/codex";

function loggedIn(): boolean {
    const check = spawnSync(binary, ["login", "status"], { env, encoding: "utf8" });
    return check.status === 0 && /logged in using chatgpt/i.test(check.stdout + check.stderr);
}

async function run() {
    mkdirSync(home, { mode: 0o700 });
    if (existsSync(account)) copyFileSync(account, auth);
    const action = process.argv[2];
    if (action === "login") {
        const login = spawnSync(binary, ["login", "--device-auth"], { env, stdio: "inherit" });
        if (login.status !== 0) throw new Error("Login failed");
    }
    if (!loggedIn()) {
        console.error("ChatGPT login required. Run pnpm learn login.");
        process.exitCode = 2;
        return;
    }
    try {
        if (action === "login" || action === "status") {
            console.log("Signed in with ChatGPT.");
            return;
        }
        if (action !== "scene") throw new Error("Invalid job");
        const client = new Codex({
            codexPathOverride: binary,
            env,
            config: {
                forced_login_method: "chatgpt",
                features: {
                    shell_tool: false,
                    unified_exec: false,
                    apps: false,
                    plugins: false,
                    hooks: false,
                    multi_agent: false,
                    browser_use: false,
                    computer_use: false,
                    image_generation: false,
                },
            },
        });
        const thread = client.startThread({
            workingDirectory: "/tmp",
            skipGitRepoCheck: true,
            sandboxMode: "read-only",
            approvalPolicy: "never",
            networkAccessEnabled: false,
            webSearchMode: "disabled",
        });
        const result = await thread.run(prompt, { outputSchema: z.toJSONSchema(proposalSchema) });
        if (result.finalResponse.length > 4096) throw new Error("Oversize");
        const proposal = proposalSchema.parse(JSON.parse(result.finalResponse));
        console.log(JSON.stringify(proposal));
    } finally {
        // Persist refreshes atomically. The thread, logs and scratch files die with the container.
        if (existsSync(auth)) {
            copyFileSync(auth, `${account}.new`);
            renameSync(`${account}.new`, account);
        }
    }
}

try {
    await run();
} catch {
    console.error("Codex could not complete the learning job.");
    process.exitCode = 1;
}
