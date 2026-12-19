import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { CliAdapter } from "../src/adapters/cli.ts";
import type { ChatMessage } from "../src/adapters/types.ts";
import { currentRelationship } from "../src/body/relationships.ts";
import { loadConfig } from "../src/config.ts";
import { People } from "../src/control/people.ts";
import { MemoryControlStore } from "../src/control/state.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { CostMeter } from "../src/lib/cost.ts";
import { Rng } from "../src/lib/rng.ts";
import { DecisionTrace } from "../src/lib/trace.ts";
import { NullEmbedder } from "../src/llm/embedder.ts";
import { FakeBackend } from "../src/llm/fake.ts";
import { LlmRegistry, llmConfigSchema } from "../src/llm/registry.ts";
import { type MemoryDraft, MemoryStore, type RelationshipRow, type SavedImageDraft } from "../src/memory/store.ts";
import { Runtime } from "../src/runtime.ts";
import { Catalog } from "../src/skills/catalog.ts";
import type { SourceLearning } from "../src/skills/scene.ts";
import { origin } from "../src/skills/sessions.ts";
import { createConfigView } from "../src/web/config-view.ts";
import { isLoopback, resolveWebToken, WebServer } from "../src/web/server.ts";
import { blockedFixture, PERSONA, providerFixture, reportFixture } from "./fixtures.ts";

const TOKEN = "correct-horse-battery-staple";
const CHANNEL = "cli:group";
const CHANNEL_PATH = encodeURIComponent(CHANNEL);
const ROLES = ["gate", "reply", "technical", "vision", "extract", "consolidate"];
const EXTRACTION = JSON.stringify({ summary: "they talked about noodles", importance: 0.8, emotion: 0.2, memories: [] });

const PAGE_SOURCE = new URL("../src/web/page/", import.meta.url);
const PAGE_SOURCES = readdirSync(PAGE_SOURCE).filter((file) => file.endsWith(".tsx"));
/** The page is built once for every test here, into a directory of its own so a real build in src/web/dist is never touched. */
const BUILT_PAGE = mkdtempSync(join(tmpdir(), "akanebot-page-"));

beforeAll(async () => {
    await build({
        configFile: fileURLToPath(new URL("../src/web/vite.config.ts", import.meta.url)),
        build: { outDir: BUILT_PAGE },
        logLevel: "silent",
    });
}, 60_000);

const running: WebServer[] = [];

afterEach(async () => {
    await Promise.all(running.splice(0).map((server) => server.stop()));
});

function draft(overrides: Partial<MemoryDraft> = {}): MemoryDraft {
    return {
        scope: CHANNEL,
        kind: "fact",
        subject: "cli:alice",
        attributedTo: null,
        gist: "alice likes noodles",
        detail: "especially the spicy ones",
        importance: 0.5,
        salience: 0.5,
        confidence: 0.9,
        embedding: new Float32Array([1, 0]),
        embeddingModel: "test-model",
        sources: [{ messageId: "m1", speaker: "cli:alice" }],
        createdAt: 1000,
        ...overrides,
    };
}

