// biome-ignore-all lint/style/useNamingConvention: these objects are the Anthropic API wire format
import Anthropic, { betaRefusalFallbackMiddleware } from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { ZodType } from "zod";
import type { BackendCapabilities, LlmBackend, LlmRequest, LlmResult, Usage } from "./backend.ts";
import { LINK_INSTRUCTIONS, type LinkReader, type LinkReaderConfig, type LinkReaderResult, parseLinkReply } from "./links.ts";
import type { BackendFactory } from "./registry.ts";
import { SEARCH_INSTRUCTIONS, type SearchBackend, type SearchConfig, type SearchResult } from "./search.ts";

const REFUSAL_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const REQUEST_TIMEOUT_MS = 60_000;
const SEARCH_TIMEOUT_MS = 45_000;
const LINK_TIMEOUT_MS = 45_000;

/** A role option the platform can't honour. Startup checks catch these, so this only guards against a config they missed. */
class ConfigError extends Error {}

/** The part of a client the backends use, which Anthropic's own client and the Vertex AI one both have. */
export type AnthropicClient = {
    messages: Pick<Anthropic["messages"], "create">;
    beta: { messages: Pick<Anthropic["beta"]["messages"], "create"> };
};

/** Where the API is served from changes which features it has. */
export type AnthropicPlatform = {
    /** Whether the API itself can retry a refused request on another model. Without it the SDK does, and needs a model named. */
    serverFallback: boolean;
    /** The newest web search tool the platform has. */
    webSearchTool: string;
};

export const ANTHROPIC_PLATFORM: AnthropicPlatform = { serverFallback: true, webSearchTool: "web_search_20260209" };

/**
 * `effort`, `thinking` and `refusalFallback` come from the role's `options` in config.
 * `refusalFallback: true` lets the API pick the model a refused request is retried on, and a model name picks it in config.
 */
export class AnthropicBackend implements LlmBackend {
    readonly capabilities: BackendCapabilities = { promptCache: true, structured: "native", trailingSystem: true, vision: true };
    #client: AnthropicClient;
    #model: string;
    #platform: AnthropicPlatform;

    constructor(client: AnthropicClient, model: string, platform: AnthropicPlatform = ANTHROPIC_PLATFORM) {
        this.#client = client;
        this.#model = model;
        this.#platform = platform;
    }

    async generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>> {
        try {
            const message = await this.#send(request);
            return toResult(message, request.schema);
        } catch (error) {
            return toError(error);
        }
    }

    #send<T>(request: LlmRequest<T>): Promise<Anthropic.Message> {
        const { effort, thinking, refusalFallback } = request.options;
        const outputConfig = {
            ...(effort ? { effort } : {}),
            ...(request.schema ? { format: zodOutputFormat(request.schema as never) } : {}),
        };
        const content = request.images?.length
            ? [
                  ...request.images.flatMap(({ url, label, inline }) => [
                      ...(label ? [{ type: "text", text: label }] : []),
                      { type: "image", source: inline ? { type: "base64", media_type: inline.mediaType, data: inline.data } : { type: "url", url } },
                  ]),
                  { type: "text", text: request.transcript },
              ]
            : request.transcript;
        const messages: unknown[] = [{ role: "user", content }];
        // A trailing system message carries the changing state without disturbing the cached prefix.
        if (request.volatile) messages.push({ role: "system", content: request.volatile });
        const params = {
            model: this.#model,
            max_tokens: request.maxOutput,
            ...(request.stable ? { system: [{ type: "text", text: request.stable, cache_control: { type: "ephemeral" } }] } : {}),
            ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
            ...(thinking ? { thinking } : {}),
            messages,
        };
        const callOptions = { signal: request.signal, timeout: REQUEST_TIMEOUT_MS };
        if (typeof refusalFallback === "string" && !this.#platform.serverFallback) {
            const middleware = [betaRefusalFallbackMiddleware([{ model: refusalFallback }])];
            return this.#client.beta.messages.create(params as never, { ...callOptions, middleware }) as unknown as Promise<Anthropic.Message>;
        }
        if (refusalFallback === true && !this.#platform.serverFallback) {
            throw new ConfigError("refusalFallback: true needs the API's own fallback, which this platform lacks. Name the fallback model instead");
        }
        if (refusalFallback) {
            const fallbacks = typeof refusalFallback === "string" ? [{ model: refusalFallback }] : "default";
            const beta = { ...params, fallbacks, betas: [REFUSAL_FALLBACK_BETA] };
            return this.#client.beta.messages.create(beta as never, callOptions) as unknown as Promise<Anthropic.Message>;
        }
        return this.#client.messages.create(params as never, callOptions) as unknown as Promise<Anthropic.Message>;
    }
}

/** Uses Anthropic's server-side search, so no search provider of our own is needed. */
export class AnthropicSearch implements SearchBackend {
    #client: AnthropicClient;
    #model: string;
    #maxUses: number;
    #tool: string;
    #onUsage: (usage: Usage, model: string) => void;

    constructor(options: {
        client: AnthropicClient;
        model: string;
        maxUses: number;
        platform?: AnthropicPlatform;
        onUsage: (usage: Usage, model: string) => void;
    }) {
        this.#client = options.client;
        this.#model = options.model;
        this.#maxUses = options.maxUses;
        this.#tool = (options.platform ?? ANTHROPIC_PLATFORM).webSearchTool;
        this.#onUsage = options.onUsage;
    }

