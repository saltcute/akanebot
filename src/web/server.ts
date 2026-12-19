import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MAX_MUTE_MINUTES } from "../control/admin.ts";
import { isShareable } from "../memory/reach.ts";
import type { MemoryView } from "../memory/store.ts";
import type { DeployRefusal, Runtime } from "../runtime.ts";
import { keyName, keyValue } from "../skills/research.ts";
import { controlSchema, guidanceSchema } from "../skills/sessions.ts";
import type { ActivityPage, ImageEdit, MemoryDetail, MemoryItem } from "./api-types.ts";
import { presentTraceEvent } from "./trace-view.ts";

const MAX_BODY_BYTES = 64_000;
const MIN_TOKEN_CHARS = 16;
const MAX_ALERTS = 30;
const MAX_GIST_CHARS = 4000;
const MAX_DETAIL_CHARS = 20_000;
const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;
const MAX_TRACE_EVENTS = 1000;
const DEFAULT_TRACE_EVENTS = 200;
const MAX_IMAGE_DESCRIPTION_CHARS = 200;
const MAX_IMAGE_USE_FOR_CHARS = 40;

/** Why a deploy didn't start, for the operator. Nothing was applied in any of these. */
const DEPLOY_REFUSALS: Readonly<Record<DeployRefusal, string>> = {
    unavailable: "This change can't be deployed. Refresh the Learning tab.",
    busy: "Another change is being deployed. Wait for it to finish.",
    dependencies: "This change touches dependencies. Merge it, run pnpm install and restart the bot yourself.",
    learning: "She's in the middle of a learning job, which restarting would cut off. Try again once the worker is idle.",
    checkout: "The bot's checkout has uncommitted changes or no branch checked out, so nothing was deployed.",
};

/** Where `pnpm build:web` puts the page. */
const BUILT_PAGE = new URL("./dist/", import.meta.url);

/** Only these kinds of file are ever served from the build, each with its type. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
};

/** Reads the built page once. Every file is served at exactly its own path, so nothing outside the build can be asked for. */
function loadBuiltPage(directory: URL): Map<string, { content: Buffer; type: string }> {
    const root = fileURLToPath(directory);
    const assets = new Map<string, { content: Buffer; type: string }>();
    let files: string[];
    try {
        files = readdirSync(root, { recursive: true, encoding: "utf8" });
    } catch {
        files = [];
    }
    for (const file of files) {
        const type = ASSET_TYPES[extname(file)];
        if (!type) continue;
        const path = `/${file.split(sep).join("/")}`;
        assets.set(path === "/index.html" ? "/" : path, { content: readFileSync(join(root, file)), type });
    }
    if (!assets.has("/")) throw new Error("The web page hasn't been built. Run pnpm build:web.");
    return assets;
}

/** Chat text is written by strangers, so the page may only ever run its own script and talk to its own server. */
const SECURITY_HEADERS = {
    "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
};

const memoryQuerySchema = z.object({
    scope: z.string().min(1).optional(),
    kind: z.enum(["episode", "fact", "claim", "event"]).optional(),
    reach: z.enum(["group", "shared"]).optional(),
    state: z.enum(["active", "archived", "replaced"]).optional(),
    q: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    offset: z.coerce.number().int().min(0).default(0),
});

const memoryEditSchema = z.strictObject({
    gist: z.string().trim().min(1).max(MAX_GIST_CHARS),
    detail: z.string().trim().max(MAX_DETAIL_CHARS),
    importance: z.number().min(0).max(1),
});

const reachSchema = z.strictObject({ reach: z.enum(["group", "shared"]) });

const muteSchema = z.strictObject({ minutes: z.number().positive().max(MAX_MUTE_MINUTES) });

const historyQuerySchema = z.object({
    channel: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
    q: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    offset: z.coerce.number().int().min(0).default(0),
});

/** How far back the operator has scrolled in a conversation. */
const conversationQuerySchema = z.object({
    since: z.coerce.number().int().optional(),
    earlier: z.coerce.number().int().min(0).max(MAX_PAGE_SIZE).optional(),
});

const imageQuerySchema = z.object({
    scope: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
    q: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    offset: z.coerce.number().int().min(0).default(0),
});

const imageEditSchema = z.strictObject({
    description: z.string().trim().min(1).max(MAX_IMAGE_DESCRIPTION_CHARS),
    useFor: z.string().trim().min(1).max(MAX_IMAGE_USE_FOR_CHARS),
});

