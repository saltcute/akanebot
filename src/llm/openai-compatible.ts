// biome-ignore-all lint/style/useNamingConvention: these objects are the OpenAI chat completions wire format
import { type ZodType, z } from "zod";
import type { BackendCapabilities, LlmBackend, LlmRequest, LlmResult, Usage } from "./backend.ts";
import type { BackendFactory } from "./registry.ts";

export const REQUEST_TIMEOUT_MS = 120_000;
const ERROR_DETAIL_CHARS = 300;

export const openAiCompatibleConfigSchema = z.looseObject({
    /** Up to and including the version, like `https://example.com/v1`. `/chat/completions` is added to it. */
    baseUrl: z.url(),
    /** The name of the environment variable holding the key, so the key itself stays out of config. */
    apiKeyEnv: z.string().min(1),
    /** How a schema is asked for. Servers that reject `json_schema` get it written into the instructions instead. */
    structured: z.enum(["json_schema", "json_object", "none"]).default("json_schema"),
    /** False for servers that refuse a system message after the chat. The changing state then follows the instructions. */
    trailingSystem: z.boolean().default(true),
    vision: z.boolean().default(true),
});

/** Where to send a request and the key to send with it, asked for before each request when they can change, like a token that expires. */
export type OpenAiConnection = { baseUrl: string; apiKey: string };

export type OpenAiCompatibleOptions = (OpenAiConnection | { connect: () => Promise<OpenAiConnection> }) & {
    model: string;
    structured?: "json_schema" | "json_object" | "none";
    trailingSystem?: boolean;
    vision?: boolean;
    fetch?: typeof fetch;
};

type Completion = {
    choices?: { finish_reason?: string | null; message?: { content?: unknown; refusal?: unknown } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null };
};

/**
 * Any server that speaks OpenAI's chat completions API. A role's `options` are sent as extra fields of the request,
 * so `temperature`, `reasoning_effort` and whatever else the server takes are set in config.
 */
export class OpenAiCompatibleBackend implements LlmBackend {
    readonly capabilities: BackendCapabilities;
    #connect: () => Promise<OpenAiConnection>;
    #model: string;
    #structured: "json_schema" | "json_object" | "none";
    #fetch: typeof fetch;

    constructor(options: OpenAiCompatibleOptions) {
        if ("connect" in options) this.#connect = options.connect;
        else {
            const connection = { baseUrl: options.baseUrl, apiKey: options.apiKey };
            this.#connect = async () => connection;
        }
        this.#model = options.model;
        this.#structured = options.structured ?? "json_schema";
        this.#fetch = options.fetch ?? fetch;
        this.capabilities = {
            promptCache: false,
            structured: this.#structured === "json_schema" ? "json_schema" : "none",
            trailingSystem: options.trailingSystem ?? true,
            audio: true,
            vision: options.vision ?? true,
        };
    }