async function setup(options: { people?: People; configView?: () => unknown; learning?: SourceLearning } = {}) {
    const clock = new ManualClock(1_000_000);
    const trace = new DecisionTrace(clock);
    const adapter = new CliAdapter({ clock, selfName: PERSONA.name });
    const store = new MemoryStore(":memory:");
    const llm = new LlmRegistry(
        llmConfigSchema.parse({
            backends: { fake: { type: "fake" } },
            roles: Object.fromEntries(ROLES.map((role) => [role, { backend: "fake", model: role }])),
        }),
        { fake: () => new FakeBackend(() => EXTRACTION) },
    );
    const runtime = new Runtime({
        ...(options.learning ? { learning: options.learning } : {}),
        clock,
        rng: new Rng(1),
        trace,
        llm,
        cost: new CostMeter({ clock, prices: {}, dailyBudgetUsd: 2 }),
        persona: PERSONA,
        adapters: [adapter],
        timing: { quietMs: 1000, maxWaitMs: 5000, candidateTtlMs: 60_000, windowSize: 40 },
        limits: { bucketCapacity: 10, refillPerMinute: 6, shareWindow: 20, maxShare: 0.4, minShareSample: 5 },
        control: {
            commandPrefix: "/akanebot",
            admins: [],
            groups: [{ platform: "cli", channelId: "group", disclosed: true }],
        },
        controlStore: new MemoryControlStore(),
        memoryStore: store,
        embedder: new NullEmbedder(),
        memorySettings: { segmentGapMs: 60_000, maxSegmentMessages: 60, rawRetentionMs: 86_400_000, dailyWritesPerUser: 30 },
        ...(options.people ? { people: options.people } : {}),
    });
    await runtime.start();
    const errors: string[] = [];
    const server = new WebServer({
        runtime,
        token: TOKEN,
        host: "127.0.0.1",
        port: 0,
        onError: (message) => errors.push(message),
        configView: options.configView,
        pageDirectory: pathToFileURL(`${BUILT_PAGE}/`),
    });
    running.push(server);
    const base = (await server.start()).replace(/\/$/, "");
    const call = (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
        fetch(`${base}${path}`, {
            ...init,
            headers: {
                ...(token === null ? {} : { authorization: `Bearer ${token}` }),
                ...(init.body ? { "content-type": "application/json" } : {}),
            },
        });
    const json = async (path: string, init: RequestInit = {}) => {
        const response = await call(path, init);
        expect(response.status).toBe(200);
        // biome-ignore lint/suspicious/noExplicitAny: responses are checked field by field below
        return (await response.json()) as any;
    };
    const post = (path: string, body?: unknown) => json(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { adapter, store, runtime, base, call, json, post, errors, trace, clock };
}

describe("web console access", () => {
    it("offers authenticated research conversations and audits only the session and run IDs", async () => {
        const catalog = new Catalog(":memory:", new ManualClock(100));
        const first = catalog.sessions.create(origin(CHANNEL, "cli:alice", "input"), "program", "artwork search", {
            task: "Search public artworks by keyword.",
        });
        catalog.sessions.finish(first, "completed", "Findings");
        const started = Promise.withResolvers<void>();
        const done = Promise.withResolvers<typeof reportFixture>();
        const learning: SourceLearning = {
            operators: ["cli:alice"],
            catalog,
            review: {
                install: true,
                build: async (_, signal, __, key) => {
                    if (!key) throw new Error("Missing session");
                    catalog.sessions.connect(key).event("search");
                    signal.addEventListener("abort", () => done.resolve(reportFixture));
                    started.resolve();
                    return done.promise;
                },
            },
        };
        const { runtime, call, json, post, trace } = await setup({ learning });
        const path = "/api/learning/sessions";
        expect((await call(path, {}, null)).status).toBe(401);
        expect((await call(path, { method: "POST" }, null)).status).toBe(401);
        const { sessions } = await json(path);
        const { id, run } = sessions[0];
        expect(sessions[0]).toMatchObject({ topic: "artwork search", state: "completed" });
        expect(sessions[0]).not.toHaveProperty("owner");
        const change = (body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
        expect((await change({ id, run, action: "resume", text: "Focus on tags\nand ratings" })).status).toBe(400);
        await post(path, { id, run, action: "resume", text: "Focus on tags" });
        await started.promise;
        expect((await change({ id, run, action: "stop" })).status).toBe(409);
        await post(path, { id, run: 2, action: "guide", text: "Try Playwright" });
        const updated = (await json(path)).sessions[0];
        expect(updated.state).toBe("running");
        expect(updated.entries.at(-1)).toMatchObject({ kind: "guide", text: "Try Playwright" });
        await post(path, { id, run: 2, action: "stop" });
        await runtime.whenIdle();
        expect((await json(path)).sessions[0].state).toBe("stopped");
        expect(JSON.stringify(trace.ofKind("control.web"))).not.toMatch(/Playwright|tags|artwork/);
        expect(trace.ofKind("control.web")).toHaveLength(3);
        catalog.close();
    });
    it("manages remembered notes without overwriting stale edits or changing other research entries", async () => {
        const catalog = new Catalog(":memory:", new ManualClock(100));
        const { id, run } = catalog.sessions.create(origin(CHANNEL, "cli:alice", "input"), "program", "artwork search");
        catalog.sessions.finish({ id, run }, "completed", "Findings");
        const learning: SourceLearning = { operators: ["cli:alice"], catalog, review: { install: true, build: async () => reportFixture } };
        const { call, json, post, trace } = await setup({ learning });
        const path = "/api/learning/sessions";
        const notes = async () => (await json(path)).sessions[0].notes;
        await post(path, { id, run, action: "remember", text: "Prefer tags" });
        const [{ seq }] = await notes();
        const update = (previous: string, text: string | null, target = seq) =>
            call(`${path}/notes`, { method: "PUT", body: JSON.stringify({ id, run, seq: target, previous, text }) });
        expect((await call(`${path}/notes`, { method: "PUT" }, null)).status).toBe(401);
        expect((await update("", null, 1)).status).toBe(409);
        expect((await update("Prefer tags", "two\nlines")).status).toBe(400);
        expect((await update("Prefer tags", "Prefer keywords")).ok).toBe(true);
        expect((await update("Prefer tags", null)).status).toBe(409);
        expect(await notes()).toEqual([{ seq, text: "Prefer keywords" }]);
        expect((await update("Prefer keywords", null)).ok).toBe(true);
        expect(await notes()).toEqual([]);
        const added = catalog.sessions.add({ id, run }, "guide", "Try another source");
        expect(added?.entries.at(-1)?.seq).toBeGreaterThan(seq);
        const next = catalog.sessions.create(origin(CHANNEL, "cli:alice", "next"), "program", "artwork search");
        expect(next.entries.some((e) => e.kind === "remember")).toBe(false);
        expect(trace.ofKind("control.web")).toHaveLength(3);
        expect(JSON.stringify(trace.ofKind("control.web"))).not.toContain("Prefer");
        catalog.close();
    });
    it("takes a key for a program's research, never sends it back, and audits only the session ID", async () => {
        const catalog = new Catalog(":memory:", new ManualClock(100));
        const program = catalog.sessions.create(origin(CHANNEL, "cli:alice", "a"), "program", "pixiv search", { task: "Search Pixiv." });
        catalog.storeSkill(program, { ...blockedFixture, keys: [{ name: "PIXIV_API_KEY", purpose: "The operator's own API" }] });
        catalog.sessions.finish(program, "completed", "Findings");
        const change = catalog.sessions.create(origin(CHANNEL, "cli:alice", "b"), "change", "a change", { task: "Change something." });
        const learning: SourceLearning = { operators: ["cli:alice"], catalog, review: { install: true, build: async () => reportFixture } };
        const { call, json, trace } = await setup({ learning });
        const path = "/api/learning/sessions/keys";
        const put = (target: string, body: unknown) => json(target, { method: "PUT", body: JSON.stringify(body) });
        const send = (body: unknown) => call(path, { method: "PUT", body: JSON.stringify(body) });
        const keysOf = async (id: number) =>
            (await json("/api/learning/sessions")).sessions.find((s: { id: number }) => s.id === id)?.keys as unknown[];
        expect((await call(path, { method: "PUT", body: JSON.stringify({ id: program.id, name: "PIXIV_API_KEY", value: "x" }) }, null)).status).toBe(
            401,
        );
        expect(await keysOf(program.id)).toEqual([{ name: "PIXIV_API_KEY", purpose: "The operator's own API", set: false }]);
        for (const bad of [
            { id: program.id, name: "PATH", value: "pk-live-123456789" },
            { id: program.id, name: "PIXIV_API_KEY", value: "short" },
            { id: program.id, name: "PIXIV_API_KEY", value: "has spaces in it" },
        ]) {
            const response = await send(bad);
            expect(response.status).toBe(400);
            expect(await response.text()).not.toContain("pk-live");
        }
        expect((await send({ id: change.id, name: "SOME_KEY", value: "pk-live-123456789" })).status).toBe(409);
        await put(path, { id: program.id, name: "PIXIV_API_KEY", value: "pk-live-123456789" });
        expect(await keysOf(program.id)).toEqual([{ name: "PIXIV_API_KEY", purpose: "The operator's own API", set: true }]);
        expect(JSON.stringify(await json("/api/learning/sessions"))).not.toContain("pk-live");
        expect(JSON.stringify(await json("/api/learning"))).not.toContain("pk-live");
        expect(catalog.sessions.keys(program.id)).toEqual(Object.fromEntries([["PIXIV_API_KEY", "pk-live-123456789"]]));
        await put(path, { id: program.id, name: "PIXIV_API_KEY", value: null });
        expect(catalog.sessions.keys(program.id)).toEqual({});
        expect((await send({ id: program.id, name: "PIXIV_API_KEY", value: null })).status).toBe(409);
        expect(trace.ofKind("control.web").map((e) => e.detail)).toEqual([
            { action: "research_key_set", id: program.id },
            { action: "research_key_remove", id: program.id },
        ]);
        expect(JSON.stringify(trace.all())).not.toContain("pk-live");
        catalog.close();
    });
    it("approves only verified skill versions, checks the revision and audits each operator decision", async () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const session = catalog.sessions.create(origin(CHANNEL, "cli:alice", "m1"), "program", "video info", { task: "Read a video's title." });
        const id = catalog.storeSkill(session, reportFixture);
        const failed = catalog.storeSkill(session, {
            ...reportFixture,
            checks: [{ ...reportFixture.checks[0], passed: false }] as typeof reportFixture.checks,
        });
        const review: NonNullable<SourceLearning["review"]> = { install: true, run: async () => ({ text: "", images: [] }) };
        const { call, trace, json } = await setup({ learning: { catalog, review, operators: ["cli:alice"] } });
        const path = "/api/learning/skills";
        const skill = async (wanted = id) => (await json("/api/learning")).review.skills.find((item: { id: number }) => item.id === wanted);
        const { revision } = await skill();
        const send = (action: string, version: string, extra = {}) =>
            call(path, { method: "POST", body: JSON.stringify({ action, revision: version, id, ...extra }) });
        expect((await call(path, { method: "POST" }, null)).status).toBe(401);
        expect((await send("approve", revision, { script: "echo hi" })).status).toBe(400);
        review.install = false;
        expect((await send("approve", revision)).status).toBe(409);
        review.install = true;
        expect((await send("approve", revision)).status).toBe(200);
        expect(await skill()).toMatchObject({ state: "active", verified: true });
        expect(JSON.stringify(await skill())).not.toMatch(/cli:alice|requester|"source"/);
        expect((await send("approve", (await skill()).revision)).status).toBe(409);
        expect((await send("revoke", (await skill()).revision)).status).toBe(200);
        expect(catalog.activeSkills()).toEqual([]);
        expect((await send("approve", (await skill()).revision)).status).toBe(200);
        const unverified = await skill(failed);
        const approveFailed = await call(path, {
            method: "POST",
            body: JSON.stringify({ action: "approve", revision: unverified.revision, id: failed }),
        });
        expect(approveFailed.status).toBe(409);
        expect(trace.ofKind("control.web").map((e) => e.detail)).toEqual(
            ["approve", "revoke", "approve"].map((action) => ({ action: `skill_${action}`, id })),
        );
        catalog.close();
    });
    it("deploys a change only with the token and says why one couldn't start", async () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const { call, json } = await setup({ learning: { catalog, review: { install: true }, operators: ["cli:alice"] } });
        const path = "/api/learning/changes/deploy";
        const body = JSON.stringify({ id: 1, revision: "a".repeat(64) });
        expect((await call(path, { method: "POST", body }, null)).status).toBe(401);
        expect((await call(path, { method: "POST", body: JSON.stringify({ id: 1, revision: "a".repeat(64), force: true }) })).status).toBe(400);
        const refused = await call(path, { method: "POST", body });
        expect(refused.status).toBe(409);
        expect(((await refused.json()) as { error: string }).error).toContain("can't be deployed");
        expect((await json("/api/learning")).review).toMatchObject({ canDeploy: false, deploy: null });
        catalog.close();
    });
    it("shows the latest learning decision per message with only safe fields and keeps the full timeline in Why", async () => {
        const { call, json, trace } = await setup();
        const path = "/api/learning/events";
        expect((await call(path, {}, null)).status).toBe(401);
        const fields = { channel: CHANNEL, messageId: "m1" };
        trace.record("learning.checking", fields);
        trace.record("learning.intent", { ...fields, detail: { request: "none", skill: "none", subject: "hidden topic" } });
        trace.record("learning.skipped", { ...fields, detail: { reason: "not_recognized", text: "private line" } });
        trace.record("learning.requested", { channel: CHANNEL, messageId: "m2", detail: { skill: "program", subject: "hidden topic" } });
        trace.record("body.back");
        const { events } = await json(path);
        expect(events).toMatchObject([
            { kind: "learning.requested", messageId: "m2", detail: { skill: "program" } },
            { kind: "learning.skipped", messageId: "m1", detail: { reason: "not_recognized" } },
        ]);
        expect(JSON.stringify(events)).not.toMatch(/private line|hidden topic/);
        expect((await json("/api/messages/m1/decisions")).decisions).toHaveLength(3);
        expect((await json("/api/trace?kind=learning.skipped")).events[0].detail).toEqual({ reason: "not_recognized" });
    });
    it("protects the learning worker status and keeps simulated runtimes off the production socket", async () => {
        const { call, json } = await setup();
        const path = "/api/learning/worker";
        expect((await call(path, {}, null)).status).toBe(401);
        expect((await call(path, { method: "POST" })).status).toBe(405);
        expect(await json(path)).toEqual({ state: "unavailable" });
    });
    it("authorizes only reviewed transitions and audits IDs without provider content", async () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const id = catalog.stageProvider(providerFixture);
        const learning: SourceLearning = { operators: ["cli:a"], catalog, review: { install: true, upload: async () => undefined } };
        const { call, json, post, trace } = await setup({ learning });
        const path = "/api/learning";
        const change = (action: string, extra = {}) => call(path, { method: "POST", body: JSON.stringify({ action, id, ...extra }) });
        expect((await call(path, {}, null)).status).toBe(401);
        expect((await call(path, { method: "POST" }, null)).status).toBe(401);
        expect((await change("allow")).status).toBe(409);
        expect((await change("install", { endpoint: "https://invalid.example" })).status).toBe(400);
        await post(path, { id, action: "install" });
        expect((await json(path)).review.providers[0].state).toBe("installed");
        await post(path, { id, action: "allow" });
        expect(catalog.selected()?.id).toBe(id);
        await post(path, { id, action: "revoke" });
        expect(catalog.selected()).toBeUndefined();
        expect(trace.ofKind("control.web").map((e) => e.detail)).toEqual(
            ["install", "allow", "revoke"].map((action) => ({ id, action: `learning_${action}` })),
        );
        learning.review = { install: false };
        expect((await change("allow")).status).toBe(409);
        catalog.close();
    });
    it("refuses every API route without the right token", async () => {
        const { call } = await setup();
        expect((await call("/api/status", {}, null)).status).toBe(401);
        expect((await call("/api/memories", {}, "wrong")).status).toBe(401);
        expect((await call("/api/control/kill", { method: "POST" }, null)).status).toBe(401);
    });

    it("serves the page without a token, but with a strict content policy", async () => {
        const { base } = await setup();
        const page = await fetch(`${base}/`);
        expect(page.status).toBe(200);
        const policy = page.headers.get("content-security-policy") ?? "";
        expect(policy).toContain("default-src 'none'");
        expect(policy).toContain("script-src 'self'");
        expect(policy).not.toContain("unsafe-inline");
    });

    it("serves everything the built page asks for, and nothing inline", async () => {
        const { base } = await setup();
        const page = await (await fetch(`${base}/`)).text();
        const linked = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1] ?? "");
        expect(linked.some((path) => path.endsWith(".js"))).toBe(true);
        for (const path of linked) expect((await fetch(`${base}${path}`)).status, path).toBe(200);
        expect(page).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
        expect(page).not.toMatch(/<style|\sstyle=/);
    });

    it("serves only the known files", async () => {
        const { base } = await setup();
        expect((await fetch(`${base}/server.ts`)).status).toBe(404);
        expect((await fetch(`${base}/..%2fserver.ts`)).status).toBe(404);
        expect((await fetch(`${base}/app.tsx`)).status).toBe(404);
        expect((await fetch(`${base}/page/app.tsx`)).status).toBe(404);
    });

    it("never builds markup from strings in the browser", () => {
        expect(PAGE_SOURCES).toContain("app.tsx");
        for (const source of PAGE_SOURCES) {
            expect(readFileSync(new URL(source, PAGE_SOURCE), "utf8"), source).not.toMatch(
                /innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML/,
            );
        }
    });

    it("makes up a token when none is set, and rejects a weak one", () => {
        expect(resolveWebToken(undefined).generated).toBe(true);
        expect(resolveWebToken(undefined).token.length).toBeGreaterThanOrEqual(32);
        expect(resolveWebToken(TOKEN)).toEqual({ token: TOKEN, generated: false });
        expect(() => resolveWebToken("short")).toThrow(/at least/);
    });

    it("knows which hosts stay on this machine", () => {
        expect(isLoopback("127.0.0.1")).toBe(true);
        expect(isLoopback("localhost")).toBe(true);
        expect(isLoopback("0.0.0.0")).toBe(false);
    });

    it("reports bad input without treating it as a server fault", async () => {
        const { call, errors } = await setup();
        expect((await call(`/api/conversations/${CHANNEL_PATH}/mute`, { method: "POST", body: "{not json" })).status).toBe(400);
        expect((await call(`/api/conversations/${CHANNEL_PATH}/mute`, { method: "POST", body: JSON.stringify({ minutes: -1 }) })).status).toBe(400);
        expect((await call("/api/conversations/%E0%A4%A")).status).toBe(400);
        expect(errors).toEqual([]);
    });
});

