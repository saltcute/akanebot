// biome-ignore-all lint/style/useNamingConvention: these objects are the OpenAI Responses API wire format
import { type ZodType, z } from "zod";
import type { BackendCapabilities, LlmBackend, LlmRequest, LlmResult } from "./backend.ts";
import {
    errorMessage,
    isRetryable,
    type JsonSchema,
    type OpenAiConnection,
    parseAnswer,
    REQUEST_TIMEOUT_MS,
    schemaInstruction,
    strictSchema,
} from "./openai-compatible.ts";
import type { BackendFactory } from "./registry.ts";

export const openAiResponsesConfigSchema = z.looseObject({
    /** Up to and including the version, like `https://example.com/v1`. `/responses` is added to it. */
    baseUrl: z.url(),
    /** The name of the environment variable holding the key, so the key itself stays out of config. */
    apiKeyEnv: z.string().min(1),
    /** `none` for servers that reject `text.format`. They get the schema written into the instructions instead. */
    structured: z.enum(["json_schema", "none"]).default("json_schema"),
    vision: z.boolean().default(true),
});

export type OpenAiResponsesOptions = OpenAiConnection & {
    model: string;
    structured?: "json_schema" | "none";
    vision?: boolean;
    fetch?: typeof fetch;
};

type ApiError = { code?: unknown; message?: unknown; param?: unknown };

type ResponseBody = {
    status?: string;
    error?: ApiError | null;
    incomplete_details?: { reason?: string } | null;
    output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
    usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number } | null; output_tokens?: number } | null;
};

/**
 * Any server that speaks OpenAI's Responses API, the only one some models take recordings through. A role's `options` are
 * sent as extra fields of the request, except `effort`, which is short for `reasoning.effort`.
 */
export class OpenAiResponsesBackend implements LlmBackend {
    readonly capabilities: BackendCapabilities;
    #options: OpenAiResponsesOptions;
    #fetch: typeof fetch;

    constructor(options: OpenAiResponsesOptions) {
        this.#options = options;
        this.#fetch = options.fetch ?? fetch;
        this.capabilities = {
            promptCache: false,
            structured: options.structured ?? "json_schema",
            trailingSystem: true,
            audio: true,
            vision: options.vision ?? true,
        };
    }

    async generate<T>(request: LlmRequest<T>): Promise<LlmResult<T>> {
        const { baseUrl, apiKey } = this.#options;
        const hasAudio = Boolean(request.audio?.length);
        const jsonSchema = request.schema ? (z.toJSONSchema(request.schema) as JsonSchema) : undefined;
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        try {
            const response = await this.#fetch(`${baseUrl.replace(/\/+$/, "")}/responses`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
                body: JSON.stringify(this.#body(request, jsonSchema && strictSchema(jsonSchema))),
                signal: AbortSignal.any([request.signal, timeout]),
            });
            if (!response.ok) {
                const detail = errorDetail(await response.text(), hasAudio);
                return { kind: "error", retryable: isRetryable(response.status), detail: `${response.status}: ${detail}` };
            }
            return toResult((await response.json()) as ResponseBody, request.schema, jsonSchema, hasAudio);
        } catch (error) {
            if (request.signal.aborted) return { kind: "error", retryable: false, detail: "aborted" };
            // Whatever else goes wrong here is the connection: a timeout, a dropped socket, or a body that isn't JSON.
            return { kind: "error", retryable: true, detail: timeout.aborted ? "timed out" : String(error) };
        }
    }

    #body<T>(request: LlmRequest<T>, jsonSchema: JsonSchema | undefined): Record<string, unknown> {
        const native = this.capabilities.structured === "json_schema";
        const { effort, reasoning, text, ...options } = request.options;
        const format = jsonSchema && native ? { type: "json_schema", name: "response", schema: jsonSchema, strict: true } : undefined;
        return {
            model: this.#options.model,
            max_output_tokens: request.maxOutput,
            ...options,
            ...(effort || reasoning ? { reasoning: { ...(effort ? { effort } : {}), ...(reasoning as object | undefined) } } : {}),
            ...(format || text ? { text: { ...(text as object | undefined), ...(format ? { format } : {}) } } : {}),
            // The API keeps responses for weeks by default, and these hold people's chat.
            store: false,
            instructions: [request.stable, jsonSchema && !native ? schemaInstruction(jsonSchema) : ""].filter(Boolean).join("\n\n"),
            input: [{ role: "user", content: userContent(request) }, ...(request.volatile ? [{ role: "system", content: request.volatile }] : [])],
        };
    }
}

