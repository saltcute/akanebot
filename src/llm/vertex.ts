import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { AnthropicBackend, type AnthropicClient, type AnthropicPlatform, AnthropicSearch } from "./anthropic.ts";
import type { Usage } from "./backend.ts";
import type { BackendFactory } from "./registry.ts";
import type { SearchBackend, SearchConfig } from "./search.ts";
import { type VertexLocation, vertexConfigSchema } from "./vertex-config.ts";

/** Vertex AI has no server-side refusal fallback and only the basic web search, and it can't fetch pages at all. */
export const VERTEX_PLATFORM: AnthropicPlatform = { serverFallback: false, webSearchTool: "web_search_20250305" };

const clients = new Map<string, AnthropicClient>();

/** One client per project and region, so they share Google's access token. */
function vertexClient(location: VertexLocation): AnthropicClient {
    const projectId = location.projectId ?? process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? null;
    const region = location.region ?? process.env.CLOUD_ML_REGION ?? "global";
    const key = `${projectId ?? ""}\0${region}`;
    const existing = clients.get(key);
    if (existing) return existing;
    const client = new AnthropicVertex({ projectId, region });
    clients.set(key, client);
    return client;
}

export const vertexFactory: BackendFactory = (config, model) => {
    const parsed = vertexConfigSchema.parse(config);
    return new AnthropicBackend(vertexClient(parsed), model, VERTEX_PLATFORM);
};

export function createVertexSearch(config: Extract<SearchConfig, { type: "vertex" }>, onUsage: (usage: Usage, model: string) => void): SearchBackend {
    return new AnthropicSearch({ client: vertexClient(config), model: config.model, maxUses: config.maxUses, platform: VERTEX_PLATFORM, onUsage });
}
