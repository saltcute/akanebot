// biome-ignore-all lint/style/useNamingConvention: the stubbed client speaks the Anthropic API wire format
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AnthropicBackend, AnthropicLinkReader, AnthropicSearch } from "../src/llm/anthropic.ts";
import type { LlmResult } from "../src/llm/backend.ts";
import { createSearchBackend, missingKeys, unsupportedOptions } from "../src/llm/factories.ts";
import { FakeBackend, type FakeResponse } from "../src/llm/fake.ts";
import { LINK_INSTRUCTIONS, parseLinkReply } from "../src/llm/links.ts";
import { OpenAiCompatibleBackend } from "../src/llm/openai-compatible.ts";
import { OpenAiResponsesBackend } from "../src/llm/openai-responses.ts";
import { LlmRegistry, llmConfigSchema } from "../src/llm/registry.ts";
import { searchConfigSchema } from "../src/llm/search.ts";
import { VERTEX_PLATFORM, vertexFactory, vertexOpenAiBaseUrl } from "../src/llm/vertex.ts";

const signal = new AbortController().signal;
const request = { stable: "s", transcript: "t", volatile: "v", maxOutput: 10, signal };

function registry(primary: readonly FakeResponse[], fallback: readonly FakeResponse[] = [], withFallback = false) {
    const backends = { primary: new FakeBackend(primary), secondary: new FakeBackend(fallback) };
    const usage: string[] = [];
    const llm = new LlmRegistry(
        llmConfigSchema.parse({
            backends: { a: { type: "primary" }, b: { type: "secondary" } },
            roles: {
                reply: {
                    backend: "a",
                    model: "model-a",
                    options: { effort: "low" },
                    ...(withFallback ? { fallback: { backend: "b", model: "model-b" } } : {}),
                },
            },
        }),
        { primary: () => backends.primary, secondary: () => backends.secondary },
        (_usage, role, model) => usage.push(`${role}/${model}`),
    );
    return { llm, backends, usage };
}

describe("FakeBackend", () => {
    it("validates structured responses against the schema", async () => {
        const schema = z.object({ speak: z.boolean() });
        const backend = new FakeBackend(['{"speak":true}', '{"speak":"maybe"}', "not json"]);
        const req = { ...request, options: {}, schema };
        await expect(backend.generate(req)).resolves.toMatchObject({ kind: "ok", data: { speak: true } });
        await expect(backend.generate(req)).resolves.toMatchObject({ kind: "error" });
        await expect(backend.generate(req)).resolves.toMatchObject({ kind: "error" });
    });

    it("records calls", async () => {
        const backend = new FakeBackend(["x"]);
        await backend.generate({ ...request, options: {} });
        expect(backend.calls[0]?.transcript).toBe("t");
    });
});