describe("web console conversations", () => {
    it("lists allowed channels even before anyone has spoken", async () => {
        const { json } = await setup();
        const { conversations } = await json("/api/conversations");
        expect(conversations).toHaveLength(1);
        expect(conversations[0]).toMatchObject({ key: CHANNEL, unread: 0 });
        expect(conversations[0].lastMessage).toBeUndefined();
    });

    it("shows the live window and what is unread", async () => {
        const { adapter, json } = await setup();
        adapter.say("alice", "<img src=x onerror=alert(1)>");
        const detail = await json(`/api/conversations/${CHANNEL_PATH}`);
        expect(detail.unread).toBe(1);
        expect(detail.firstNewIndex).toBe(0);
        expect(detail.messages[0]).toMatchObject({ senderName: "alice", senderKey: "cli:alice", text: "<img src=x onerror=alert(1)>" });
    });

    it("won't touch a channel outside the allowlist", async () => {
        const { call } = await setup();
        expect((await call("/api/conversations/discord%3A999")).status).toBe(404);
        expect((await call("/api/conversations/discord%3A999/mute", { method: "POST", body: JSON.stringify({ minutes: 5 }) })).status).toBe(404);
    });

    it("mutes and unmutes", async () => {
        const { json, post } = await setup();
        await post(`/api/conversations/${CHANNEL_PATH}/mute`, { minutes: 30 });
        expect((await json(`/api/conversations/${CHANNEL_PATH}`)).mutedUntil).toBe(1_000_000 + 30 * 60_000);
        await post(`/api/conversations/${CHANNEL_PATH}/unmute`);
        expect((await json(`/api/conversations/${CHANNEL_PATH}`)).mutedUntil).toBeUndefined();
    });

    it("lets go of unread messages without removing them", async () => {
        const { adapter, json, post } = await setup();
        adapter.say("alice", "anyone here");
        await post(`/api/conversations/${CHANNEL_PATH}/read`);
        const detail = await json(`/api/conversations/${CHANNEL_PATH}`);
        expect(detail.unread).toBe(0);
        expect(detail.messages).toHaveLength(1);
    });

    it("shows what a message is replying to", async () => {
        const { adapter, json } = await setup();
        adapter.say("bob", "hi");
        adapter.say("alice", "没", "group", { messageId: "old", by: "bob", byUser: "cli:bob", text: "吃了吗", isSelf: false });
        const { messages } = await json(`/api/conversations/${CHANNEL_PATH}`);
        expect(messages[0].isReply).toBe(false);
        expect(messages[1]).toMatchObject({ isReply: true, quoted: { senderName: "bob", text: "吃了吗" } });
    });

    it("drops a forgotten person's words from replies quoting them, in the window and after a restart", async () => {
        const { adapter, store, runtime, json } = await setup();
        const quote = { messageId: "old", by: "bob", byUser: "cli:bob", text: "my secret", isSelf: false };
        const id = adapter.say("alice", "没", "group", quote);
        store.markAttended(CHANNEL, [id]);
        await json(`/api/people/${encodeURIComponent("cli:bob")}`, { method: "DELETE" });
        expect(runtime.conversation(CHANNEL)?.messages[0]).toMatchObject({ isReply: true, quoted: undefined, text: "没" });
        const restored = store.recentAttended(CHANNEL, 10);
        expect(restored.map((message) => message.text)).toEqual(["没"]);
        expect(JSON.stringify(restored)).not.toContain("my secret");
    });

    it("never shows the words of someone who has opted out, even quoted", async () => {
        const { adapter, runtime } = await setup();
        adapter.say("bob", "/akanebot opt-out");
        adapter.say("alice", "没", "group", { messageId: "old", by: "bob", byUser: "cli:bob", text: "my secret", isSelf: false });
        const last = runtime.conversation(CHANNEL)?.messages.at(-1);
        expect(last).toMatchObject({ text: "没", isReply: true, quoted: undefined });
    });

    it("stores a quote so it can be restored after a restart", async () => {
        const { adapter, store } = await setup();
        const quote = { messageId: "old", by: "bob", byUser: "cli:bob", text: "吃了吗", isSelf: false };
        const id = adapter.say("alice", "没", "group", quote);
        store.markAttended(CHANNEL, [id]);
        expect(store.recentAttended(CHANNEL, 10)[0]).toMatchObject({ replyTo: quote, replyToMessageId: "old" });
    });

    it("digests what she has read into memories on request", async () => {
        const { adapter, runtime, json, post } = await setup();
        const id = adapter.say("alice", "noodles are great");
        const [message] = runtime.conversation(CHANNEL)?.messages ?? [];
        expect(message?.messageId).toBe(id);
        runtime.memory.store.markAttended(CHANNEL, [id]);
        expect((await json(`/api/conversations/${CHANNEL_PATH}`)).undigested).toBe(1);
        expect(await post(`/api/conversations/${CHANNEL_PATH}/digest`)).toEqual({ undigested: 0 });
        expect((await json("/api/memories")).memories[0].gist).toBe("they talked about noodles");
    });

    /** Logged as hers before the channel is live, so it comes back as part of the restored window. */
    function logOwn(store: MemoryStore, messageId: string, text: string): void {
        store.logMessage(
            {
                platform: "cli",
                channelId: "group",
                messageId,
                sender: { id: "self", displayName: PERSONA.name, isBot: false },
                text,
                sentAt: 999_000,
                mentionsSelf: false,
                repliesToSelf: false,
                isBacklog: false,
                isSelf: true,
            },
            "cli:self",
            true,
        );
    }

    it("recalls her own message on the platform, and takes it out of the log and what she can see", async () => {
        const { adapter, store, runtime, json, post, trace } = await setup();
        logOwn(store, "own1", "oops wrong chat");
        adapter.say("bob", "lol", "group", { messageId: "own1", by: PERSONA.name, byUser: "cli:self", text: "oops wrong chat", isSelf: true });
        await post(`/api/conversations/${CHANNEL_PATH}/messages/own1/recall`);
        expect(adapter.unsent).toEqual([{ channelId: "group", messageId: "own1" }]);
        expect(JSON.stringify(runtime.conversation(CHANNEL))).not.toContain("oops wrong chat");
        expect(JSON.stringify(await json("/api/history"))).not.toContain("oops wrong chat");
        expect(trace.ofKind("control.web").at(-1)).toMatchObject({ channel: CHANNEL, messageId: "own1", detail: { action: "recall_message" } });
    });

    it("recalls only her own messages that are in view", async () => {
        const { adapter, call } = await setup();
        const id = adapter.say("alice", "mine, not hers");
        expect((await call(`/api/conversations/${CHANNEL_PATH}/messages/${encodeURIComponent(id)}/recall`, { method: "POST" })).status).toBe(404);
        expect((await call(`/api/conversations/${CHANNEL_PATH}/messages/nope/recall`, { method: "POST" })).status).toBe(404);
        expect(adapter.unsent).toEqual([]);
    });

    it("scrolls back through the log before her context, keeping what was loaded as the window moves on", async () => {
        const { adapter, store, json } = await setup();
        const first = adapter.say("alice", "long ago");
        const second = adapter.say("bob", "a bit later");
        store.markAttended(CHANNEL, [first, second]);
        await json(`/api/conversations/${CHANNEL_PATH}/clear`, { method: "POST" });
        adapter.say("alice", "now");
        const closed = await json(`/api/conversations/${CHANNEL_PATH}`);
        expect(closed).toMatchObject({ earlier: [], moreEarlier: true });
        const page = await json(`/api/conversations/${CHANNEL_PATH}?earlier=1`);
        expect(page.earlier.map((message: { text: string }) => message.text)).toEqual(["a bit later"]);
        expect(page.moreEarlier).toBe(true);
        const since = page.earlier[0].sentAt;
        const all = await json(`/api/conversations/${CHANNEL_PATH}?since=${since}&earlier=50`);
        expect(all.earlier.map((message: { text: string }) => message.text)).toEqual(["long ago", "a bit later"]);
        expect(all.moreEarlier).toBe(false);
        expect(all.messages.map((message: { text: string }) => message.text)).toEqual(["now"]);
    });

    it("keeps the message and says why when the platform won't take it back", async () => {
        const { adapter, store, runtime, call, errors } = await setup();
        logOwn(store, "own1", "too late now");
        adapter.unsend = async () => {
            throw new Error("OneBot call failed: timeout");
        };
        const response = await call(`/api/conversations/${CHANNEL_PATH}/messages/own1/recall`, { method: "POST" });
        expect(response.status).toBe(502);
        expect(((await response.json()) as { error: string }).error).toContain("timeout");
        expect(runtime.conversation(CHANNEL)?.messages.map((message) => message.text)).toEqual(["too late now"]);
        expect(errors).toEqual([]);
    });

    it("clears her context for good, keeping the log and what's still to be digested", async () => {
        const { adapter, store, runtime, json, post, trace } = await setup();
        const read = adapter.say("alice", "remember this");
        store.markAttended(CHANNEL, [read]);
        adapter.say("bob", "and this, unread");
        await post(`/api/conversations/${CHANNEL_PATH}/clear`);
        const detail = await json(`/api/conversations/${CHANNEL_PATH}`);
        expect(detail).toMatchObject({ messages: [], unread: 0, undigested: 1 });
        expect(store.recentVisible(CHANNEL, 40)).toEqual([]);
        expect((await json("/api/history")).total).toBe(2);
        expect(trace.ofKind("control.web").at(-1)).toMatchObject({ channel: CHANNEL, detail: { action: "clear_context" } });
        adapter.say("alice", "fresh start");
        expect(runtime.conversation(CHANNEL)?.messages.map((message) => message.text)).toEqual(["fresh start"]);
    });

    it("stops and resumes everywhere, and survives in the status", async () => {
        const { json, post, runtime } = await setup();
        await post("/api/control/kill");
        expect(await json("/api/status")).toMatchObject({ killed: true, body: "away", awayReasons: ["kill"] });
        await post("/api/control/resume");
        expect(runtime.status()).toMatchObject({ killed: false, awayReasons: [] });
    });

    it("shows decisions about a message, and recent alerts", async () => {
        const { adapter, json, trace } = await setup();
        const id = adapter.say("alice", "hello");
        trace.record("alert", { detail: { reason: "something_broke" } });
        const { decisions } = await json(`/api/messages/${id}/decisions`);
        expect(decisions.map((event: { kind: string }) => event.kind)).toContain("message.observed");
        expect((await json("/api/status")).alerts[0].detail.reason).toBe("something_broke");
    });
});

