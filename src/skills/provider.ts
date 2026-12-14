import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { InlineImage } from "../images/shrink.ts";
import { isPublicAddress } from "../links/address.ts";
import { vetLink } from "../links/hygiene.ts";
import { type Discovery, discoverySchema } from "./discovery.ts";

type Adapter = NonNullable<Discovery["adapter"]>;
const keyName = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;
const safeName = (name: string) => keyName.test(name) && !["constructor", "prototype", "__proto__"].includes(name);
function read(data: unknown, path: string): unknown {
    if (path === "") return data;
    let value = data;
    for (const key of path.split(".")) {
        if (!safeName(key) || !value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
        value = (value as Record<string, unknown>)[key];
    }
    return value;
}

// Return at most a possible title. No filenames, URLs, provider instructions or raw responses.
export function possibleTitle(adapter: Adapter, data: unknown) {
    const rows = read(data, adapter.results);
    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Unexpected response");
    const ranked = rows
        .map((row) => {
            const score = String(read(row, adapter.score));
            const value = Number(score) / (adapter.scale === "percent" ? 100 : 1);
            if (!/^\d+(\.\d+)?$/.test(score) || value > 1) throw new Error("Invalid similarity");
            return { value, label: read(row, adapter.label) };
        })
        .sort((a, b) => b.value - a.value);
    const [best, next] = ranked;
    if (!best || best.value < 0.9 || (next && best.value - next.value < 0.04)) return undefined;
    if (typeof best.label !== "string" || !/^[\p{L}\p{M}\p{N} &!?',:()〜・-]{1,100}$/u.test(best.label)) return undefined;
    return best.label.trim();
}

export function validateDiscovery(value: unknown) {
    const proposal = discoverySchema.parse(value);
    const adapter = proposal.adapter;
    if (!adapter) return proposal;
    const vetted = vetLink(adapter.endpoint);
    if (
        !vetted.ok ||
        vetted.looksPrivate ||
        !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._~/-]*$/.test(adapter.endpoint) ||
        vetted.url.href !== adapter.endpoint ||
        !proposal.documentation.startsWith("https://")
    )
        throw new Error("Unsafe provider address");
    const names = [adapter.fileField, ...adapter.fields.map((f) => f.name)];
    if (
        names.some((name) => !safeName(name) || /token|auth|key|secret|url|password/i.test(name)) ||
        new Set(names).size !== names.length ||
        adapter.fields.some((field) => !/^[-a-zA-Z0-9_.]{1,48}$/.test(field.value))
    )
        throw new Error("Unsupported form");
    if (possibleTitle(adapter, JSON.parse(adapter.example)) !== "Example Work") throw new Error("Invalid example");
    return proposal;
}

export function credentialName(adapter: Adapter) {
    return adapter.auth === "none"
        ? null
        : `AKANE_TOOL_${createHash("sha256").update(JSON.stringify(adapter)).digest("hex").slice(0, 20).toUpperCase()}_KEY`;
}

export type Upload = (adapter: Adapter, image: InlineImage, signal: AbortSignal, valid: () => boolean) => Promise<string | undefined>;

export type TransportOptions = {
    resolve?: (host: string) => Promise<readonly { address: string; family: number }[]>;
    send?: typeof request;
    env?: NodeJS.ProcessEnv;
    blockedHosts?: readonly string[];
};

// Resolve once and connect to a checked public address. Never follow a redirect, even on the original host.
export async function publicJson(
    url: URL,
    signal: AbortSignal,
    valid: () => boolean,
    options: TransportOptions,
    headers: Record<string, string>,
    body?: Buffer,
): Promise<unknown> {
    const target = vetLink(url.href, options.blockedHosts);
    if (!target.ok || target.looksPrivate || target.url.protocol !== "https:" || target.url.href !== url.href) throw new Error("Blocked destination");
    const { hostname, pathname, search } = target.url;
    const addresses = await (options.resolve?.(hostname) ?? lookup(hostname, { all: true }));
    const address = addresses[0];
    if (!address || !addresses.every((each) => isPublicAddress(each.address))) throw new Error("Nonpublic address");
    signal.throwIfAborted();
    if (!valid()) throw new Error("Cancelled");
    return new Promise((resolve, reject) => {
        const req = (options.send ?? request)(
            {
                hostname: address.address,
                servername: hostname,
                port: 443,
                agent: false,
                method: body ? "POST" : "GET",
                path: pathname + search,
                signal,
                headers: { host: hostname, accept: "application/json", "user-agent": "Akanebot public lookup", ...headers },
            },
            (response) => {
                const consume = async () => {
                    if (response.statusCode !== 200 || !/^application\/(?:[a-z0-9.-]+\+)?json\b/i.test(response.headers["content-type"] ?? ""))
                        throw new Error("Provider failed");
                    const chunks: Buffer[] = [];
                    let bytes = 0;
                    for await (const chunk of response) {
                        bytes += chunk.length;
                        if (bytes > 256000) throw new Error("Oversize response");
                        chunks.push(chunk);
                    }
                    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
                };
                consume()
                    .then(resolve, reject)
                    .finally(() => response.destroy());
            },
        );
        req.once("error", reject);
        req.end(body);
    });
}

export function createUpload(options: TransportOptions = {}): Upload {
    return async (adapter, image, signal, valid) => {
        const name = credentialName(adapter);
        const key = name ? (options.env ?? process.env)[name] : undefined;
        if (name && !key) throw new Error("Missing credential");
        const form = new FormData();
        form.append(adapter.fileField, new Blob([Buffer.from(image.data, "base64")], { type: "image/webp" }), "still.webp");
        for (const field of adapter.fields) form.append(field.name, field.value);
        if (key && adapter.auth === "api_key") form.append("api_key", key);
        const encoded = new Response(form);
        const body = Buffer.from(await encoded.arrayBuffer());
        const data = await publicJson(
            new URL(adapter.endpoint),
            signal,
            valid,
            options,
            {
                "content-type": encoded.headers.get("content-type") ?? "",
                "content-length": String(body.length),
                ...(key && adapter.auth === "bearer" ? { authorization: `Bearer ${key}` } : {}),
            },
            body,
        );
        return possibleTitle(adapter, data);
    };
}