describe("LlmRegistry", () => {
    it("passes role options through to the backend untouched", async () => {
        const { llm, backends } = registry(["hello"]);
        await llm.generate("reply", request);
        expect(backends.primary.calls[0]?.options).toEqual({ effort: "low" });
    });

    it("rejects an unknown role", async () => {
        const { llm } = registry(["x"]);
        await expect(llm.generate("nope", request)).rejects.toThrow(/nope/);
    });

    it("falls back when the primary errors", async () => {
        const error: LlmResult<unknown> = { kind: "error", retryable: true };
        const { llm, backends, usage } = registry([error], ["from fallback"], true);
        await expect(llm.generate("reply", request)).resolves.toMatchObject({ kind: "ok", text: "from fallback" });
        expect(backends.secondary.calls).toHaveLength(1);
        expect(usage).toEqual(["reply/model-b"]);
    });

    it("does not fall back on a refusal", async () => {
        const refused: LlmResult<unknown> = { kind: "refused", usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 } };
        const { llm, backends } = registry([refused], ["from fallback"], true);
        await expect(llm.generate("reply", request)).resolves.toMatchObject({ kind: "refused" });
        expect(backends.secondary.calls).toHaveLength(0);
    });

    it("does not fall back after the lease was aborted", async () => {
        const error: LlmResult<unknown> = { kind: "error", retryable: true };
        const { llm, backends } = registry([error], ["from fallback"], true);
        const controller = new AbortController();
        controller.abort();
        await llm.generate("reply", { ...request, signal: controller.signal });
        expect(backends.secondary.calls).toHaveLength(0);
    });

    it("keeps recordings away from a fallback without its own opt-in", async () => {
        const primary = new FakeBackend([{ kind: "error", retryable: true }], { audio: true });
        const fallback = new FakeBackend(["answer"], { audio: true });
        const roles = { reply: { backend: "a", model: "m", audio: true, fallback: { backend: "b", model: "m" } } };
        const llm = new LlmRegistry(llmConfigSchema.parse({ backends: { a: { type: "a" }, b: { type: "b" } }, roles }), {
            a: () => primary,
            b: () => fallback,
        });
        expect(llm.canHear("reply")).toBe(true);
        const audio = [{ label: "#1", format: "wav" as const, data: "QUJD" }];
        await llm.generate("reply", { ...request, audio });
        expect(primary.calls[0]?.audio).toEqual(audio);
        expect(fallback.calls[0]?.audio).toBeUndefined();
    });

    it("says a role can see only if every model that might answer can", () => {
        const blind = () => new FakeBackend(() => "x", { vision: false });
        const sighted = () => new FakeBackend(() => "x");
        const roles = {
            both: { backend: "a", model: "m", fallback: { backend: "a", model: "m" } },
            fallbackBlind: { backend: "a", model: "m", fallback: { backend: "b", model: "m" } },
            blind: { backend: "b", model: "m" },
        };
        const llm = new LlmRegistry(llmConfigSchema.parse({ backends: { a: { type: "sighted" }, b: { type: "blind" } }, roles }), { sighted, blind });
        expect(llm.canSee("both")).toBe(true);
        expect(llm.canSee("fallbackBlind")).toBe(false);
        expect(llm.canSee("blind")).toBe(false);
        expect(llm.canSee("missing")).toBe(false);
    });

    it("reuses one backend instance per backend and model", async () => {
        let created = 0;
        const llm = new LlmRegistry(llmConfigSchema.parse({ backends: { a: { type: "t" } }, roles: { reply: { backend: "a", model: "m" } } }), {
            t: () => {
                created++;
                return new FakeBackend(() => "x");
            },
        });
        await llm.generate("reply", request);
        await llm.generate("reply", request);
        expect(created).toBe(1);
    });
});

describe("AnthropicBackend", () => {
    function backend(reply: unknown) {
        const client = { messages: { create: async () => reply } };
        return new AnthropicBackend(client as never, "m");
    }
    const usage = { input_tokens: 10, output_tokens: 0 };

    it("keeps the category and explanation of a refusal", async () => {
        const reply = {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "exploit code" },
            usage,
            content: [],
        };
        await expect(backend(reply).generate({ ...request, options: {} })).resolves.toMatchObject({
            kind: "refused",
            category: "cyber",
            explanation: "exploit code",
        });
    });

    it("leaves them out when the refusal has no details", async () => {
        const result = await backend({
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: null, explanation: null },
            usage,
            content: [],
        }).generate({
            ...request,
            options: {},
        });
        expect(result).toEqual({ kind: "refused", usage: expect.anything() });
    });

    function recording(platform?: typeof VERTEX_PLATFORM) {
        const calls: { api: string; params: Record<string, unknown>; options: Record<string, unknown> }[] = [];
        const reply = { stop_reason: "end_turn", usage, content: [{ type: "text", text: "hi" }] };
        const create = (api: string) => async (params: Record<string, unknown>, options: Record<string, unknown>) => {
            calls.push({ api, params, options });
            return reply;
        };
        const client = { messages: { create: create("messages") }, beta: { messages: { create: create("beta") } } };
        return { backend: new AnthropicBackend(client as never, "m", platform), calls };
    }

    it("lets the API pick the refusal fallback, or uses the model config names", async () => {
        const { backend: first, calls } = recording();
        await first.generate({ ...request, options: { refusalFallback: true } });
        await first.generate({ ...request, options: { refusalFallback: "other" } });
        expect(calls.map((call) => [call.api, call.params.fallbacks])).toEqual([
            ["beta", "default"],
            ["beta", [{ model: "other" }]],
        ]);
    });

    it("falls back in the SDK on Vertex AI, which has no fallback of its own", async () => {
        const { backend, calls } = recording(VERTEX_PLATFORM);
        await expect(backend.generate({ ...request, options: { refusalFallback: "other" } })).resolves.toMatchObject({ kind: "ok", text: "hi" });
        expect(calls[0]?.api).toBe("beta");
        expect(calls[0]?.params).not.toHaveProperty("fallbacks");
        expect(calls[0]?.params).not.toHaveProperty("betas");
        expect(calls[0]?.options.middleware).toHaveLength(1);
        await expect(backend.generate({ ...request, options: { refusalFallback: true } })).resolves.toMatchObject({
            kind: "error",
            retryable: false,
        });
        expect(calls).toHaveLength(1);
    });
});