    async generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>> {
        let connection: OpenAiConnection;
        try {
            connection = await this.#connect();
        } catch (error) {
            return { kind: "error", retryable: false, detail: `could not sign in: ${String(error)}` };
        }
        const jsonSchema = request.schema ? (z.toJSONSchema(request.schema) as JsonSchema) : undefined;
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        try {
            const response = await this.#fetch(`${connection.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${connection.apiKey}` },
                body: JSON.stringify(this.#body(request, jsonSchema && strictSchema(jsonSchema))),
                signal: AbortSignal.any([request.signal, timeout]),
            });
            if (!response.ok) {
                return {
                    kind: "error",
                    retryable: isRetryable(response.status),
                    detail: `${response.status}: ${request.audio?.length ? "audio request failed" : errorMessage(await response.text())}`,
                };
            }
            return toResult((await response.json()) as Completion, request.schema, jsonSchema);
        } catch (error) {
            if (request.signal.aborted) return { kind: "error", retryable: false, detail: "aborted" };
            // Whatever else goes wrong here is the connection: a timeout, a dropped socket, or a body that isn't JSON.
            return { kind: "error", retryable: true, detail: timeout.aborted ? "timed out" : String(error) };
        }
    }

    #body<T>(request: LlmRequest<T>, jsonSchema: JsonSchema | undefined): Record<string, unknown> {
        const system = [
            request.stable,
            jsonSchema && this.#structured !== "json_schema" ? schemaInstruction(jsonSchema) : "",
            this.capabilities.trailingSystem ? "" : request.volatile,
        ].filter(Boolean);
        const content =
            request.images?.length || request.audio?.length
                ? [
                      ...(request.images ?? []).flatMap(({ url, label, inline }) => [
                          ...(label ? [{ type: "text", text: label }] : []),
                          { type: "image_url", image_url: { url: inline ? `data:${inline.mediaType};base64,${inline.data}` : url } },
                      ]),
                      ...(request.audio ?? []).flatMap(({ label, data, format }) => [
                          { type: "text", text: label },
                          { type: "input_audio", input_audio: { data, format } },
                      ]),
                      { type: "text", text: request.transcript },
                  ]
                : request.transcript;
        const messages: unknown[] = [...(system.length > 0 ? [{ role: "system", content: system.join("\n\n") }] : []), { role: "user", content }];
        if (this.capabilities.trailingSystem && request.volatile) messages.push({ role: "system", content: request.volatile });
        const responseFormat =
            jsonSchema && this.#structured === "json_schema"
                ? { type: "json_schema", json_schema: { name: "response", schema: jsonSchema } }
                : jsonSchema && this.#structured === "json_object"
                  ? { type: "json_object" }
                  : undefined;
        return {
            model: this.#model,
            max_tokens: request.maxOutput,
            ...(responseFormat ? { response_format: responseFormat } : {}),
            ...request.options,
            messages,
        };
    }
}

export const openAiCompatibleFactory: BackendFactory = (config, model) => {
    const parsed = openAiCompatibleConfigSchema.parse(config);
    const apiKey = process.env[parsed.apiKeyEnv];
    if (!apiKey) throw new Error(`${parsed.apiKeyEnv} is not set. Add it to .env.`);
    return new OpenAiCompatibleBackend({ ...parsed, apiKey, model });
};

export type JsonSchema = { [key: string]: unknown };

/** Asks for a schema in words, for servers that can't enforce one. */
export function schemaInstruction(schema: JsonSchema): string {
    return `Answer with only a JSON object matching this JSON Schema, and nothing else:\n${JSON.stringify(schema)}`;
}

/**
 * OpenAI's strict mode, which some servers and proxies enforce whether or not `strict` is asked for, wants every property
 * listed as required. An optional property is sent as required but nullable instead, and `withoutOptionalNulls` takes the
 * null back out before the answer is parsed.
 */
export function strictSchema(schema: JsonSchema): JsonSchema {
    return mapSchema(schema, (node) => {
        const properties = node.properties as Record<string, JsonSchema> | undefined;
        if (node.type !== "object" || !properties) return node;
        const required = new Set((node.required as string[] | undefined) ?? []);
        const strictProperties = Object.fromEntries(
            Object.entries(properties).map(([key, value]) => [key, required.has(key) ? value : { anyOf: [value, { type: "null" }] }]),
        );
        return { ...node, properties: strictProperties, required: Object.keys(properties) };
    });
}

/** Applies `change` to every subschema, innermost first. */
function mapSchema(node: JsonSchema, change: (node: JsonSchema) => JsonSchema): JsonSchema {
    const mapped: JsonSchema = { ...node };
    if (isRecord(node.properties)) {
        mapped.properties = Object.fromEntries(Object.entries(node.properties).map(([key, value]) => [key, mapSchema(value as JsonSchema, change)]));
    }
    if (isRecord(node.items)) mapped.items = mapSchema(node.items, change);
    for (const key of ["anyOf", "oneOf", "allOf"]) {
        const list = node[key];
        if (Array.isArray(list)) mapped[key] = list.map((entry: JsonSchema) => mapSchema(entry, change));
    }
    for (const key of ["$defs", "definitions"]) {
        const defs = node[key];
        if (isRecord(defs))
            mapped[key] = Object.fromEntries(Object.entries(defs).map(([name, value]) => [name, mapSchema(value as JsonSchema, change)]));
    }
    return change(mapped);
}

