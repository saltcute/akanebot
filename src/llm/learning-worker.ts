// biome-ignore-all lint/style/useNamingConvention: Codex configuration keys and process environment
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { Codex } from "@openai/codex-sdk";
import { z } from "zod";
import { discoveryPrompt, discoverySchema } from "../skills/discovery.ts";
import { improvementPrompt, prompt, proposalSchema } from "../skills/recipe.ts";
import { researchPrompt, workerReportSchema } from "../skills/research.ts";

// Codex refuses to create its helper aliases under the system temporary directory.
const home = "/home/node/.codex";
const account = "/account/auth.json";
const auth = `${home}/auth.json`;
const env = { HOME: "/home/node", CODEX_HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", SSL_CERT_FILE: "/app/roots.pem" };
const binary = "/usr/local/bin/codex";

function loggedIn(): boolean {
    const check = spawnSync(binary, ["login", "status"], { env, encoding: "utf8" });
    return check.status === 0 && /logged in using chatgpt/i.test(check.stdout + check.stderr);
}

async function run() {
    mkdirSync(home, { mode: 0o700 });
    if (existsSync(account)) copyFileSync(account, auth);
    const action = process.argv[2];
    if (action === "verify") {
        const cli = spawnSync(binary, ["--version"], { env, encoding: "utf8" });
        const host = spawnSync(`${binary}-code-mode-host`, ["--help"], { env, encoding: "utf8" });
        if (host.status !== 0) throw new Error("Codex search helper is missing or cannot start. Rebuild the learning worker.");
        if (cli.stderr?.includes("PATH aliases")) throw new Error("Codex helper setup failed");
        if (readFileSync(env.SSL_CERT_FILE, "utf8") !== `${rootCertificates.join("\n")}\n`) throw new Error("Missing or invalid CA bundle");
        if (
            cli.status !== 0 ||
            process.getuid?.() === 0 ||
            [auth, account, "/app/.env", "/app/data", "/var/run/docker.sock", "/tmp/scratch"].some((path) => existsSync(path))
        )
            throw new Error("Unexpected worker state");
        writeFileSync("/tmp/scratch", "ok");
        console.log(`Offline worker ready with ${cli.stdout.trim()}.`);
        return;
    }
    if (action === "login") {
        const login = spawnSync(binary, ["login", "--device-auth"], { env, stdio: "inherit" });
        if (login.status !== 0) {
            process.exitCode = 1;
            return;
        }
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
        if (action !== "scene" && action !== "research" && action !== "improve" && action !== "discover") throw new Error("Invalid job");
        const research = action === "research";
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
            webSearchMode: research || action === "discover" ? "live" : "disabled",
        });
        const schema = action === "discover" ? discoverySchema : research ? workerReportSchema : proposalSchema;
        const input =
            action === "discover"
                ? discoveryPrompt
                : research
                  ? researchPrompt(readFileSync(0, "utf8"))
                  : action === "improve"
                    ? improvementPrompt(JSON.parse(readFileSync(0, "utf8")))
                    : prompt;
        const result = await thread.run(input, { outputSchema: z.toJSONSchema(schema) });
        if (result.finalResponse.length > (research ? 56000 : action === "discover" ? 16000 : 4096)) throw new Error("Oversize");
        const proposal = schema.parse(JSON.parse(result.finalResponse));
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
} catch (error) {
    console.error(process.argv[2] === "verify" && error instanceof Error ? error.message : "Codex could not complete the learning job.");
    process.exitCode = 1;
}