describe("web console memories", () => {
    it("filters, searches and pages", async () => {
        const { store, json } = await setup();
        store.addMemory(draft());
        store.addMemory(draft({ kind: "claim", gist: "bob says 100% of cats are evil", createdAt: 2000 }));
        const archived = store.addMemory(draft({ gist: "old news", createdAt: 3000 }));
        store.setStatus(archived, "archived");

        expect((await json("/api/memories")).total).toBe(3);
        expect((await json("/api/memories?state=active")).total).toBe(2);
        expect((await json("/api/memories?state=archived")).memories[0].gist).toBe("old news");
        expect((await json("/api/memories?kind=claim")).total).toBe(1);
        expect((await json("/api/memories?q=spicy")).total).toBe(3);
        expect((await json(`/api/memories?q=${encodeURIComponent("100%")}`)).total).toBe(1);
        expect((await json(`/api/memories?q=${encodeURIComponent("%")}`)).total).toBe(1);
        const page = await json("/api/memories?limit=1&offset=1");
        expect(page.total).toBe(3);
        expect(page.memories).toHaveLength(1);
        expect(page.memories[0].createdAt).toBe(2000);
    });

    it("never sends embeddings to the browser", async () => {
        const { store, json } = await setup();
        const id = store.addMemory(draft());
        const memory = await json(`/api/memories/${id}`);
        expect(memory.embedding).toBeUndefined();
        expect(memory.indexed).toBe(true);
    });

    it("shows where a memory came from, even after the message has expired", async () => {
        const { adapter, store, json } = await setup();
        const message = adapter.say("alice", "i love noodles");
        const id = store.addMemory(
            draft({
                sources: [
                    { messageId: message, speaker: "cli:alice" },
                    { messageId: "gone", speaker: "cli:alice" },
                ],
            }),
        );
        const { sources } = await json(`/api/memories/${id}`);
        expect(sources.find((source: { messageId: string }) => source.messageId === message)).toMatchObject({
            displayName: "alice",
            text: "i love noodles",
        });
        expect(sources.find((source: { messageId: string }) => source.messageId === "gone")).toMatchObject({ text: null, sentAt: null });
    });

    it("edits text and importance, but leaves confidence and provenance alone", async () => {
        const { store, json } = await setup();
        const id = store.addMemory(draft());
        await json(`/api/memories/${id}`, { method: "PATCH", body: JSON.stringify({ gist: "alice hates noodles", detail: "", importance: 0.9 }) });
        expect(store.get(id)).toMatchObject({
            gist: "alice hates noodles",
            detail: "",
            importance: 0.9,
            confidence: 0.9,
            subject: "cli:alice",
            kind: "fact",
        });
        expect(store.get(id)?.embedding).toBeUndefined();
    });

    it("keeps the search index when only the importance changes", async () => {
        const { store, json } = await setup();
        const original = draft();
        const id = store.addMemory(original);
        await json(`/api/memories/${id}`, {
            method: "PATCH",
            body: JSON.stringify({ gist: original.gist, detail: original.detail, importance: 0.2 }),
        });
        expect(store.get(id)?.importance).toBe(0.2);
        expect(store.get(id)?.embedding).toBeDefined();
    });

    it("rejects an edit that would blank a memory or set extra fields", async () => {
        const { store, call } = await setup();
        const id = store.addMemory(draft());
        const patch = (body: unknown) => call(`/api/memories/${id}`, { method: "PATCH", body: JSON.stringify(body) });
        expect((await patch({ gist: "   ", detail: "", importance: 0.5 })).status).toBe(400);
        expect((await patch({ gist: "x", detail: "", importance: 2 })).status).toBe(400);
        expect((await patch({ gist: "x", detail: "", importance: 0.5, confidence: 1 })).status).toBe(400);
        expect(store.get(id)?.gist).toBe("alice likes noodles");
    });

    it("archives, restores and deletes", async () => {
        const { store, json, post, call } = await setup();
        const id = store.addMemory(draft());
        const newer = store.addMemory(draft({ gist: "newer" }));
        await post(`/api/memories/${id}/archive`);
        expect(store.get(id)?.status).toBe("archived");
        store.supersede(id, newer);
        expect((await json("/api/memories?state=replaced")).total).toBe(1);
        await post(`/api/memories/${id}/restore`);
        expect(store.get(id)).toMatchObject({ status: "active", supersededBy: null });
        await json(`/api/memories/${id}`, { method: "DELETE" });
        expect(store.get(id)).toBeUndefined();
        expect((await call(`/api/memories/${id}`)).status).toBe(404);
    });

    it("changes a memory's reach, but can't release one that must stay in its group", async () => {
        const { store, post, call, json } = await setup();
        const fact = store.addMemory(draft());
        const episode = store.addMemory(draft({ kind: "episode", subject: null }));
        await post(`/api/memories/${fact}/reach`, { reach: "shared" });
        expect(store.get(fact)?.reach).toBe("shared");
        expect((await json("/api/memories?reach=shared")).total).toBe(1);
        const refused = await call(`/api/memories/${episode}/reach`, { method: "POST", body: JSON.stringify({ reach: "shared" }) });
        expect(refused.status).toBe(400);
        expect(store.get(episode)?.reach).toBe("group");
    });

    it("leaves an audit record of changes, without the memory's text", async () => {
        const { store, json, post, trace } = await setup();
        const id = store.addMemory(draft());
        await post(`/api/memories/${id}/archive`);
        await json(`/api/memories/${id}`, { method: "DELETE" });
        const actions = trace.ofKind("control.web").map((event) => event.detail);
        expect(actions).toEqual([
            { action: "archive_memory", memory: id },
            { action: "delete_memory", memory: id },
        ]);
        expect(JSON.stringify(actions)).not.toContain("noodles");
    });

    it("forgets a person from memory and from the live window", async () => {
        const { adapter, store, runtime, json } = await setup();
        adapter.say("alice", "secret");
        adapter.say("bob", "hi");
        store.addMemory(draft());
        const key = encodeURIComponent("cli:alice");
        expect(await json(`/api/people/${key}`)).toMatchObject({ displayName: "alice", memories: 1, messages: 1 });
        expect(await json(`/api/people/${key}`, { method: "DELETE" })).toEqual({ forgotten: 1 });
        expect(store.all()).toEqual([]);
        expect(runtime.conversation(CHANNEL)?.messages.map((message) => message.senderName)).toEqual(["bob"]);
    });

    it("refuses to forget the persona herself", async () => {
        const { call } = await setup();
        expect((await call(`/api/people/${encodeURIComponent("cli:self")}`, { method: "DELETE" })).status).toBe(400);
    });
});