describe("AnthropicLinkReader", () => {
    function stubClient(reply: unknown) {
        const sent: Record<string, unknown>[] = [];
        const client = {
            messages: {
                create: async (params: Record<string, unknown>) => {
                    sent.push(params);
                    return reply;
                },
            },
        };
        return { client: client as never, sent };
    }
    const usage = { input_tokens: 10, output_tokens: 5 };
    const fetched = { type: "web_fetch_tool_result", content: { type: "web_fetch_result", url: "u", content: {} } };

    it("sends only fixed instructions and the address, and fetches once from the vetted host", async () => {
        const reply = { stop_reason: "end_turn", usage, content: [fetched, { type: "text", text: "Title: A page\nGist: It says things." }] };
        const { client, sent } = stubClient(reply);
        const costs: number[] = [];
        const reader = new AnthropicLinkReader({ client, model: "m", maxContentTokens: 100, onUsage: (u) => costs.push(u.inputTokens) });
        expect(await reader.read("https://example.com/a", "example.com", new AbortController().signal)).toEqual({
            kind: "read",
            title: "A page",
            gist: "It says things.",
        });
        expect(sent[0]?.system).toBe(LINK_INSTRUCTIONS);
        expect(sent[0]?.messages).toEqual([{ role: "user", content: "Page: https://example.com/a" }]);
        expect(sent[0]?.tools).toEqual([
            { type: "web_fetch_20250910", name: "web_fetch", max_uses: 1, max_content_tokens: 100, allowed_domains: ["example.com"] },
        ]);
        expect(costs).toEqual([10]);
    });

    it("reads nothing when the fetch failed, never happened, or the model refused", async () => {
        const failed = { type: "web_fetch_tool_result", content: { type: "web_fetch_tool_error", error_code: "url_not_accessible" } };
        const text = { type: "text", text: "Title: guessed" };
        for (const reply of [
            { stop_reason: "end_turn", usage, content: [failed, text] },
            { stop_reason: "end_turn", usage, content: [text] },
            { stop_reason: "refusal", usage, content: [fetched, text] },
        ]) {
            const reader = new AnthropicLinkReader({ client: stubClient(reply).client, model: "m", maxContentTokens: 100, onUsage: () => {} });
            expect(await reader.read("https://example.com", "example.com", new AbortController().signal)).toEqual({ kind: "nothing" });
        }
    });

    it("reads nothing when the call throws", async () => {
        const client = { messages: { create: async () => Promise.reject(new Error("down")) } } as never;
        const reader = new AnthropicLinkReader({ client, model: "m", maxContentTokens: 100, onUsage: () => {} });
        expect(await reader.read("https://example.com", "example.com", new AbortController().signal)).toEqual({ kind: "nothing" });
    });
});

describe("parseLinkReply", () => {
    it("reads the title and gist, and flags explicit pages", () => {
        expect(parseLinkReply("Title: T\nGist: G")).toEqual({ kind: "read", title: "T", gist: "G" });
        expect(parseLinkReply("Gist: only this")).toEqual({ kind: "read", gist: "only this" });
        expect(parseLinkReply("EXPLICIT")).toEqual({ kind: "explicit" });
        expect(parseLinkReply("")).toEqual({ kind: "nothing" });
        expect(parseLinkReply("Sure! Here is the page.")).toEqual({ kind: "nothing" });
    });
});

