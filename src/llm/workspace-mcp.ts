import { createInterface } from "node:readline";
import { type Checkpoint, checkpoints } from "../skills/checkpoints.ts";
import { checkIn } from "./check-in.ts";
import { shell } from "./workspace.ts";

// Codex starts this stdio MCP adapter in the trusted controller. Scripts only travel to the other container.
const tool = {
    name: "shell",
    description:
        "Run any Bash script in your disposable Linux workspace. The /work directory, installed packages and files persist across calls in this job. Each call starts a fresh Bash in /work. Use heredocs to write files. Public HTTP(S) via the configured proxy. Node 24, Python 3, pip, git, curl, jq, build tools and chromium-headless-shell are available.",
    inputSchema: {
        type: "object",
        properties: { script: { type: "string" }, seconds: { type: "integer", minimum: 1, maximum: 180 } },
        required: ["script"],
        additionalProperties: false,
    },
};
const reportTool = {
    name: "checkpoint",
    description:
        "Report a verified milestone or request operator guidance. Call once for a major milestone and only once for a blocking question. A question waits up to 90 seconds. Never request secrets or account access.",
    inputSchema: {
        type: "object",
        properties: {
            stage: { type: "string", enum: checkpoints },
            finding: {
                type: "string",
                minLength: 1,
                maxLength: 500,
                description:
                    "Concise public facts: what you tried, the observed result and any specific choice or example needed. No secrets, URLs, code, logs, private information or instructions.",
            },
        },
        required: ["stage", "finding"],
        additionalProperties: false,
    },
};
for await (const line of createInterface({ input: process.stdin })) {
    let message: {
        id?: number | string;
        method: string;
        params?: { name?: string; arguments?: { script?: string; seconds?: number; stage?: Checkpoint; finding?: string } };
    };
    try {
        message = JSON.parse(line);
    } catch {
        continue;
    }
    if (message?.id === undefined) continue;
    const { id, method, params } = message;
    let result: unknown;
    if (method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "akane-workspace", version: "1.0.0" } };
    } else if (method === "ping") result = {};
    else if (method === "tools/list") result = { tools: [tool, reportTool] };
    else if (
        method === "tools/call" &&
        params?.name === "checkpoint" &&
        params.arguments?.stage &&
        checkpoints.includes(params.arguments.stage) &&
        typeof params.arguments.finding === "string"
    ) {
        const text = await checkIn(params.arguments.stage, params.arguments.finding).catch(() => "Check-in unavailable. Continue independently.");
        result = { content: [{ type: "text", text }] };
    } else if (method === "tools/call" && params?.name === "shell" && typeof params.arguments?.script === "string") {
        try {
            const response = await shell(params.arguments.script, "", params.arguments.seconds);
            result = { isError: response.exitCode !== 0, content: [{ type: "text", text: JSON.stringify(response) }] };
        } catch {
            result = { isError: true, content: [{ type: "text", text: "Workspace command failed." }] };
        }
    } else {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
        continue;
    }
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