const ALICE_KEY = encodeURIComponent("cli:alice");
const ALICE_ACCOUNTS = new People([
    { name: "Alice", ids: ["cli:alice", "discord:42"], note: "from the old server", aliases: ["Ally"], timezone: "Asia/Tokyo" },
]);

function relationshipRow(overrides: Partial<RelationshipRow> = {}): RelationshipRow {
    return {
        channel: CHANNEL,
        userKey: "cli:alice",
        familiarity: 0.5,
        affinity: 0.4,
        updatedAt: 1_000_000,
        gainDay: 11,
        dayGain: 0.02,
        ...overrides,
    };
}

describe("web console people", () => {
    it("lists a person once across linked accounts, with their standing", async () => {
        const { adapter, store, json } = await setup({ people: ALICE_ACCOUNTS });
        adapter.say("alice", "hi");
        adapter.say("bob", "hello");
        store.saveRelationship(relationshipRow({ channel: "discord:9", userKey: "discord:42", familiarity: 0.7 }));
        const { people } = await json("/api/people");
        expect(people.map((person: { name: string }) => person.name).sort()).toEqual(["Alice", "bob"]);
        const alice = people.find((person: { name: string }) => person.name === "Alice");
        expect(alice).toMatchObject({
            key: "cli:alice",
            accounts: ["cli:alice", "discord:42"],
            note: "from the old server",
            aliases: ["Ally"],
            timezone: "Asia/Tokyo",
            messages: 1,
            optedOut: false,
            standing: { familiarity: 0.7, affinity: 0.4 },
        });
        expect(alice.groups).toHaveLength(1);
        expect(people.find((person: { name: string }) => person.name === "bob").aliases).toEqual([]);
    });

    const logged = (messageId: string, channelId: string, displayName: string, accountName?: string): ChatMessage => ({
        platform: "cli",
        channelId,
        messageId,
        sender: { id: "bob", displayName, ...(accountName ? { accountName } : {}), isBot: false },
        text: "hi",
        sentAt: Number(messageId),
        mentionsSelf: false,
        repliesToSelf: false,
        isSelf: false,
        isBacklog: false,
    });

    it("names someone by their account, and lists what each group calls them", async () => {
        const { store, json } = await setup();
        store.logMessage(logged("1", "group", "小明", "bob"), "cli:bob", false);
        store.logMessage(logged("2", "other", "ming", "bob"), "cli:bob", false);
        store.logMessage(logged("3", "third", "ming", "bob"), "cli:bob", false);
        const { people } = await json("/api/people");
        expect(people).toHaveLength(1);
        expect(people[0].name).toBe("bob");
        expect(people[0].groupNames).toEqual([
            { name: "ming", groups: ["cli:third", "cli:other"] },
            { name: "小明", groups: [expect.any(String)] },
        ]);
    });

    it("falls back to the last name used when the log predates account names", async () => {
        const { store, json } = await setup();
        store.logMessage(logged("1", "group", "old"), "cli:bob", false);
        store.logMessage(logged("2", "other", "new"), "cli:bob", false);
        const { people } = await json("/api/people");
        expect(people[0].name).toBe("new");
    });

    it("includes someone the config declares before they have said anything", async () => {
        const { json } = await setup({ people: ALICE_ACCOUNTS });
        const { people } = await json("/api/people");
        expect(people).toHaveLength(1);
        expect(people[0]).toMatchObject({ name: "Alice", messages: 0 });
        expect(people[0]).not.toHaveProperty("standing");
        expect(people[0]).not.toHaveProperty("lastSeen");
    });

    it("makes a correction stick across all of someone's rows, even lowering familiarity", async () => {
        const { store, json, clock, trace } = await setup({ people: ALICE_ACCOUNTS });
        store.saveRelationship(relationshipRow({ familiarity: 0.3 }));
        store.saveRelationship(relationshipRow({ channel: "discord:9", userKey: "discord:42", familiarity: 0.8 }));
        await json(`/api/people/${ALICE_KEY}/relationship`, { method: "PATCH", body: JSON.stringify({ familiarity: 0.1, affinity: -0.5 }) });
        expect(currentRelationship(store, "discord:42", clock.now(), ALICE_ACCOUNTS)).toEqual({ familiarity: 0.1, affinity: -0.5 });
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({
            action: "correct_relationship",
            user: "cli:alice",
            familiarity: 0.1,
            affinity: -0.5,
        });
    });

    it("keeps the faded affinity when only familiarity is corrected, and the newest day's gain", async () => {
        const { store, json, clock } = await setup({ people: ALICE_ACCOUNTS });
        await clock.advance(30 * 86_400_000);
        store.saveRelationship(relationshipRow({ updatedAt: 1_000_000, gainDay: 3, dayGain: 0.09 }));
        store.saveRelationship(relationshipRow({ channel: "discord:9", userKey: "discord:42", updatedAt: 500_000, gainDay: 1, dayGain: 0.01 }));
        const faded = currentRelationship(store, "cli:alice", clock.now(), ALICE_ACCOUNTS).affinity;
        await json(`/api/people/${ALICE_KEY}/relationship`, { method: "PATCH", body: JSON.stringify({ familiarity: 0.2 }) });
        expect(currentRelationship(store, "cli:alice", clock.now(), ALICE_ACCOUNTS).affinity).toBeCloseTo(faded);
        expect(store.relationshipsOf(["cli:alice", "discord:42"]).map((row) => [row.gainDay, row.dayGain])).toEqual([
            [3, 0.09],
            [3, 0.09],
        ]);
    });

    it("won't invent feelings for someone she has none about", async () => {
        const { call } = await setup({ people: ALICE_ACCOUNTS });
        const response = await call(`/api/people/${ALICE_KEY}/relationship`, { method: "PATCH", body: JSON.stringify({ affinity: 0.5 }) });
        expect(response.status).toBe(404);
    });

    it("rejects out-of-range and empty corrections", async () => {
        const { store, call, errors } = await setup();
        store.saveRelationship(relationshipRow());
        for (const body of [{ affinity: 2 }, { familiarity: -0.1 }, {}, { familiarity: 0.5, extra: 1 }]) {
            expect((await call(`/api/people/${ALICE_KEY}/relationship`, { method: "PATCH", body: JSON.stringify(body) })).status).toBe(400);
        }
        expect(errors).toEqual([]);
    });

    it("resets a relationship on every account but keeps memories", async () => {
        const { store, json, trace } = await setup({ people: ALICE_ACCOUNTS });
        store.saveRelationship(relationshipRow());
        store.saveRelationship(relationshipRow({ channel: "discord:9", userKey: "discord:42" }));
        store.addMemory(draft());
        await json(`/api/people/${ALICE_KEY}/relationship`, { method: "DELETE" });
        expect(store.relationshipsOf(["cli:alice", "discord:42"])).toEqual([]);
        expect(store.all()).toHaveLength(1);
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "reset_relationship", user: "cli:alice" });
    });

    it("opts someone out: their data and window go, and later messages aren't read", async () => {
        const { adapter, store, runtime, json, post, trace } = await setup({ people: ALICE_ACCOUNTS });
        adapter.say("alice", "secret");
        adapter.say("bob", "hi");
        store.addMemory(draft());
        expect(await post(`/api/people/${ALICE_KEY}/opt-out`)).toEqual({ forgotten: 1 });
        expect(store.all()).toEqual([]);
        adapter.say("alice", "still talking");
        expect(runtime.conversation(CHANNEL)?.messages.map((message) => message.senderName)).toEqual(["bob"]);
        const { people } = await json("/api/people");
        expect(people.find((person: { key: string }) => person.key === "cli:alice")).toMatchObject({ optedOut: true, messages: 0 });
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "opt_out", user: "cli:alice" });
    });

    it("opts someone back in, on all their accounts, restoring reading only", async () => {
        const { adapter, store, runtime, post, trace } = await setup({ people: ALICE_ACCOUNTS });
        adapter.say("alice", "before");
        store.addMemory(draft());
        await post(`/api/people/${encodeURIComponent("discord:42")}/opt-out`);
        await post(`/api/people/${ALICE_KEY}/opt-in`);
        expect(store.all()).toEqual([]);
        adapter.say("alice", "after");
        expect(runtime.conversation(CHANNEL)?.messages.map((message) => message.text)).toEqual(["after"]);
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "opt_in", user: "cli:alice" });
    });

    it("refuses to opt out the persona herself", async () => {
        const { call } = await setup();
        expect((await call(`/api/people/${encodeURIComponent("cli:self")}/opt-out`, { method: "POST" })).status).toBe(400);
    });

    it("doesn't list her own lines or group events as people", async () => {
        const { store, json } = await setup();
        const base = {
            platform: "cli",
            channelId: "group",
            text: "x",
            sentAt: 1,
            mentionsSelf: false,
            repliesToSelf: false,
            isBacklog: false,
        } as const;
        store.logMessage({ ...base, messageId: "a", sender: { id: "self", displayName: "Akane", isBot: true }, isSelf: true }, "cli:self", true);
        store.logMessage(
            { ...base, messageId: "b", sender: { id: "event", displayName: "(group event)", isBot: false }, isSelf: false },
            "cli:event",
            false,
        );
        expect((await json("/api/people")).people).toEqual([]);
    });
});