describe("OpenAiResponsesBackend", () => {
    const schema = z.object({ messages: z.array(z.string()), note: z.string().optional() });
    const audio = [{ label: "#2", format: "wav" as const, data: "QUJD" }];

    function backend(reply: unknown, status = 200, options: Partial<ConstructorParameters<typeof OpenAiResponsesBackend>[0]> = {}) {
        const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
        const stub = (async (url: string, init: RequestInit) => {
            sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
            return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status });
        }) as typeof fetch;
        return { sent, llm: new OpenAiResponsesBackend({ baseUrl: "https://example.test/v1/", apiKey: "key", model: "m", fetch: stub, ...options }) };
    }

    function answer(text: string) {
        return {
            status: "completed",
            output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text }] }],
            usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 7 },
        };
    }

    it("sends instructions, chat and changing state, and reads the structured answer and usage", async () => {
        const { llm, sent } = backend(answer('{"messages":["hi"],"note":null}'));
        const result = await llm.generate({
            ...request,
            schema,
            options: { effort: "low", temperature: 1, text: { verbosity: "low" }, store: true },
        });
        expect(result).toMatchObject({
            kind: "ok",
            data: { messages: ["hi"] },
            usage: { inputTokens: 40, cachedInputTokens: 60, outputTokens: 7 },
        });
        expect(sent[0]?.url).toBe("https://example.test/v1/responses");
        expect(sent[0]?.headers.authorization).toBe("Bearer key");
        expect(sent[0]?.body).toMatchObject({
            model: "m",
            max_output_tokens: 10,
            temperature: 1,
            reasoning: { effort: "low" },
            store: false,
            instructions: "s",
            input: [
                { role: "user", content: [{ type: "input_text", text: "t" }] },
                { role: "system", content: "v" },
            ],
            text: { verbosity: "low", format: { type: "json_schema", strict: true, schema: { required: ["messages", "note"] } } },
        });
        expect(sent[0]?.body.effort).toBeUndefined();
    });

    it("sends pictures and recordings as data URLs before the chat", async () => {
        const { llm, sent } = backend(answer("ok"));
        const images = [
            { url: "https://cdn.test/a.png", label: "[1]" },
            { url: "unused", inline: { data: "QUJD", mediaType: "image/png" } },
        ];
        await llm.generate({ ...request, images, audio, options: {} });
        const input = (sent[0]?.body.input ?? []) as { content: unknown }[];
        expect(input[0]?.content).toEqual([
            { type: "input_text", text: "[1]" },
            { type: "input_image", image_url: "https://cdn.test/a.png" },
            { type: "input_image", image_url: "data:image/png;base64,QUJD" },
            { type: "input_text", text: "#2" },
            { type: "input_audio", audio_url: "data:audio/wav;base64,QUJD" },
            { type: "input_text", text: "t" },
        ]);
    });

    it("writes the schema into the instructions when the server can't enforce it", async () => {
        const { llm, sent } = backend(answer('{"messages":["hi"]}'), 200, { structured: "none" });
        await expect(llm.generate({ ...request, schema, options: {} })).resolves.toMatchObject({ kind: "ok", data: { messages: ["hi"] } });
        expect(sent[0]?.body.instructions).toMatch(/^s\n\n.*JSON Schema/s);
        expect(sent[0]?.body.text).toBeUndefined();
    });

    it("tells refusals, truncation and failed responses from answers", async () => {
        const run = (reply: unknown) => backend(reply).llm.generate({ ...request, options: {} });
        await expect(
            run({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "No." }] }] }),
        ).resolves.toMatchObject({ kind: "refused", explanation: "No." });
        await expect(run({ status: "incomplete", incomplete_details: { reason: "content_filter" } })).resolves.toMatchObject({
            kind: "refused",
            category: "content_filter",
        });
        await expect(run({ ...answer("half"), status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })).resolves.toMatchObject({
            kind: "truncated",
        });
        await expect(run({ status: "failed", error: { code: "server_error", message: "broke" } })).resolves.toEqual({
            kind: "error",
            retryable: true,
            detail: "response failed: broke",
        });
        await expect(run({ status: "completed", output: [] })).resolves.toMatchObject({ kind: "error" });
    });

    it("reports what the server said, but only codes and field names when it was sent a recording", async () => {
        const error = { code: "invalid_audio_format", param: "input[0].content[1].format", message: "bad clip QUJD" };
        await expect(backend({ error }, 400).llm.generate({ ...request, options: {} })).resolves.toEqual({
            kind: "error",
            retryable: false,
            detail: "400: bad clip QUJD",
        });
        await expect(backend({ error }, 400).llm.generate({ ...request, audio, options: {} })).resolves.toEqual({
            kind: "error",
            retryable: false,
            detail: "400: invalid_audio_format at input[0].content[1].format",
        });
        await expect(backend("<html>QUJD</html>", 502).llm.generate({ ...request, audio, options: {} })).resolves.toEqual({
            kind: "error",
            retryable: true,
            detail: "502: audio request failed",
        });
    });
});