const traceQuerySchema = z.object({
    kind: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_TRACE_EVENTS).default(DEFAULT_TRACE_EVENTS),
    before: z.coerce.number().int().min(0).optional(),
});

const standingSchema = z
    .strictObject({ familiarity: z.number().min(0).max(1).optional(), affinity: z.number().min(-1).max(1).optional() })
    .refine((correction) => correction.familiarity !== undefined || correction.affinity !== undefined, "Nothing to change");

const batterySchema = z.strictObject({ level: z.number().min(0).max(1) });

const moodSchema = z.strictObject({ mood: z.number().min(-1).max(1) });

class HttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** A route's answer when it's a file and not JSON. */
class FileResponse {
    readonly bytes: Uint8Array;
    readonly type: string;

    constructor(bytes: Uint8Array, type: string) {
        this.bytes = bytes;
        this.type = type;
    }
}

type ApiRequest = { params: readonly string[]; query: URLSearchParams; body: unknown };
type Route = { method: string; path: RegExp; handle: (request: ApiRequest) => unknown };

export type WebServerOptions = {
    runtime: Runtime;
    token: string;
    host: string;
    port: number;
    onError: (message: string) => void;
    /** What the running config looks like, made safe to display. */
    configView?: (() => unknown) | undefined;
    /** The built page to serve, for tests. */
    pageDirectory?: URL | undefined;
};

/** Uses the configured token, or makes one up for this run so the UI is never open by accident. */
export function resolveWebToken(configured: string | undefined): { token: string; generated: boolean } {
    if (!configured) return { token: randomBytes(24).toString("hex"), generated: true };
    if (configured.length < MIN_TOKEN_CHARS) throw new Error(`AKANEBOT_WEB_TOKEN must be at least ${MIN_TOKEN_CHARS} characters.`);
    return { token: configured, generated: false };
}

export function isLoopback(host: string): boolean {
    return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/** The operator's window into the running bot. It lives in the bot's process, because live conversations exist nowhere else. */
export class WebServer {
    #options: WebServerOptions;
    #tokenDigest: Buffer;
    #routes: readonly Route[];
    #assets: ReadonlyMap<string, { content: Buffer; type: string }>;
    #server: Server | undefined;

    constructor(options: WebServerOptions) {
        this.#options = options;
        this.#tokenDigest = digest(options.token);
        this.#routes = buildRoutes(options.runtime, options.configView);
        this.#assets = loadBuiltPage(options.pageDirectory ?? BUILT_PAGE);
    }

    /** Resolves with the address actually bound, which matters when the port is 0. */
    async start(): Promise<string> {
        const server = createServer((request, response) => void this.#handle(request, response));
        this.#server = server;
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(this.#options.port, this.#options.host, () => {
                server.off("error", reject);
                resolve();
            });
        });
        const { port } = server.address() as AddressInfo;
        const host = this.#options.host.includes(":") ? `[${this.#options.host}]` : this.#options.host;
        return `http://${host}:${port}/`;
    }

    async stop(): Promise<void> {
        const server = this.#server;
        if (!server) return;
        this.#server = undefined;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }

    async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        try {
            const url = new URL(request.url ?? "/", "http://localhost");
            if (url.pathname.startsWith("/api/")) await this.#handleApi(request, response, url);
            else this.#serveAsset(request, response, url.pathname);
        } catch (error) {
            this.#respondToError(response, error);
        }
    }

    #serveAsset(request: IncomingMessage, response: ServerResponse, path: string): void {
        const asset = this.#assets.get(path);
        if (!asset) throw new HttpError(404, "Not found");
        if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "Method not allowed");
        response.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": asset.type });
        response.end(request.method === "HEAD" ? undefined : asset.content);
    }

    async #handleApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        if (!this.#isAuthorized(request)) throw new HttpError(401, "Unauthorized");
        const matching = this.#routes.flatMap((route) => {
            const match = route.path.exec(url.pathname);
            return match ? [{ route, match }] : [];
        });
        if (matching.length === 0) throw new HttpError(404, "Not found");
        const found = matching.find(({ route }) => route.method === request.method);
        if (!found) throw new HttpError(405, "Method not allowed");
        const body = await readJsonBody(request);
        const result = await found.route.handle({ params: found.match.slice(1).map(decodeParam), query: url.searchParams, body });
        if (result instanceof FileResponse) {
            response.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": result.type });
            response.end(result.bytes);
        } else {
            sendJson(response, 200, result ?? { ok: true });
        }
    }

    /** A bearer token rather than a cookie, so another site can't make the browser act on the operator's behalf. */
    #isAuthorized(request: IncomingMessage): boolean {
        const presented = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
        return presented !== undefined && timingSafeEqual(digest(presented), this.#tokenDigest);
    }

    #respondToError(response: ServerResponse, error: unknown): void {
        if (error instanceof HttpError) {
            sendJson(response, error.status, { error: error.message });
        } else if (error instanceof z.ZodError) {
            sendJson(response, 400, { error: z.prettifyError(error) });
        } else {
            this.#options.onError(String(error));
            sendJson(response, 500, { error: "Something went wrong. Check the operator alerts." });
        }
    }
}

