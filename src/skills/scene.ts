import sharp from "sharp";
import { z } from "zod";
import type { InlineImage } from "../images/shrink.ts";
import type { Catalog } from "./catalog.ts";
import type { ChangeReport } from "./change.ts";
import type { Discovery } from "./discovery.ts";
import type { JobOrigin } from "./practice.ts";
import type { Upload } from "./provider.ts";
import type { Proposal, Scene } from "./recipe.ts";
import type { Report, SkillOutput, SkillTask } from "./research.ts";
import type { SessionKey } from "./sessions.ts";

export type SourceLearning = {
    operators: readonly string[];
    /** everyone: anyone she talks to can have her use what she learned. Only operators can have her learn or change herself. */
    useSkills?: "operators" | "everyone";
    catalog: Catalog;
    review?: {
        discover?: (signal: AbortSignal, origin?: JobOrigin, session?: SessionKey) => Promise<Discovery>;
        /** Has the worker write and test a program for what an operator asked. */
        build?: (task: SkillTask, signal: AbortSignal, origin?: JobOrigin, session?: SessionKey) => Promise<Report>;
        install: boolean;
        /** Puts a skill in use as soon as it passes its fresh-workspace run, without waiting for the console. */
        autoActivate?: boolean;
        /** Has the worker write a change to her own source, checked in a clean copy, for the operator to review. */
        propose?: (task: string, signal: AbortSignal, session?: SessionKey) => Promise<ChangeReport>;
        /** Runs an active skill on one input in a fresh workspace. */
        run?: (id: number, input: string, signal: AbortSignal) => Promise<SkillOutput>;
        upload?: Upload;
    };
    practice?: (signal: AbortSignal, origin?: JobOrigin, session?: SessionKey) => Promise<Proposal>;
    match?: SceneMatcher;
};
export type SceneMatcher = (image: InlineImage, crop: boolean, signal: AbortSignal) => Promise<Scene[]>;

// Test the top and bottom edges together. An all-dark frame has no evidence of letterboxing.
export async function blackBorders(image: InlineImage) {
    const pixels = await sharp(Buffer.from(image.data, "base64")).removeAlpha().resize(32, 16, { fit: "fill" }).greyscale().raw().toBuffer();
    const dark = (value: number) => value < 18;
    return pixels.subarray(0, 32).every(dark) && pixels.subarray(-32).every(dark) && pixels.subarray(192, 320).some((value) => value > 60);
}

const matchSchema = z.object({
    similarity: z.number().min(0).max(1),
    from: z.number().min(0).max(86400),
    episode: z.number().int().min(0).max(100000).nullable().catch(null),
    anilist: z.object({ isAdult: z.boolean(), title: z.object({ romaji: z.string().max(256) }) }),
});
const resultSchema = z.object({ error: z.literal(""), result: z.array(matchSchema).max(100) });

// Never pass through result URLs, filenames, raw error strings or thumbnails.
export function sceneMatches(value: unknown): Scene[] {
    const { result } = resultSchema.parse(value);
    return result.map((match) => ({
        work:
            !match.anilist.isAdult && /^[\p{L}\p{M}\p{N} &!?',:()〜・-]{1,100}$/u.test(match.anilist.title.romaji) ? match.anilist.title.romaji : "",
        episode: match.episode ?? -1,
        seconds: Math.floor(match.from),
        similarity: match.similarity,
    }));
}

export async function traceMoe(image: InlineImage, crop: boolean, signal: AbortSignal, send = fetch): Promise<Scene[]> {
    const form = new FormData();
    form.append("image", new Blob([Buffer.from(image.data, "base64")], { type: image.mediaType }), "frame.webp");
    const response = await send(`https://api.trace.moe/search?anilistInfo&cutBorders=${crop ? 1 : 0}`, {
        method: "POST",
        body: form,
        redirect: "error",
        signal,
    });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Scene search failed");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body) {
        total += chunk.length;
        if (total > 256_000) throw new Error("Oversize result");
        chunks.push(chunk);
    }
    return sceneMatches(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