describe("OpenAiCompatibleBackend", () => {
    const schema = z.object({ messages: z.array(z.string()) });

    function backend(reply: unknown, status = 200, options: Partial<ConstructorParameters<typeof OpenAiCompatibleBackend>[0]> = {}) {
        const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
        const stub = (async (url: string, init: RequestInit) => {
            sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
            return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status });
        }) as typeof fetch;
        return {
            sent,
            llm: new OpenAiCompatibleBackend({ baseUrl: "https://example.test/v1/", apiKey: "key", model: "m", fetch: stub, ...options }),
        };
    }

    function completion(content: string, finishReason = "stop") {
        return {
            choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
            usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } },
        };
    }

    it("sends the instructions, the chat and the changing state, with the role's options as extra fields", async () => {
        const { llm, sent } = backend(completion('{"messages":["hi"]}'));
        const result = await llm.generate({ ...request, schema, options: { reasoning_effort: "low" } });
        expect(result).toMatchObject({ kind: "ok", data: { messages: ["hi"] } });
        expect(sent[0]?.url).toBe("https://example.test/v1/chat/completions");
        expect(sent[0]?.headers.authorization).toBe("Bearer key");
        expect(sent[0]?.body).toMatchObject({
            model: "m",
            max_tokens: 10,
            reasoning_effort: "low",
            response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } },
            messages: [
                { role: "system", content: "s" },
                { role: "user", content: "t" },
                { role: "system", content: "v" },
            ],
        });
    });

    it("sends optional fields as required and nullable, and reads a null back as left out", async () => {
        const optional = z.object({ messages: z.array(z.string()), replyingTo: z.number().optional(), note: z.string().nullable() });
        const { llm, sent } = backend(completion('{"messages":["hi"],"replyingTo":null,"note":null}'));
        const result = await llm.generate({ ...request, schema: optional, options: {} });
        expect(result).toMatchObject({ kind: "ok", data: { messages: ["hi"], note: null } });
        expect(result.kind === "ok" && "replyingTo" in (result.data as object)).toBe(false);
        expect(sent[0]?.body.response_format).toMatchObject({
            json_schema: {
                schema: {
                    required: ["messages", "replyingTo", "note"],
                    properties: { replyingTo: { anyOf: [{ type: "number" }, { type: "null" }] } },
                },
            },
        });
    });

    it("counts cached input apart from the rest", async () => {
        const { llm } = backend(completion("hello"));
        await expect(llm.generate({ ...request, options: {} })).resolves.toEqual({
            kind: "ok",
            text: "hello",
            usage: { inputTokens: 40, cachedInputTokens: 60, outputTokens: 7 },
        });
    });

    it("writes the schema and the changing state into the instructions for servers that take neither", async () => {
        const { llm, sent } = backend(completion('```json\n{"messages":["hi"]}\n```'), 200, { structured: "none", trailingSystem: false });
        await expect(llm.generate({ ...request, schema, options: {} })).resolves.toMatchObject({ kind: "ok", data: { messages: ["hi"] } });
        const messages = sent[0]?.body.messages as { role: string; content: string }[];
        expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
        expect(messages[0]?.content).toMatch(/^s\n\n.*JSON Schema.*\n\nv$/s);
        expect(sent[0]?.body.response_format).toBeUndefined();
    });

    it("includes native audio with its chat line alongside pictures and text", async () => {
        const { llm, sent } = backend(completion("ok"));
        await llm.generate({
            ...request,
            audio: [{ label: "#2", format: "wav", data: "QUJD" }],
            images: [{ url: "https://cdn.test/a.png" }],
            options: {},
        });
        const messages = sent[0]?.body.messages as { content: unknown }[];
        expect(messages[1]?.content).toEqual([
            { type: "image_url", image_url: { url: "https://cdn.test/a.png" } },
            { type: "text", text: "#2" },
            { type: "input_audio", input_audio: { format: "wav", data: "QUJD" } },
            { type: "text", text: "t" },
        ]);
    });

    it("sends pictures before the chat, inline ones as data URLs", async () => {
        const { llm, sent } = backend(completion("ok"));
        const images = [
            { url: "https://cdn.test/a.png", label: "[1]" },
            { url: "unused", inline: { data: "QUJD", mediaType: "image/png" } },
        ];
        await llm.generate({ ...request, images, options: {} });
        const messages = (sent[0]?.body.messages ?? []) as { content: unknown }[];
        expect(messages[1]?.content).toEqual([
            { type: "text", text: "[1]" },
            { type: "image_url", image_url: { url: "https://cdn.test/a.png" } },
            { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            { type: "text", text: "t" },
        ]);
    });

    it("tells refusals and truncation from answers", async () => {
        await expect(backend(completion("", "content_filter")).llm.generate({ ...request, options: {} })).resolves.toMatchObject({
            kind: "refused",
            category: "content_filter",
        });
        const declined = { choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } }] };
        await expect(backend(declined).llm.generate({ ...request, options: {} })).resolves.toMatchObject({
            kind: "refused",
            explanation: "I can't help with that.",
        });
        await expect(backend(completion("half", "length")).llm.generate({ ...request, options: {} })).resolves.toMatchObject({ kind: "truncated" });
    });

    it("turns failures into errors, retryable only when trying again could help", async () => {
        const limited = await backend({ error: { message: "slow down" } }, 429).llm.generate({ ...request, options: {} });
        expect(limited).toEqual({ kind: "error", retryable: true, detail: "429: slow down" });
        await expect(backend({ error: { message: "bad key" } }, 401).llm.generate({ ...request, options: {} })).resolves.toMatchObject({
            kind: "error",
            retryable: false,
        });
        await expect(backend(completion("not json")).llm.generate({ ...request, schema, options: {} })).resolves.toMatchObject({
            kind: "error",
            retryable: false,
        });
        await expect(backend("<html>bad gateway</html>").llm.generate({ ...request, options: {} })).resolves.toMatchObject({
            kind: "error",
            retryable: true,
        });
    });

    it("reports an aborted lease as aborted", async () => {
        const controller = new AbortController();
        controller.abort();
        const stub = (async (_url: string, init: RequestInit) => {
            init.signal?.throwIfAborted();
            return new Response("{}");
        }) as typeof fetch;
        const llm = new OpenAiCompatibleBackend({ baseUrl: "https://example.test/v1", apiKey: "key", model: "m", fetch: stub });
        await expect(llm.generate({ ...request, signal: controller.signal, options: {} })).resolves.toEqual({
            kind: "error",
            retryable: false,
            detail: "aborted",
        });
    });
});

