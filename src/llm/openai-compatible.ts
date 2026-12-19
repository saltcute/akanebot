// biome-ignore-all lint/style/useNamingConvention: these objects are OpenAI wire formats
import { type ZodType, z } from "zod";
import type { BackendCapabilities, LlmBackend, LlmRequest, LlmResult, Usage } from "./backend.ts";
import type { BackendFactory } from "./registry.ts";

const REQUEST_TIMEOUT_MS = 120_000;
const ERROR_DETAIL_CHARS = 300;

export const openAiCompatibleConfigSchema = z.looseObject({
    /** Up to and including the version, like `https://example.com/v1`. The backend appends the endpoint path. */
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
        // Astra takes native audio through Responses. Chat Completions uses a different audio format for other models.
        const responses = Boolean(request.audio?.length && /^gpt-6\.3-astra(?:-|$)/.test(this.#model));
        const path = responses ? "responses" : "chat/completions";
        try {
            const response = await this.#fetch(`${connection.baseUrl.replace(/\/+$/, "")}/${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${connection.apiKey}` },
                body: JSON.stringify(this.#body(request, jsonSchema && strictSchema(jsonSchema), responses)),
                signal: AbortSignal.any([request.signal, timeout]),
            });
            if (!response.ok) {
                const status = response.status;
                const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
                return {
                    kind: "error",
                    retryable,
                    detail: `${status}: ${request.audio?.length ? audioError(await response.text()) : errorMessage(await response.text())}`,
                };
            }
            const body = await response.json();
            return responses
                ? responsesResult(body as ResponseBody, request.schema, jsonSchema)
                : toResult(body as Completion, request.schema, jsonSchema);
        } catch (error) {
            if (request.signal.aborted) return { kind: "error", retryable: false, detail: "aborted" };
            // Whatever else goes wrong here is the connection: a timeout, a dropped socket, or a body that isn't JSON.
            return { kind: "error", retryable: true, detail: timeout.aborted ? "timed out" : String(error) };
        }
    }

    #body<T>(request: LlmRequest<T>, jsonSchema: JsonSchema | undefined, responses: boolean): Record<string, unknown> {
        const system = [
            request.stable,
            jsonSchema && this.#structured !== "json_schema"
                ? `Answer with only a JSON object matching this JSON Schema, and nothing else:\n${JSON.stringify(jsonSchema)}`
                : "",
            this.capabilities.trailingSystem ? "" : request.volatile,
        ].filter(Boolean);
        if (responses) {
            const format =
                jsonSchema && this.#structured === "json_schema"
                    ? { type: "json_schema", name: "response", schema: jsonSchema, strict: true }
                    : jsonSchema && this.#structured === "json_object"
                      ? { type: "json_object" }
                      : undefined;
            const { effort, reasoning_effort, ...options } = request.options;
            const level = reasoning_effort ?? effort;
            return {
                model: this.#model,
                max_output_tokens: request.maxOutput,
                ...(level ? { reasoning: { effort: level } } : {}),
                ...options,
                store: false,
                instructions: [...system, this.capabilities.trailingSystem ? request.volatile : ""].filter(Boolean).join("\n\n"),
                input: [{ role: "user", content: userContent(request, true) }],
                ...(format ? { text: { format } } : {}),
            };
        }
        const content = userContent(request, false);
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

function userContent<T>(request: LlmRequest<T>, responses: boolean) {
    if (!request.images?.length && !request.audio?.length) return request.transcript;
    const textPart = (text: string) => ({ type: responses ? "input_text" : "text", text });
    const parts: unknown[] = [];
    for (const { url, label, inline } of request.images ?? []) {
        if (label) parts.push(textPart(label));
        const address = inline ? `data:${inline.mediaType};base64,${inline.data}` : url;
        parts.push(responses ? { type: "input_image", image_url: address } : { type: "image_url", image_url: { url: address } });
    }
    for (const { label, data, format } of request.audio ?? []) {
        parts.push(textPart(label));
        parts.push(
            responses
                ? { type: "input_audio", audio_url: `data:audio/${format};base64,${data}` }
                : { type: "input_audio", input_audio: { data, format } },
        );
    }
    parts.push(textPart(request.transcript));
    return parts;
}

export const openAiCompatibleFactory: BackendFactory = (config, model) => {
    const parsed = openAiCompatibleConfigSchema.parse(config);
    const apiKey = process.env[parsed.apiKeyEnv];
    if (!apiKey) throw new Error(`${parsed.apiKeyEnv} is not set. Add it to .env.`);
    return new OpenAiCompatibleBackend({ ...parsed, apiKey, model });
};

type JsonSchema = { [key: string]: unknown };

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

type ResponseBody = {
    status?: string;
    incomplete_details?: { reason?: string };
    output?: { type: string; content?: { type: string; text?: string }[] }[];
    usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number };
};

function responsesResult<T>(body: ResponseBody, schema: ZodType<T> | undefined, jsonSchema: JsonSchema | undefined): LlmResult<T> {
    const cached = body.usage?.input_tokens_details?.cached_tokens ?? 0;
    const usage = {
        inputTokens: Math.max(0, (body.usage?.input_tokens ?? 0) - cached),
        cachedInputTokens: cached,
        outputTokens: body.usage?.output_tokens ?? 0,
    };
    const parts = body.output?.flatMap((item) => (item.type === "message" ? (item.content ?? []) : [])) ?? [];
    if (body.incomplete_details?.reason === "content_filter" || parts.some((part) => part.type === "refusal")) return { kind: "refused", usage };
    if (body.status === "incomplete") return { kind: "truncated", usage };
    const text = parts
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join("");
    if (body.status !== "completed" || !text) return { kind: "error", retryable: false, detail: "audio response did not complete with text" };
    return parseAnswer(text, usage, schema, jsonSchema);
}

function parseAnswer<T>(text: string, usage: Usage, schema: ZodType<T> | undefined, jsonSchema: JsonSchema | undefined): LlmResult<T> {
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

function errorMessage(body: string): string {
    try {
        const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
        if (typeof message === "string") return message.slice(0, ERROR_DETAIL_CHARS);
    } catch {}
    return body.slice(0, ERROR_DETAIL_CHARS);
}

/** Errors may echo payloads. Only report short machine codes and field paths. */
function audioError(body: string): string {
    try {
        const { error } = JSON.parse(body);
        const code = typeof error?.code === "string" && /^[a-z_]{1,48}$/.test(error.code) ? error.code : "audio request failed";
        const param = typeof error?.param === "string" && /^[a-z0-9_.[\]]{1,100}$/.test(error.param) ? error.param : "";
        return param ? `${code} at ${param}` : code;
    } catch {
        return "audio request failed";
    }
}