function userContent({ images = [], audio = [], transcript }: Pick<LlmRequest<unknown>, "images" | "audio" | "transcript">) {
    return [
        ...images.flatMap(({ url, label, inline }) => [
            ...(label ? [{ type: "input_text", text: label }] : []),
            { type: "input_image", image_url: inline ? `data:${inline.mediaType};base64,${inline.data}` : url },
        ]),
        ...audio.flatMap(({ label, data, format }) => [
            { type: "input_text", text: label },
            { type: "input_audio", audio_url: `data:audio/${format};base64,${data}` },
        ]),
        { type: "input_text", text: transcript },
    ];
}

function toResult<T>(body: ResponseBody, schema: ZodType<T> | undefined, jsonSchema: JsonSchema | undefined, hasAudio: boolean): LlmResult<T> {
    // The input count includes what was read from cache.
    const cached = body.usage?.input_tokens_details?.cached_tokens ?? 0;
    const usage = {
        inputTokens: Math.max(0, (body.usage?.input_tokens ?? 0) - cached),
        cachedInputTokens: cached,
        outputTokens: body.usage?.output_tokens ?? 0,
    };
    const parts = (body.output ?? []).flatMap((item) => (item.type === "message" ? (item.content ?? []) : []));
    const refusal = parts.find((part) => part.type === "refusal");
    if (refusal) return { kind: "refused", usage, ...(refusal.refusal ? { explanation: refusal.refusal } : {}) };
    if (body.incomplete_details?.reason === "content_filter") return { kind: "refused", usage, category: "content_filter" };
    if (body.status === "incomplete") return { kind: "truncated", usage };
    if (body.status !== "completed") {
        const code = body.error?.code;
        const retryable = code === "server_error" || code === "rate_limit_exceeded";
        return { kind: "error", retryable, detail: `response ${body.status ?? "had no status"}: ${errorDetail(JSON.stringify(body), hasAudio)}` };
    }
    const text = parts.flatMap((part) => (part.type === "output_text" && part.text ? [part.text] : [])).join("");
    if (!text) return { kind: "error", retryable: false, detail: "response had no text" };
    return parseAnswer(text, usage, schema, jsonSchema);
}

/** An error about a recording can quote it, so then only the machine-readable code and field name are kept. */
function errorDetail(body: string, hasAudio: boolean): string {
    if (!hasAudio) return errorMessage(body);
    let error: ApiError | null | undefined;
    try {
        error = (JSON.parse(body) as { error?: ApiError | null }).error;
    } catch {}
    const code = typeof error?.code === "string" && /^[a-z_]{1,48}$/.test(error.code) ? error.code : "audio request failed";
    const param = typeof error?.param === "string" && /^[a-z0-9_.[\]]{1,100}$/.test(error.param) ? ` at ${error.param}` : "";
    return code + param;
}

export const openAiResponsesFactory: BackendFactory = (config, model) => {
    const parsed = openAiResponsesConfigSchema.parse(config);
    const apiKey = process.env[parsed.apiKeyEnv];
    if (!apiKey) throw new Error(`${parsed.apiKeyEnv} is not set. Add it to .env.`);
    return new OpenAiResponsesBackend({ ...parsed, apiKey, model });
};