describe("missingKeys", () => {
    const config = llmConfigSchema.parse({
        backends: {
            a: { type: "anthropic" },
            b: { type: "openai-compatible", baseUrl: "https://example.test/v1", apiKeyEnv: "OTHER_KEY" },
            unused: { type: "openai-compatible", baseUrl: "https://example.test/v1", apiKeyEnv: "UNUSED_KEY" },
        },
        roles: { reply: { backend: "a", model: "m", fallback: { backend: "b", model: "m" } } },
    });

    it("names the empty keys of the backends that roles use, fallbacks included", () => {
        expect(missingKeys(config, {})).toEqual(["ANTHROPIC_API_KEY", "OTHER_KEY"]);
        expect(missingKeys(config, { ANTHROPIC_API_KEY: "x", OTHER_KEY: "y" })).toEqual([]);
    });

    it("names the key of a Responses backend", () => {
        const responses = llmConfigSchema.parse({
            backends: { r: { type: "openai-responses", baseUrl: "https://example.test/v1", apiKeyEnv: "RESPONSES_KEY" } },
            roles: { reply: { backend: "r", model: "m" } },
        });
        expect(missingKeys(responses, {})).toEqual(["RESPONSES_KEY"]);
    });

    it("asks for no key for Vertex AI, which uses Google's own credentials", () => {
        const vertex = llmConfigSchema.parse({
            backends: { v: { type: "vertex", region: "global" } },
            roles: { reply: { backend: "v", model: "m" } },
        });
        expect(missingKeys(vertex, {})).toEqual([]);
    });
});

describe("unsupportedOptions", () => {
    it("catches a refusal fallback Vertex AI can't pick for itself", () => {
        const config = llmConfigSchema.parse({
            backends: { a: { type: "anthropic" }, v: { type: "vertex" } },
            roles: {
                reply: { backend: "a", model: "m", options: { refusalFallback: true } },
                technical: { backend: "v", model: "m", options: { refusalFallback: "other" } },
                gate: { backend: "a", model: "m", fallback: { backend: "v", model: "m", options: { refusalFallback: true } } },
            },
        });
        expect(unsupportedOptions(config)).toEqual([expect.stringMatching(/^gate: /)]);
    });
});