function buildRoutes(runtime: Runtime, configView: (() => unknown) | undefined): readonly Route[] {
    const { store } = runtime.memory;

    const conversationKey = (request: ApiRequest): string => {
        const key = request.params[0] ?? "";
        if (!runtime.hasConversation(key)) throw new HttpError(404, "No such conversation");
        return key;
    };
    const memoryId = (request: ApiRequest): number => {
        const id = Number(request.params[0]);
        if (!store.get(id)) throw new HttpError(404, "No such memory");
        return id;
    };
    const personKey = (request: ApiRequest): string => {
        const key = request.params[0] ?? "";
        if (!/^[a-z]+:.+$/.test(key) || key.endsWith(":self")) throw new HttpError(400, "Not a person");
        return key;
    };
    const audit = (action: string, memory: number) => runtime.noteOperatorAction(action, { memory });
    const imageId = (request: ApiRequest): number => {
        const id = Number(request.params[0]);
        if (!store.savedImage(id)) throw new HttpError(404, "No such picture");
        return id;
    };
    const describeKey = (key: string | null): string | null => (key ? (store.stableNameOf(key) ?? key.replace(/^name:/, "")) : null);
    const present = (memory: MemoryView): MemoryItem => ({
        ...memory,
        scopeName: runtime.channelName(memory.scope) ?? memory.scope,
        shareable: isShareable(memory),
        subjectName: describeKey(memory.subject),
        attributedToName: describeKey(memory.attributedTo),
    });

    return [
        { method: "GET", path: /^\/api\/learning$/, handle: () => ({ review: runtime.learningReview() }) },
        {
            method: "GET",
            path: /^\/api\/learning\/events$/,
            handle: () => ({
                events: runtime.recentLearning().map(({ seq, event }) => ({
                    ...presentTraceEvent(event),
                    seq,
                    channelName: event.channel ? runtime.channelName(event.channel) : undefined,
                })),
            }),
        },
        { method: "GET", path: /^\/api\/learning\/worker$/, handle: () => runtime.learningWorker() },
        { method: "GET", path: /^\/api\/learning\/sessions$/, handle: () => ({ sessions: runtime.researchSessions() }) },
        {
            method: "POST",
            path: /^\/api\/learning\/sessions$/,
            handle: ({ body }) => {
                const { id, run, action, text } = z
                    .strictObject({
                        id: z.number().int().positive(),
                        run: z.number().int().positive(),
                        action: controlSchema,
                        text: z.string().trim().default(""),
                    })
                    .parse(body);
                if (
                    action === "status" ||
                    (action === "stop" && text) ||
                    (action === "guide" && !text) ||
                    (text && !guidanceSchema.safeParse(text).success)
                )
                    throw new HttpError(400, "Write one line of 2 to 500 characters, or nothing to stop.");
                if (!runtime.steerResearch({ id, run }, action, text))
                    throw new HttpError(409, "Research changed or is unavailable. Refresh and try again.");
            },
        },
        {
            method: "PUT",
            path: /^\/api\/learning\/sessions\/notes$/,
            handle: ({ body }) => {
                const { id, run, seq, previous, text } = z
                    .strictObject({
                        id: z.number().int().positive(),
                        run: z.number().int().positive(),
                        seq: z.number().int().positive(),
                        previous: z.string().max(500),
                        text: guidanceSchema.nullable(),
                    })
                    .parse(body);
                if (!runtime.updateResearchNote({ id, run }, seq, previous, text))
                    throw new HttpError(409, "The note changed or research is unavailable. Refresh and try again.");
            },
        },
        {
            // A key goes in and is never sent back. Only whether one is set shows on the session.
            method: "PUT",
            path: /^\/api\/learning\/sessions\/keys$/,
            handle: ({ body }) => {
                const parsed = z.strictObject({ id: z.number().int().positive(), name: keyName, value: keyValue.nullable() }).safeParse(body);
                if (!parsed.success)
                    throw new HttpError(
                        400,
                        "Name it in capitals ending in _KEY, _TOKEN or _SECRET, with a value of 8 or more characters and no spaces.",
                    );
                const { id, name, value } = parsed.data;
                if (!runtime.setResearchKey(id, name, value))
                    throw new HttpError(409, "That research isn't a program, is gone, or already has four keys. Refresh and try again.");
            },
        },
        {
            method: "POST",
            path: /^\/api\/learning\/skills$/,
            handle: ({ body }) => {
                const { id, revision, action } = z
                    .strictObject({
                        id: z.number().int().positive(),
                        revision: z.string().regex(/^[a-f0-9]{64}$/),
                        action: z.enum(["approve", "reject", "revoke"]),
                    })
                    .parse(body);
                if (!runtime.decideSkill(id, revision, action)) throw new HttpError(409, "Skill changed or unavailable. Refresh the Learning tab.");
            },
        },
        {
            method: "POST",
            path: /^\/api\/learning\/changes$/,
            handle: async ({ body }) => {
                const { id, revision, action } = z
                    .strictObject({
                        id: z.number().int().positive(),
                        revision: z.string().regex(/^[a-f0-9]{64}$/),
                        action: z.enum(["commit", "reject"]),
                    })
                    .parse(body);
                const result = await runtime.decideChange(id, revision, action);
                if (result === "unavailable") throw new HttpError(409, "Change changed or unavailable. Refresh the Learning tab.");
                if (result === "failed") throw new HttpError(500, "Git couldn't apply the change on a new branch. Check the bot's log.");
            },
        },
        {
            method: "POST",
            path: /^\/api\/learning\/changes\/deploy$/,
            handle: async ({ body }) => {
                const { id, revision } = z
                    .strictObject({ id: z.number().int().positive(), revision: z.string().regex(/^[a-f0-9]{64}$/) })
                    .parse(body);
                const result = await runtime.deployChange(id, revision);
                if (result !== "started") throw new HttpError(409, DEPLOY_REFUSALS[result]);
            },
        },
        {
            method: "POST",
            path: /^\/api\/learning$/,
            handle: ({ body }) => {
                const { id, action } = z
                    .strictObject({ id: z.number().int().positive(), action: z.enum(["approveRecipe", "install", "allow", "revoke", "dismiss"]) })
                    .parse(body);
                if (!runtime.decideLearning(action, id)) throw new HttpError(409, "This action is unavailable. Refresh the Learning tab.");
            },
        },
        { method: "GET", path: /^\/api\/status$/, handle: () => ({ ...runtime.status(), alerts: runtime.recentAlerts(MAX_ALERTS) }) },
        {
            method: "POST",
            path: /^\/api\/control\/kill$/,
            handle: () => {
                runtime.kill();
            },
        },
        {
            method: "POST",
            path: /^\/api\/control\/resume$/,
            handle: () => {
                runtime.resume();
            },
        },

        { method: "GET", path: /^\/api\/conversations$/, handle: () => ({ conversations: runtime.conversations() }) },
        {
            method: "GET",
            path: /^\/api\/conversations\/([^/]+)$/,
            handle: (request) => runtime.conversation(conversationKey(request), conversationQuerySchema.parse(Object.fromEntries(request.query))),
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/mute$/,
            handle: (request) => {
                runtime.muteConversation(conversationKey(request), muteSchema.parse(request.body).minutes);
            },
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/unmute$/,
            handle: (request) => {
                runtime.unmuteConversation(conversationKey(request));
            },
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/read$/,
            handle: (request) => {
                runtime.markConversationRead(conversationKey(request));
            },
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/digest$/,
            handle: async (request) => ({ undigested: await runtime.digestConversation(conversationKey(request)) }),
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/clear$/,
            handle: (request) => {
                runtime.clearConversation(conversationKey(request));
            },
        },
        {
            method: "POST",
            path: /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/recall$/,
            handle: async (request) => {
                let outcome: Awaited<ReturnType<Runtime["recallMessage"]>>;
                try {
                    outcome = await runtime.recallMessage(conversationKey(request), request.params[1] ?? "");
                } catch (error) {
                    // What the platform said, such as that it's too late. Never chat text, so it's safe to show.
                    throw new HttpError(502, `The platform wouldn't take it back: ${error instanceof Error ? error.message : String(error)}`);
                }
                if (outcome === "not_found") throw new HttpError(404, "She has no such message in view here");
                if (outcome === "unsupported") throw new HttpError(400, "This platform can't take messages back");
            },
        },
        {
            method: "GET",
            path: /^\/api\/messages\/([^/]+)\/decisions$/,
            handle: (request) => ({ decisions: runtime.decisionsAbout(request.params[0] ?? "") }),
        },

        {
            method: "GET",
            path: /^\/api\/memories$/,
            handle: (request) => {
                const { q, ...filters } = memoryQuerySchema.parse(Object.fromEntries(request.query));
                const { memories, total } = store.browse({ ...filters, text: q });
                const scopes = store.scopes().map((key) => ({ key, name: runtime.channelName(key) ?? key }));
                return { memories: memories.map(present), total, scopes };
            },
        },
        {
            method: "GET",
            path: /^\/api\/memories\/(\d+)$/,
            handle: (request) => {
                const id = memoryId(request);
                const memory = store.view(id);
                if (!memory) throw new HttpError(404, "No such memory");
                const sources = store.sourcesOf(id).map((source) => ({ ...source, displayName: source.displayName ?? describeKey(source.speaker) }));
                return { ...present(memory), sources } satisfies MemoryDetail;
            },
        },
        {
            method: "PATCH",
            path: /^\/api\/memories\/(\d+)$/,
            handle: (request) => {
                const id = memoryId(request);
                runtime.memory.edit(id, memoryEditSchema.parse(request.body));
                audit("edit_memory", id);
            },
        },
        {
            method: "POST",
            path: /^\/api\/memories\/(\d+)\/reach$/,
            handle: (request) => {
                const id = memoryId(request);
                const { reach } = reachSchema.parse(request.body);
                const memory = store.view(id);
                if (reach === "shared" && memory && !isShareable(memory)) throw new HttpError(400, "This kind of memory can't leave its group");
                store.setReach(id, reach);
                audit("set_memory_reach", id);
            },
        },
        {
            method: "POST",
            path: /^\/api\/memories\/(\d+)\/archive$/,
            handle: (request) => {
                const id = memoryId(request);
                store.setStatus(id, "archived");
                audit("archive_memory", id);
            },
        },
        {
            method: "POST",
            path: /^\/api\/memories\/(\d+)\/restore$/,
            handle: (request) => {
                const id = memoryId(request);
                store.supersede(id, null);
                store.setStatus(id, "active");
                audit("restore_memory", id);
            },
        },
        {
            method: "DELETE",
            path: /^\/api\/memories\/(\d+)$/,
            handle: (request) => {
                const id = memoryId(request);
                store.forget(id);
                audit("delete_memory", id);
            },
        },

        {
            method: "GET",
            path: /^\/api\/images$/,
            handle: (request) => {
                const { q, ...filters } = imageQuerySchema.parse(Object.fromEntries(request.query));
                return runtime.savedImagesPage({ ...filters, ...(q ? { text: q } : {}) });
            },
        },
        {
            method: "GET",
            path: /^\/api\/images\/(\d+)\/content$/,
            handle: (request) => {
                const content = store.savedImageContent(imageId(request));
                // A saved link has no file, and only types checked against the file itself are ever stored as images.
                if (!content || content.link !== null) throw new HttpError(404, "This picture has no file");
                return new FileResponse(content.bytes, content.mime);
            },
        },
        {
            method: "PATCH",
            path: /^\/api\/images\/(\d+)$/,
            handle: async (request) => {
                const id = imageId(request);
                await runtime.editSavedImage(id, imageEditSchema.parse(request.body));
                // Answers with what was stored, which is flattened, so the page can show it without fetching the list again.
                const saved = store.savedImage(id);
                if (!saved) throw new HttpError(404, "No such picture");
                return { description: saved.description, useFor: saved.useFor } satisfies ImageEdit;
            },
        },
        {
            method: "DELETE",
            path: /^\/api\/images\/(\d+)$/,
            handle: (request) => {
                runtime.deleteSavedImage(imageId(request));
            },
        },

        {
            method: "GET",
            path: /^\/api\/history$/,
            handle: (request) => {
                const { q, ...filters } = historyQuerySchema.parse(Object.fromEntries(request.query));
                return runtime.history({ ...filters, ...(q ? { text: q } : {}) });
            },
        },
        {
            method: "DELETE",
            path: /^\/api\/history\/([^/]+)\/([^/]+)$/,
            handle: (request) => {
                if (!runtime.deleteMessage(request.params[0] ?? "", request.params[1] ?? "")) throw new HttpError(404, "No such message");
            },
        },
        {
            method: "GET",
            path: /^\/api\/trace$/,
            handle: (request) => {
                const query = traceQuerySchema.parse(Object.fromEntries(request.query));
                const events = runtime.recentTrace(query).map((event) => ({
                    ...presentTraceEvent(event),
                    seq: event.seq,
                    channelName: event.channel ? (runtime.channelName(event.channel) ?? event.channel) : undefined,
                }));
                return {
                    events,
                    done: events.length < query.limit,
                    kinds: runtime.traceKinds(),
                    channels: runtime.conversations().map(({ key, name }) => ({ key, name: name ?? key })),
                } satisfies ActivityPage;
            },
        },
        { method: "GET", path: /^\/api\/persona$/, handle: () => runtime.persona },
        {
            method: "GET",
            path: /^\/api\/config$/,
            handle: () => {
                if (!configView) throw new HttpError(404, "This run has no config to show");
                return configView();
            },
        },
        { method: "GET", path: /^\/api\/body$/, handle: () => runtime.bodySnapshot() },
        {
            method: "PUT",
            path: /^\/api\/body\/battery$/,
            handle: (request) => {
                runtime.setBattery(batterySchema.parse(request.body).level);
            },
        },
        {
            method: "PUT",
            path: /^\/api\/body\/mood$/,
            handle: (request) => {
                runtime.setMood(moodSchema.parse(request.body).mood);
            },
        },
        { method: "DELETE", path: /^\/api\/body\/mood$/, handle: () => runtime.clearMood() },
        { method: "GET", path: /^\/api\/people$/, handle: () => ({ people: runtime.roster() }) },
        {
            method: "GET",
            path: /^\/api\/people\/([^/]+)$/,
            handle: (request) => {
                const key = personKey(request);
                return { key, displayName: store.stableNameOf(key) ?? key, ...runtime.memory.forgetImpact(key) };
            },
        },
        {
            method: "DELETE",
            path: /^\/api\/people\/([^/]+)$/,
            handle: (request) => ({ forgotten: runtime.forgetPerson(personKey(request)) }),
        },
        {
            method: "POST",
            path: /^\/api\/people\/([^/]+)\/opt-out$/,
            handle: (request) => ({ forgotten: runtime.optOutPerson(personKey(request)) }),
        },
        {
            method: "POST",
            path: /^\/api\/people\/([^/]+)\/opt-in$/,
            handle: (request) => {
                runtime.optInPerson(personKey(request));
            },
        },
        {
            method: "PATCH",
            path: /^\/api\/people\/([^/]+)\/relationship$/,
            handle: (request) => {
                const key = personKey(request);
                const { familiarity, affinity } = standingSchema.parse(request.body);
                const correction = { ...(familiarity === undefined ? {} : { familiarity }), ...(affinity === undefined ? {} : { affinity }) };
                if (!runtime.correctStanding(key, correction)) throw new HttpError(404, "She has no feelings about this person yet");
            },
        },
        {
            method: "DELETE",
            path: /^\/api\/people\/([^/]+)\/relationship$/,
            handle: (request) => {
                runtime.resetStanding(personKey(request));
            },
        },
    ];
}

function digest(value: string): Buffer {
    return createHash("sha256").update(value).digest();
}

function decodeParam(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        throw new HttpError(400, "Bad address");
    }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
    if (request.method === "GET" || request.method === "HEAD") return undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, "Too large");
        chunks.push(chunk);
    }
    if (size === 0) return undefined;
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new HttpError(400, "Not valid JSON");
    }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(value));
}