describe("web console status", () => {
    it("reports her body, day, limits and memory", async () => {
        const { adapter, store, json } = await setup();
        adapter.say("alice", "hi");
        store.addMemory(draft());
        store.addMemory(draft({ embedding: undefined, embeddingModel: null }));
        const body = await json("/api/body");
        expect(body).toMatchObject({
            state: "idle",
            battery: 1,
            searchesToday: 0,
            guard: { tokens: 10, capacity: 10, maxShare: 0.4 },
            memory: { active: 2, archived: 0, replaced: 0, unindexed: 1, messages: 1 },
            lastNight: {},
        });
        expect(body.activity).toMatch(/^(asleep|busy|free)$/);
        expect(body.day.mood).toBeGreaterThanOrEqual(-1);
        expect(body).not.toHaveProperty("present");
    });

    it("sets the battery without touching today's searches, and audits it", async () => {
        const { runtime, json, trace } = await setup();
        runtime.vitals.noteSearch();
        await json("/api/body/battery", { method: "PUT", body: JSON.stringify({ level: 0.25 }) });
        expect(runtime.vitals.battery()).toBeCloseTo(0.25);
        expect(runtime.vitals.searchesToday()).toBe(1);
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "set_battery", level: 0.25 });
    });

    it("rejects a battery level out of range", async () => {
        const { call, errors } = await setup();
        for (const body of [{ level: 1.5 }, { level: -1 }, {}, { level: "full" }]) {
            expect((await call("/api/body/battery", { method: "PUT", body: JSON.stringify(body) })).status).toBe(400);
        }
        expect(errors).toEqual([]);
    });

    it("sets her mood for the rest of the day, audits it, and goes back to the roll", async () => {
        const { runtime, json, trace, clock } = await setup();
        const rolled = (await json("/api/body")).day.mood;
        await json("/api/body/mood", { method: "PUT", body: JSON.stringify({ mood: 0.8 }) });
        expect((await json("/api/body")).day).toMatchObject({ mood: 0.8, moodSet: true });
        expect(runtime.bodySnapshot().day.notes.join()).toContain("good mood");
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "set_mood", mood: 0.8 });

        await json("/api/body/mood", { method: "DELETE" });
        expect((await json("/api/body")).day).toMatchObject({ mood: rolled, moodSet: false });
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "clear_mood" });

        await json("/api/body/mood", { method: "PUT", body: JSON.stringify({ mood: -0.9 }) });
        await clock.advance(24 * 3_600_000);
        expect((await json("/api/body")).day.moodSet).toBe(false);
    });

    it("rejects a mood out of range", async () => {
        const { call, errors } = await setup();
        for (const body of [{ mood: 1.5 }, { mood: -2 }, {}, { mood: "happy" }]) {
            expect((await call("/api/body/mood", { method: "PUT", body: JSON.stringify(body) })).status).toBe(400);
        }
        expect(errors).toEqual([]);
    });

    it("doesn't use up anything by being looked at", async () => {
        const { json, clock } = await setup();
        await clock.advance(1000);
        const first = await json("/api/body");
        const second = await json("/api/body");
        expect(second.guard).toEqual(first.guard);
    });
});