describe("AnthropicSearch", () => {
    it("uses the basic search tool on Vertex AI, the only one it has", async () => {
        const sent: Record<string, unknown>[] = [];
        const reply = { stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "gist" }] };
        const create = async (params: Record<string, unknown>) => {
            sent.push(params);
            return reply;
        };
        const client = { messages: { create } } as never;
        const search = new AnthropicSearch({ client, model: "m", maxUses: 1, platform: VERTEX_PLATFORM, onUsage: () => {} });
        expect(await search.search("topic", signal)).toEqual({ kind: "found", note: "gist" });
        expect(sent[0]?.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 1 }]);
    });
});

describe("Vertex AI search", () => {
    it("takes a project and region and builds without calling anything", () => {
        const config = searchConfigSchema.parse({ type: "vertex", model: "m", projectId: "p", region: "us-east5" });
        expect(config).toEqual({ type: "vertex", model: "m", maxUses: 2, projectId: "p", region: "us-east5" });
        expect(createSearchBackend(config, () => {})).toBeDefined();
    });
});

describe("Vertex AI models other than Claude", () => {
    it("builds the chat completions address Google gives each location", () => {
        expect(vertexOpenAiBaseUrl("p", "global")).toBe("https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi");
        expect(vertexOpenAiBaseUrl("p", "us")).toBe("https://aiplatform.us.rep.googleapis.com/v1/projects/p/locations/us/endpoints/openapi");
        expect(vertexOpenAiBaseUrl("p", "us-central1")).toBe(
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/openapi",
        );
    });

    it("survives having no Google credentials until a request needs them", async () => {
        const saved = process.env.GOOGLE_APPLICATION_CREDENTIALS;
        process.env.GOOGLE_APPLICATION_CREDENTIALS = "/nonexistent/akanebot-test-credentials.json";
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", listener);
        try {
            vertexFactory({ type: "vertex", projectId: "no-credentials", region: "us-east5" }, "claude-opus-5-5");
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", listener);
            if (saved === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
            else process.env.GOOGLE_APPLICATION_CREDENTIALS = saved;
        }
    });

    it("sends Claude to Anthropic's API and publisher-named models to chat completions", () => {
        const config = { type: "vertex", projectId: "p", region: "global" };
        expect(vertexFactory(config, "claude-opus-5-5")).toBeInstanceOf(AnthropicBackend);
        const gemini = vertexFactory(config, "google/gemini-3-pro");
        expect(gemini).toBeInstanceOf(OpenAiCompatibleBackend);
        expect(gemini.capabilities).toMatchObject({ structured: "json_schema", trailingSystem: false, promptCache: false });
    });

    it("signs in before each request, and a failed sign-in is an error that isn't retried", async () => {
        const sent: { url: string; authorization: string }[] = [];
        const stub = (async (url: string, init: RequestInit) => {
            sent.push({ url, authorization: (init.headers as Record<string, string>).authorization ?? "" });
            return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "hi" } }] }));
        }) as typeof fetch;
        let token = 0;
        const connect = async () => {
            token += 1;
            if (token > 2) throw new Error("no credentials");
            return { baseUrl: "https://example.test/v1", apiKey: `token-${token}` };
        };
        const llm = new OpenAiCompatibleBackend({ connect, model: "google/gemini-3-pro", fetch: stub });
        await llm.generate({ ...request, options: {} });
        await llm.generate({ ...request, options: {} });
        expect(sent).toEqual([
            { url: "https://example.test/v1/chat/completions", authorization: "Bearer token-1" },
            { url: "https://example.test/v1/chat/completions", authorization: "Bearer token-2" },
        ]);
        await expect(llm.generate({ ...request, options: {} })).resolves.toMatchObject({ kind: "error", retryable: false });
        expect(sent).toHaveLength(2);
    });

    it("refuses a refusal fallback on them at startup, and searching with them", () => {
        const config = llmConfigSchema.parse({
            backends: { v: { type: "vertex" } },
            roles: { reply: { backend: "v", model: "xai/grok-4", options: { refusalFallback: "other" } } },
        });
        expect(unsupportedOptions(config)).toEqual([expect.stringMatching(/^reply: refusalFallback is for Claude/)]);
        expect(searchConfigSchema.safeParse({ type: "vertex", model: "google/gemini-3-pro" }).success).toBe(false);
    });
});
