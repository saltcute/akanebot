import { anthropicFactory, createAnthropicLinkReader, createAnthropicSearch } from "./anthropic.ts";
import type { Usage } from "./backend.ts";
import { type LinkReader, type LinkReaderConfig, NoLinkReader } from "./links.ts";
import { openAiCompatibleConfigSchema, openAiCompatibleFactory } from "./openai-compatible.ts";
import { openAiResponsesConfigSchema, openAiResponsesFactory } from "./openai-responses.ts";
import type { BackendFactory, LlmConfig } from "./registry.ts";
import { NoSearch, type SearchBackend, type SearchConfig } from "./search.ts";
import { createVertexSearch, VERTEX_PLATFORM, vertexFactory } from "./vertex.ts";
import { isVertexClaude } from "./vertex-config.ts";

/** Every real backend type that config may name. */
export const BACKEND_FACTORIES: Readonly<Record<string, BackendFactory>> = {
    anthropic: anthropicFactory,
    "openai-compatible": openAiCompatibleFactory,
    "openai-responses": openAiResponsesFactory,
    vertex: vertexFactory,
};

/** The environment variables that the backends behind these roles need and that are empty, so a missing key is caught before anything runs. */
export function missingKeys(config: LlmConfig, env: Readonly<Record<string, string | undefined>>): string[] {
    const used = new Set(Object.values(config.roles).flatMap((role) => [role.backend, ...(role.fallback ? [role.fallback.backend] : [])]));
    const names = [...used].flatMap((name) => {
        const backend = config.backends[name];
        if (backend?.type === "anthropic") return ["ANTHROPIC_API_KEY"];
        const schema = { "openai-compatible": openAiCompatibleConfigSchema, "openai-responses": openAiResponsesConfigSchema }[backend?.type ?? ""];
        const parsed = schema?.safeParse(backend);
        return parsed?.success ? [parsed.data.apiKeyEnv] : [];
    });
    return [...new Set(names)].filter((name) => !env[name]);
}

/** Role options the backend behind them can't honour, so they're caught at startup instead of on every call. */
export function unsupportedOptions(config: LlmConfig): string[] {
    return Object.entries(config.roles).flatMap(([name, role]) =>
        [role, ...(role.fallback ? [role.fallback] : [])].flatMap((target) => {
            const fallback = target.options.refusalFallback;
            if (config.backends[target.backend]?.type !== "vertex" || fallback === undefined || fallback === false) return [];
            if (!isVertexClaude(target.model)) {
                return [`${name}: refusalFallback is for Claude models. ${target.model} would be sent it as a field of the request.`];
            }
            return fallback === true && !VERTEX_PLATFORM.serverFallback
                ? [`${name}: refusalFallback: true needs the API's own fallback, which Vertex AI lacks. Name the model to fall back to instead.`]
                : [];
        }),
    );
}

/** Whether search or the link reader talks to Anthropic's own API, which needs ANTHROPIC_API_KEY whatever the roles use. */
export function toolsNeedAnthropicKey(search: SearchConfig, reader: LinkReaderConfig): boolean {
    return search.type === "anthropic" || reader.type === "anthropic";
}

export function createSearchBackend(config: SearchConfig, onUsage: (usage: Usage, model: string) => void): SearchBackend {
    if (config.type === "none") return new NoSearch();
    return config.type === "vertex" ? createVertexSearch(config, onUsage) : createAnthropicSearch(config, onUsage);
}

export function createLinkReader(config: LinkReaderConfig, onUsage: (usage: Usage, model: string) => void): LinkReader {
    return config.type === "none" ? new NoLinkReader() : createAnthropicLinkReader(config, onUsage);
}