/** Drops a null wherever the original schema had the property as optional, so the answer parses as if it had been left out. */
export function withoutOptionalNulls(value: unknown, schema: JsonSchema | undefined): unknown {
    if (!schema) return value;
    for (const key of ["anyOf", "oneOf"]) {
        const list = schema[key];
        if (Array.isArray(list)) return list.reduce((current: unknown, entry: JsonSchema) => withoutOptionalNulls(current, entry), value);
    }
    if (Array.isArray(value)) return isRecord(schema.items) ? value.map((entry) => withoutOptionalNulls(entry, schema.items as JsonSchema)) : value;
    if (!isRecord(value) || !isRecord(schema.properties)) return value;
    const properties = schema.properties as Record<string, JsonSchema>;
    const required = new Set((schema.required as string[] | undefined) ?? []);
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (entry === null && key in properties && !required.has(key)) continue;
        result[key] = key in properties ? withoutOptionalNulls(entry, properties[key]) : entry;
    }
    return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toResult<T>(completion: Completion, schema: ZodType<T> | undefined, jsonSchema: JsonSchema | undefined): LlmResult<T> {
    const choice = completion.choices?.[0];
    if (!choice) return { kind: "error", retryable: false, detail: "response had no choices" };
    const usage = toUsage(completion.usage);
    if (choice.finish_reason === "content_filter" || choice.message?.refusal) {
        const explanation = typeof choice.message?.refusal === "string" ? choice.message.refusal : undefined;
        return {
            kind: "refused",
            usage,
            ...(choice.finish_reason === "content_filter" ? { category: "content_filter" } : {}),
            ...(explanation ? { explanation } : {}),
        };
    }
    if (choice.finish_reason === "length") return { kind: "truncated", usage };
    return parseAnswer(textOf(choice.message?.content), usage, schema, jsonSchema);
}

/** The result for an answer's text, checked against the schema when there is one. */
export function parseAnswer<T>(text: string, usage: Usage, schema: ZodType<T> | undefined, jsonSchema: JsonSchema | undefined): LlmResult<T> {
    if (!schema) return { kind: "ok", text, usage };
    let raw: unknown;
    try {
        raw = JSON.parse(unfenced(text));
    } catch {
        return { kind: "error", retryable: false, detail: "structured response was not JSON" };
    }
    const parsed = schema.safeParse(withoutOptionalNulls(raw, jsonSchema));
    if (!parsed.success) return { kind: "error", retryable: false, detail: `structured response failed its schema: ${parsed.error.message}` };
    return { kind: "ok", text, data: parsed.data, usage };
}

/** Content is usually a string, but some servers send a list of parts. */
function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .flatMap((part: { type?: unknown; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
        .join("");
}

/** Models without real structured output like to wrap their JSON in a code fence. */
function unfenced(text: string): string {
    return (
        text
            .trim()
            .match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)?.[1]
            ?.trim() ?? text
    );
}

function toUsage(usage: Completion["usage"]): Usage {
    // Unlike Anthropic's, the prompt count here includes what was read from cache.
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
        inputTokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached),
        cachedInputTokens: cached,
        outputTokens: usage?.completion_tokens ?? 0,
    };
}

export function isRetryable(status: number): boolean {
    return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function errorMessage(body: string): string {
    try {
        const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
        if (typeof message === "string") return message.slice(0, ERROR_DETAIL_CHARS);
    } catch {}
    return body.slice(0, ERROR_DETAIL_CHARS);
}
