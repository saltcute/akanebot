import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, request } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { isPublicAddress } from "../links/address.ts";

// A job has two networks. Only the controller joins the external one. Pin every proxy connection to a public address.
export async function publicDestination(
    host: string,
    resolve: (name: string) => Promise<{ address: string }[]> = (name) => lookup(name, { all: true }),
) {
    const answers = await resolve(host);
    if (!answers.length || answers.some((a) => !isPublicAddress(a.address))) throw new Error("Nonpublic destination");
    return (answers.find((a) => !a.address.includes(":")) ?? answers[0])?.address;
}

export async function startGateway() {
    const sockets = new Set<Duplex>();
    const track = (socket: Duplex) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    };
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? "");
            if (url.protocol !== "http:" || url.username || url.password || url.port) throw new Error("Invalid HTTP destination");
            const address = await publicDestination(url.hostname);
            if (!address || res.destroyed) throw new Error("Closed");
            const headers: IncomingHttpHeaders = { ...req.headers, host: url.host };
            for (const key of ["proxy-authorization", "proxy-connection", "connection", "upgrade"]) delete headers[key];
            const outgoing = request(
                { hostname: address, port: 80, method: req.method ?? "GET", path: url.pathname + url.search, agent: false, headers },
                (response) => {
                    res.writeHead(response.statusCode ?? 502, response.headers);
                    response.on("error", () => res.destroy());
                    response.pipe(res);
                },
            );
            outgoing.on("error", () => res.destroy());
            res.on("close", () => outgoing.destroy());
            req.pipe(outgoing);
        } catch {
            res.writeHead(403).end();
        }
    });
    server.on("connection", track);
    server.on("connect", async (req, client, head) => {
        try {
            const dest = new URL(`http://${req.url}`);
            if (dest.port !== "443" || dest.username || dest.password || dest.pathname !== "/" || dest.search || dest.hash)
                throw new Error("Invalid tunnel");
            const address = await publicDestination(dest.hostname);
            if (!address || client.destroyed) throw new Error("Closed");
            const upstream = connect({ host: address, port: 443 });
            track(upstream);
            client.on("error", () => upstream.destroy());
            upstream.on("error", () => client.destroy());
            upstream.on("close", () => client.destroy());
            client.on("close", () => upstream.destroy());
            upstream.once("connect", () => {
                client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                if (head.length) upstream.write(head);
                client.pipe(upstream).pipe(client);
            });
        } catch {
            client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        }
    });
    // The gateway alias only exists on the internal network.
    const local = await lookup("gateway", { family: 4 });
    server.listen(3128, local.address);
    await once(server, "listening");
    return () => {
        server.close();
        for (const socket of sockets) socket.destroy();
    };
}

/** The bot's source, unpacked into /work/repo for a change job. Only works once per workspace. */
export async function uploadRepo(tar: Uint8Array) {
    const response = await fetch("http://workspace:8080/upload", {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-tar" },
        body: tar,
    });
    await response.body?.cancel();
    if (response.status !== 204) throw new Error("Upload failed");
}

/** One file a program saved in /work/out, by its plain name. Missing, oversized or unusual files read as undefined. */
export async function readOutFile(name: string, maxBytes: number) {
    const response = await fetch("http://workspace:8080/file", {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
    });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const bytes of response.body) {
        size += bytes.length;
        if (size > maxBytes) return;
        chunks.push(bytes);
    }
    return Buffer.concat(chunks);
}

const resultSchema = z.strictObject({ exitCode: z.number().int(), output: z.string().max(65536), truncated: z.boolean() });
/** Where the worker leaves the keys an operator gave a research task, for the workspace tool. Only in the worker's container. */
export const KEYS_FILE = "/home/node/keys.json";

/** `env` adds variables to this one call only, like the keys a skill reads. They're never written to the workspace's disk. */
export async function shell(script: string, stdin = "", seconds = 90, env: Readonly<Record<string, string>> = {}) {
    const response = await fetch("http://workspace:8080/run", {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script, stdin, seconds, env }),
    });
    if (!response.ok || !response.body) throw new Error("Workspace unavailable");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const bytes of response.body) {
        size += bytes.length;
        if (size > 500000) throw new Error("Invalid workspace result");
        chunks.push(bytes);
    }
    return resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