    async search(query: string, signal: AbortSignal): Promise<SearchResult> {
        try {
            const params = {
                model: this.#model,
                max_tokens: 1500,
                system: SEARCH_INSTRUCTIONS,
                output_config: { effort: "low" },
                tools: [{ type: this.#tool, name: "web_search", max_uses: this.#maxUses }],
                messages: [{ role: "user", content: `Topic: ${query}` }],
            };
            const message = (await this.#client.messages.create(params as never, {
                signal,
                timeout: SEARCH_TIMEOUT_MS,
            })) as unknown as Anthropic.Message;
            const searches = (message.usage as { server_tool_use?: { web_search_requests?: number } }).server_tool_use?.web_search_requests ?? 0;
            this.#onUsage({ ...toUsage(message.usage), webSearches: searches }, this.#model);
            if (message.stop_reason !== "end_turn") return { kind: "nothing" };
            // Only what comes after the last search is the finished note. Earlier text is the model thinking aloud.
            const lastSearch = message.content.findLastIndex((block) => block.type === "web_search_tool_result");
            const note = message.content
                .slice(lastSearch + 1)
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("")
                .trim();
            return note ? { kind: "found", note } : { kind: "nothing" };
        } catch {
            return { kind: "nothing" };
        }
    }
}

/**
 * Uses Anthropic's server-side fetch, so the page is fetched from their servers and never from the bot's.
 * Limited to one fetch of the vetted host, so a redirect or a link on the page can't take it anywhere else.
 */
export class AnthropicLinkReader implements LinkReader {
    #client: AnthropicClient;
    #model: string;
    #maxContentTokens: number;
    #onUsage: (usage: Usage, model: string) => void;

    constructor(options: { client: AnthropicClient; model: string; maxContentTokens: number; onUsage: (usage: Usage, model: string) => void }) {
        this.#client = options.client;
        this.#model = options.model;
        this.#maxContentTokens = options.maxContentTokens;
        this.#onUsage = options.onUsage;
    }

    async read(url: string, host: string, signal: AbortSignal): Promise<LinkReaderResult> {
        try {
            const params = {
                model: this.#model,
                max_tokens: 1500,
                system: LINK_INSTRUCTIONS,
                output_config: { effort: "low" },
                tools: [
                    {
                        // The newer version filters results with code, which a single page doesn't need and which nearly doubles the input.
                        type: "web_fetch_20250910",
                        name: "web_fetch",
                        max_uses: 1,
                        max_content_tokens: this.#maxContentTokens,
                        allowed_domains: [host],
                    },
                ],
                messages: [{ role: "user", content: `Page: ${url}` }],
            };
            const message = (await this.#client.messages.create(params as never, {
                signal,
                timeout: LINK_TIMEOUT_MS,
            })) as unknown as Anthropic.Message;
            this.#onUsage(toUsage(message.usage), this.#model);
            if (message.stop_reason !== "end_turn") return { kind: "nothing" };
            // Only what comes after the fetch is the answer. Earlier text is the model thinking aloud.
            const lastFetch = message.content.findLastIndex((block) => (block.type as string) === "web_fetch_tool_result");
            if (lastFetch < 0 || fetchFailed(message.content[lastFetch])) return { kind: "nothing" };
            const text = message.content
                .slice(lastFetch + 1)
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("");
            return parseLinkReply(text);
        } catch {
            return { kind: "nothing" };
        }
    }
}

/** A failed fetch still arrives as a result block, holding an error instead of the page. */
function fetchFailed(block: unknown): boolean {
    const content = (block as { content?: { type?: unknown } }).content;
    return content?.type !== "web_fetch_result";
}

export function createAnthropicLinkReader(
    config: Extract<LinkReaderConfig, { type: "anthropic" }>,
    onUsage: (usage: Usage, model: string) => void,
): LinkReader {
    return new AnthropicLinkReader({ client: new Anthropic(), model: config.model, maxContentTokens: config.maxContentTokens, onUsage });
}

export function createAnthropicSearch(
    config: Extract<SearchConfig, { type: "anthropic" }>,
    onUsage: (usage: Usage, model: string) => void,
): SearchBackend {
    return new AnthropicSearch({ client: new Anthropic(), model: config.model, maxUses: config.maxUses, onUsage });
}

export const anthropicFactory: BackendFactory = (_config, model) => new AnthropicBackend(new Anthropic(), model);

function toResult<T>(message: Anthropic.Message, schema: ZodType<T> | undefined): LlmResult<T> {
    const usage = toUsage(message.usage);
    if (message.stop_reason === "refusal") {
        const { category, explanation } = message.stop_details ?? {};
        return { kind: "refused", usage, ...(category ? { category } : {}), ...(explanation ? { explanation } : {}) };
    }
    if (message.stop_reason === "max_tokens") return { kind: "truncated", usage };
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    if (!schema) return { kind: "ok", text, usage };
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return { kind: "error", retryable: false, detail: "structured response was not JSON" };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return { kind: "error", retryable: false, detail: `structured response failed its schema: ${parsed.error.message}` };
    return { kind: "ok", text, data: parsed.data, usage };
}

function toUsage(usage: Anthropic.Usage): Usage {
    return {
        // Cache writes count as plain input here, which slightly understates their cost.
        inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
        cachedInputTokens: usage.cache_read_input_tokens ?? 0,
        outputTokens: usage.output_tokens,
    };
}

function toError<T>(error: unknown): LlmResult<T> {
    if (error instanceof ConfigError) return { kind: "error", retryable: false, detail: error.message };
    if (error instanceof Anthropic.APIUserAbortError) return { kind: "error", retryable: false, detail: "aborted" };
    if (error instanceof Anthropic.APIConnectionError) return { kind: "error", retryable: true, detail: error.message };
    if (error instanceof Anthropic.APIError) {
        const status = error.status ?? 0;
        return {
            kind: "error",
            retryable: status === 408 || status === 409 || status === 429 || status >= 500,
            detail: `${status}: ${error.message}`,
        };
    }
    return { kind: "error", retryable: false, detail: String(error) };
}
