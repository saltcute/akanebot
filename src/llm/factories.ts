import { anthropicFactory, createAnthropicLinkReader, createAnthropicSearch } from "./anthropic.ts";
import type { Usage } from "./backend.ts";
import { type LinkReader, type LinkReaderConfig, NoLinkReader } from "./links.ts";
import { openAiCompatibleConfigSchema, openAiCompatibleFactory } from "./openai-compatible.ts";
import type { BackendFactory, LlmConfig } from "./registry.ts";
import { NoSearch, type SearchBackend, type SearchConfig } from "./search.ts";

/** Every real backend type that config may name. */
export const BACKEND_FACTORIES: Readonly<Record<string, BackendFactory>> = {
    anthropic: anthropicFactory,
    "openai-compatible": openAiCompatibleFactory,
};

/** The environment variables that the backends behind these roles need and that are empty, so a missing key is caught before anything runs. */
export function missingKeys(config: LlmConfig, env: Readonly<Record<string, string | undefined>>): string[] {
    const used = new Set(Object.values(config.roles).flatMap((role) => [role.backend, ...(role.fallback ? [role.fallback.backend] : [])]));
    const names = [...used].flatMap((name) => {
        const backend = config.backends[name];
        if (backend?.type === "anthropic") return ["ANTHROPIC_API_KEY"];
        const parsed = backend?.type === "openai-compatible" ? openAiCompatibleConfigSchema.safeParse(backend) : undefined;
        return parsed?.success ? [parsed.data.apiKeyEnv] : [];
    });
    return [...new Set(names)].filter((name) => !env[name]);
}

export function createSearchBackend(config: SearchConfig, onUsage: (usage: Usage, model: string) => void): SearchBackend {
    return config.type === "none" ? new NoSearch() : createAnthropicSearch(config, onUsage);
}

export function createLinkReader(config: LinkReaderConfig, onUsage: (usage: Usage, model: string) => void): LinkReader {
    return config.type === "none" ? new NoLinkReader() : createAnthropicLinkReader(config, onUsage);
}
