import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { GoogleAuth } from "google-auth-library";
import { AnthropicBackend, type AnthropicClient, type AnthropicPlatform, AnthropicSearch } from "./anthropic.ts";
import type { Usage } from "./backend.ts";
import { OpenAiCompatibleBackend, type OpenAiConnection } from "./openai-compatible.ts";
import type { BackendFactory } from "./registry.ts";
import type { SearchBackend, SearchConfig } from "./search.ts";
import { isVertexClaude, type VertexLocation, vertexConfigSchema } from "./vertex-config.ts";

/** Vertex AI has no server-side refusal fallback and only the basic web search, and it can't fetch pages at all. */
export const VERTEX_PLATFORM: AnthropicPlatform = { serverFallback: false, webSearchTool: "web_search_20250305" };

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

function resolve(location: VertexLocation): { projectId: string | undefined; region: string } {
    return {
        projectId: location.projectId ?? process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? undefined,
        region: location.region ?? process.env.CLOUD_ML_REGION ?? "global",
    };
}

/** The same hosts Anthropic's Vertex client uses. */
export function vertexHost(region: string): string {
    if (region === "global") return "aiplatform.googleapis.com";
    if (region === "us" || region === "eu") return `aiplatform.${region}.rep.googleapis.com`;
    return `${region}-aiplatform.googleapis.com`;
}

export function vertexOpenAiBaseUrl(projectId: string, region: string): string {
    return `https://${vertexHost(region)}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/endpoints/openapi`;
}

const clients = new Map<string, AnthropicClient>();
const connectors = new Map<string, () => Promise<OpenAiConnection>>();

/** One client per project and region, so they share Google's access token. */
function vertexClient(location: VertexLocation): AnthropicClient {
    const { projectId, region } = resolve(location);
    const key = `${projectId ?? ""}\0${region}`;
    const existing = clients.get(key);
    if (existing) return existing;
    const client = new AnthropicVertex({ projectId: projectId ?? null, region });
    // The SDK looks up Google's credentials as soon as it's built. Without any, that lookup rejects before a request ever
    // awaits it, and an unhandled rejection would take the whole bot down. A request still gets the error, as a failed call.
    (client as unknown as { _authClientPromise?: Promise<unknown> })._authClientPromise?.catch(() => {});
    clients.set(key, client);
    return client;
}

/** Google's access tokens last about an hour. The library keeps one and renews it, so asking before each request is cheap. */
function vertexConnector(location: VertexLocation): () => Promise<OpenAiConnection> {
    const { projectId, region } = resolve(location);
    const key = `${projectId ?? ""}\0${region}`;
    const existing = connectors.get(key);
    if (existing) return existing;
    const auth = new GoogleAuth({ scopes: SCOPE, ...(projectId ? { projectId } : {}) });
    const connect = async () => {
        const [project, token] = await Promise.all([projectId ?? auth.getProjectId(), auth.getAccessToken()]);
        if (!token) throw new Error("Google credentials gave no access token");
        return { baseUrl: vertexOpenAiBaseUrl(project, region), apiKey: token };
    };
    connectors.set(key, connect);
    return connect;
}

export const vertexFactory: BackendFactory = (config, model) => {
    const parsed = vertexConfigSchema.parse(config);
    if (isVertexClaude(model)) return new AnthropicBackend(vertexClient(parsed), model, VERTEX_PLATFORM);
    return new OpenAiCompatibleBackend({
        connect: vertexConnector(parsed),
        model,
        structured: parsed.structured,
        trailingSystem: parsed.trailingSystem,
        vision: parsed.vision,
    });
};

export function createVertexSearch(config: Extract<SearchConfig, { type: "vertex" }>, onUsage: (usage: Usage, model: string) => void): SearchBackend {
    return new AnthropicSearch({ client: vertexClient(config), model: config.model, maxUses: config.maxUses, platform: VERTEX_PLATFORM, onUsage });
}