describe("web console history", () => {
    it("pages through the raw log newest first, including unread messages", async () => {
        const { adapter, json } = await setup();
        adapter.say("alice", "one");
        adapter.say("bob", "two");
        adapter.say("alice", "three");
        const page = await json("/api/history?limit=2");
        expect(page.total).toBe(3);
        expect(page.messages.map((message: { text: string }) => message.text)).toEqual(["three", "two"]);
        expect(page.messages[0]).toMatchObject({ senderKey: "cli:alice", attended: false, digested: false, channel: CHANNEL });
        expect(page.channels).toEqual([{ key: CHANNEL, name: expect.any(String) }]);
        expect((await json("/api/history?limit=2&offset=2")).messages.map((message: { text: string }) => message.text)).toEqual(["one"]);
    });

    it("filters by text, treating wildcards literally, and by every account of a person", async () => {
        const { adapter, store, json } = await setup({ people: ALICE_ACCOUNTS });
        adapter.say("alice", "100% sure");
        adapter.say("bob", "100 percent");
        store.logMessage(
            {
                platform: "discord",
                channelId: "9",
                messageId: "d1",
                sender: { id: "42", displayName: "Al", isBot: false },
                text: "from discord",
                sentAt: 5,
                mentionsSelf: false,
                repliesToSelf: false,
                isBacklog: false,
                isSelf: false,
            },
            "discord:42",
            false,
        );
        const search = (query: string) =>
            json(`/api/history?${query}`).then((page) => page.messages.map((message: { text: string }) => message.text));
        expect(await search(`q=${encodeURIComponent("100%")}`)).toEqual(["100% sure"]);
        expect((await search(`user=${ALICE_KEY}`)).sort()).toEqual(["100% sure", "from discord"]);
        expect(await search("channel=discord%3A9")).toEqual(["from discord"]);
    });

    it("deletes a message from the log, the window and any quote of it, keeping memory sources", async () => {
        const { adapter, store, runtime, json, trace } = await setup();
        const id = adapter.say("alice", "secret");
        adapter.say("bob", "replying", "group", { messageId: id, by: "alice", byUser: "cli:alice", text: "secret", isSelf: false });
        store.addMemory(draft({ sources: [{ messageId: id, speaker: "cli:alice" }] }));
        await json(`/api/history/${CHANNEL_PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
        const page = await json("/api/history");
        expect(page.total).toBe(1);
        expect(JSON.stringify(page)).not.toContain("secret");
        expect(JSON.stringify(runtime.conversation(CHANNEL))).not.toContain("secret");
        const [memory] = store.all();
        expect(memory && store.sourcesOf(memory.id)).toHaveLength(1);
        expect(trace.ofKind("control.web").at(-1)).toMatchObject({ channel: CHANNEL, messageId: id, detail: { action: "delete_message" } });
    });

    it("says so when the message doesn't exist", async () => {
        const { call } = await setup();
        expect((await call(`/api/history/${CHANNEL_PATH}/nope`, { method: "DELETE" })).status).toBe(404);
    });

    it("rejects a bad page", async () => {
        const { call, errors } = await setup();
        expect((await call("/api/history?limit=0")).status).toBe(400);
        expect((await call("/api/history?offset=-1")).status).toBe(400);
        expect(errors).toEqual([]);
    });
});

describe("web console activity", () => {
    const Secret = "the-secret-words";

    it("keeps free text out of the bulk list", async () => {
        const { json, trace } = await setup();
        trace.record("gate.decision", {
            channel: CHANNEL,
            messageId: "m1",
            detail: {
                speak: true,
                probability: 1,
                requiresReplyModel: true,
                mode: "casual",
                turn: "mention",
                features: {
                    audience: "personal",
                    focusLine: 2,
                    interest: 0.7,
                    affinityChange: 0.4,
                    topic: Secret,
                    lookUp: Secret,
                    domain: Secret,
                    quickReaction: Secret,
                },
            },
        });
        trace.record("memory.recall", { channel: CHANNEL, detail: { recalled: [{ id: 3, gist: Secret, score: 0.9, detailed: false }] } });
        trace.record("reply.mood", { channel: CHANNEL, messageId: "m1", detail: { mood: Secret } });
        trace.record("send.sent", { channel: CHANNEL, messageId: "m2", detail: { text: Secret, mention: Secret } });
        trace.record("search.done", { channel: CHANNEL, detail: { query: Secret, note: Secret } });
        trace.record("alert", { detail: { reason: "memory_failed", error: Secret, message: Secret, detail: Secret } });
        const page = await json("/api/trace");
        expect(JSON.stringify(page)).not.toContain(Secret);
        const byKind = Object.fromEntries(page.events.map((event: { kind: string; detail: unknown }) => [event.kind, event.detail]));
        expect(byKind["gate.decision"]).toEqual({
            speak: true,
            probability: 1,
            requiresReplyModel: true,
            mode: "casual",
            turn: "mention",
            audience: "personal",
            focusLine: 2,
            interest: 0.7,
            affinityChange: 0.4,
        });
        expect(byKind["memory.recall"]).toEqual({ recalled: [{ id: 3, score: 0.9, detailed: false }] });
        expect(byKind.alert).toEqual({ reason: "memory_failed" });
        expect(byKind["send.sent"]).toEqual({});
    });

    it("shows nothing of a kind nobody has listed", async () => {
        const { json, trace } = await setup();
        trace.record("brand.new", { detail: { count: 3, text: Secret } });
        expect((await json("/api/trace")).events[0].detail).toEqual({});
    });

    it("lists newest first, with filters and a limit", async () => {
        const { json, trace } = await setup();
        trace.record("body.away");
        trace.record("body.back");
        trace.record("body.expired", { channel: CHANNEL });
        const kinds = (query: string) => json(`/api/trace?${query}`).then((page) => page.events.map((event: { kind: string }) => event.kind));
        expect(await kinds("limit=2")).toEqual(["body.expired", "body.back"]);
        expect(await kinds("kind=body.away")).toEqual(["body.away"]);
        expect(await kinds(`channel=${CHANNEL_PATH}`)).toEqual(["body.expired"]);
        expect((await json("/api/trace")).kinds).toEqual(expect.arrayContaining(["body.away", "body.back", "body.expired"]));
    });

    it("carries on below the last event shown, even as newer ones arrive", async () => {
        const { json, trace } = await setup();
        const channel = { channel: "cli:elsewhere" };
        const page = (query: string) => json(`/api/trace?channel=cli%3Aelsewhere&${query}`);
        const kinds = (events: { kind: string }[]) => events.map((event) => event.kind);
        for (const kind of ["body.a", "body.b", "body.c"]) trace.record(kind, channel);
        const first = await page("limit=2");
        expect(kinds(first.events)).toEqual(["body.c", "body.b"]);
        expect(first.done).toBe(false);
        trace.record("body.d", channel);
        const rest = await page(`limit=2&before=${first.events[1].seq}`);
        expect(kinds(rest.events)).toEqual(["body.a"]);
        expect(rest.done).toBe(true);
    });

    it("rejects a bad limit", async () => {
        const { call, errors } = await setup();
        expect((await call("/api/trace?limit=0")).status).toBe(400);
        expect((await call("/api/trace?limit=100000")).status).toBe(400);
        expect(errors).toEqual([]);
    });
});

describe("web console settings", () => {
    const Credential = "planted-credential-value";

    function plantedConfig() {
        const raw = parse(readFileSync(new URL("../config.example.yaml", import.meta.url), "utf8"));
        const backend = Object.keys(raw.backends)[0] as string;
        const role = Object.keys(raw.roles)[0] as string;
        raw.backends[backend] = { ...raw.backends[backend], apiKey: Credential, baseUrl: `https://user:${Credential}@example.com` };
        raw.roles[role].options = { effort: "low", thinking: { type: "adaptive", token: Credential }, headers: { authorization: Credential } };
        raw.qq = { url: `wss://napcat.example:3001/ws?access_token=${Credential}` };
        const path = join(mkdtempSync(join(tmpdir(), "akanebot-config-")), "config.yaml");
        writeFileSync(path, stringify(raw));
        return { raw, path, role, config: loadConfig(path).config };
    }

    it("shows the live persona, read-only", async () => {
        const { json, call } = await setup();
        expect(await json("/api/persona")).toMatchObject({ name: PERSONA.name, timezone: PERSONA.timezone });
        expect((await call("/api/persona", { method: "PUT", body: "{}" })).status).toBe(405);
    });

    it("never shows a credential, wherever it was planted", async () => {
        const { path, config, role } = plantedConfig();
        const { json, call } = await setup({ configView: createConfigView(config, path) });
        const view = await json("/api/config");
        expect(JSON.stringify(view)).not.toContain(Credential);
        expect(view.config.qq.url).toBe("wss://napcat.example:3001");
        expect(view.config.llm.roles[role].options).toEqual({ effort: "low", thinking: "adaptive" });
        expect(view.disk).toEqual({ state: "matches" });
        expect((await call("/api/config", { method: "PATCH", body: "{}" })).status).toBe(405);
    });

    it("names the sections that changed on disk, and nothing else about them", async () => {
        const { raw, path, config } = plantedConfig();
        const view = createConfigView(config, path);
        writeFileSync(path, stringify({ ...raw, dailyBudgetUsd: 123.45 }));
        const disk = (view() as { disk: unknown }).disk;
        expect(disk).toEqual({ state: "differs", sections: ["dailyBudgetUsd"] });
        expect(JSON.stringify(disk)).not.toContain("123.45");
    });

    it("says only that the file can't be read when it's broken", () => {
        const { path, config } = plantedConfig();
        const view = createConfigView(config, path);
        writeFileSync(path, `dailyBudgetUsd: [${Credential}`);
        expect((view() as { disk: unknown }).disk).toEqual({ state: "unreadable" });
    });

    it("reports what a run replaces, and that some runs have no config", async () => {
        const { path, config } = plantedConfig();
        expect(createConfigView(config, path, ["timing"])()).toMatchObject({ overrides: ["timing"] });
        const { call } = await setup();
        expect((await call("/api/config")).status).toBe(404);
    });
});

describe("saved pictures", () => {
    const picture = (overrides: Partial<SavedImageDraft> = {}): SavedImageDraft => ({
        sha256: "a",
        scope: CHANNEL,
        messageId: "m1",
        userKey: "cli:alice",
        mime: "image/gif",
        bytes: Uint8Array.of(0x47, 0x49, 0x46, 0x38),
        description: "猫猫瞪眼",
        useFor: "无语",
        appeal: 0.9,
        embedding: undefined,
        embeddingModel: null,
        savedAt: 1000,
        ...overrides,
    });
    const link = "https://tenor.com/view/cat-gif-1";

    it("lists them newest first, without their bytes, and can narrow the list", async () => {
        const { store, json } = await setup();
        store.saveImage(picture());
        store.saveImage(picture({ sha256: "b", userKey: "cli:bob", description: "狗狗", useFor: "开心", savedAt: 2000 }));
        const page = await json("/api/images");
        expect(page.total).toBe(2);
        expect(page.images.map((image: { description: string }) => image.description)).toEqual(["狗狗", "猫猫瞪眼"]);
        expect(page.images[0]).not.toHaveProperty("bytes");
        expect(page.images[0]).not.toHaveProperty("embedding");
        expect(page.scopes).toEqual([{ key: CHANNEL, name: CHANNEL }]);
        expect((await json("/api/images?q=无语")).total).toBe(1);
        expect((await json("/api/images?user=cli:bob")).images[0].useFor).toBe("开心");
        expect((await json("/api/images?scope=cli:elsewhere")).total).toBe(0);
    });

    it("needs the token for the picture itself too", async () => {
        const { store, call } = await setup();
        const id = store.saveImage(picture());
        expect((await call(`/api/images/${id}/content`, {}, null)).status).toBe(401);
    });

    it("serves a picture's bytes as its checked type, under the same locked-down headers", async () => {
        const { store, call } = await setup();
        const id = store.saveImage(picture());
        const response = await call(`/api/images/${id}/content`);
        expect(response.headers.get("content-type")).toBe("image/gif");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0x47, 0x49, 0x46, 0x38]);
    });

    it("has no file to serve for a GIF kept as a link", async () => {
        const { store, call, json } = await setup();
        const id = store.saveImage(picture({ bytes: new Uint8Array(), mime: "text/uri-list", link }));
        expect((await call(`/api/images/${id}/content`)).status).toBe(404);
        expect((await json("/api/images")).images[0].link).toBe(link);
    });

    it("lets the page show pictures from blobs and from nowhere else", async () => {
        const { base } = await setup();
        const policy = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
        expect(policy).toContain("img-src blob:;");
    });

    it("edits what she thinks of one, flattening it, and audits with the ID only", async () => {
        const { store, call, trace } = await setup();
        const id = store.saveImage(picture()) ?? 0;
        const response = await call(`/api/images/${id}`, { method: "PATCH", body: JSON.stringify({ description: "新的\n[描述]", useFor: "吐槽" }) });
        expect(response.status).toBe(200);
        expect(store.savedImage(id)).toMatchObject({ description: "新的 描述", useFor: "吐槽" });
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "edit_image", image: id });
    });

    it("refuses an empty edit", async () => {
        const { store, call } = await setup();
        const id = store.saveImage(picture());
        expect((await call(`/api/images/${id}`, { method: "PATCH", body: JSON.stringify({ description: " ", useFor: "x" }) })).status).toBe(400);
    });

    it("deletes one and audits it", async () => {
        const { store, json, call, trace } = await setup();
        const id = store.saveImage(picture()) ?? 0;
        await json(`/api/images/${id}`, { method: "DELETE" });
        expect(store.savedImages()).toEqual([]);
        expect(trace.ofKind("control.web").at(-1)?.detail).toEqual({ action: "delete_image", image: id });
        expect((await call(`/api/images/${id}`, { method: "DELETE" })).status).toBe(404);
    });

    it("rejects a bad page size", async () => {
        const { call } = await setup();
        expect((await call("/api/images?limit=0")).status).toBe(400);
    });
});
