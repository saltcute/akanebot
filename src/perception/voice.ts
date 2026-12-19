import { spawn } from "node:child_process";
import type { Adapter } from "../adapters/types.ts";
import { type ImageFetcher, isImageSource } from "../images/download.ts";
import type { Clock } from "../lib/clock.ts";
import { audioMime } from "../llm/audio.ts";

const MAX_BYTES = 5_000_000;
const RATE = 16_000;
const MAX_PCM = RATE * 2 * 120;

/** Only the current turn holds the decoded recording. The model hears the original sound, including tone and pauses. */
export async function readVoice(
    adapter: Adapter,
    file: string,
    fetchFile: ImageFetcher | undefined,
    clock: Clock,
    signal: AbortSignal,
): Promise<string | undefined> {
    const timeout = new AbortController();
    const cancel = clock.setTimer(20_000, () => timeout.abort());
    const stop = AbortSignal.any([signal, timeout.signal]);
    try {
        stop.throwIfAborted();
        const fetch = adapter.fetchVoice?.bind(adapter) ?? (isImageSource(adapter.platform, file) ? fetchFile : undefined);
        if (!fetch) return undefined;
        const bytes = await fetch(file, MAX_BYTES, stop);
        stop.throwIfAborted();
        if (bytes.length > MAX_BYTES) return undefined;
        const mime = audioMime(bytes);
        const format = mime === "audio/ogg" ? "ogg" : mime === "audio/mpeg" ? "mp3" : mime === "audio/wav" ? "wav" : undefined;
        if (!format) return undefined;
        const pcm = await decode(bytes, format, stop);
        return pcm && wav(pcm).toString("base64");
    } catch {
        // File references and transport errors may contain credentials.
        return undefined;
    } finally {
        cancel();
    }
}

/** No paths, network protocols or automatic playlist detection. Bound decoded size independently of the container's claims. */
function decode(bytes: Uint8Array, format: string, signal: AbortSignal): Promise<Buffer | undefined> {
    return new Promise((resolve) => {
        const child = spawn(
            "ffmpeg",
            [
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-protocol_whitelist",
                "pipe",
                "-f",
                format,
                "-i",
                "pipe:0",
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                String(RATE),
                "-f",
                "s16le",
                "pipe:1",
            ],
            // biome-ignore lint/style/useNamingConvention: pass only the executable search path to the decoder
            { signal, env: { PATH: process.env.PATH }, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"] },
        );
        const chunks: Buffer[] = [];
        let total = 0;
        child.on("error", () => resolve(undefined));
        child.stdin.on("error", () => resolve(undefined));
        child.stdout.on("error", () => resolve(undefined));
        child.stdout.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_PCM) child.kill("SIGKILL");
            else chunks.push(chunk);
        });
        child.on("close", (code) => resolve(code === 0 && total > 0 && total <= MAX_PCM ? Buffer.concat(chunks) : undefined));
        child.stdin.end(bytes);
    });
}

/** Streaming WAV encoders leave both sizes unknown. Write them after decoding for readers that require a complete file. */
function wav(pcm: Buffer): Buffer {
    const header = Buffer.alloc(44);
    header.write("RIFF");
    header.writeUInt32LE(pcm.length + 36, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(RATE, 24);
    header.writeUInt32LE(RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}
