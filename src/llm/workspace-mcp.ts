import { createInterface } from "node:readline";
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
for await (const line of createInterface({ input: process.stdin })) {
    let message: { id?: number | string; method: string; params?: { name?: string; arguments?: { script?: string; seconds?: number } } };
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
    else if (method === "tools/list") result = { tools: [tool] };
    else if (method === "tools/call" && params?.name === "shell" && typeof params.arguments?.script === "string") {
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
