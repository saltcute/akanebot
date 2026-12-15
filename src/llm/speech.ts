import { z } from "zod";
import type { VoiceFormat } from "../adapters/types.ts";
import type { Usage } from "./backend.ts";
import { FishSpeech, fishSpeechConfigSchema } from "./fish.ts";

export const speechConfigSchema = z
    .discriminatedUnion("type", [z.strictObject({ type: z.literal("none") }), fishSpeechConfigSchema])
    .default({ type: "none" });

export type SpeechConfig = z.infer<typeof speechConfigSchema>;

/** One voice message, recorded in the format the platform takes. */
export type SpeechRequest = { text: string; format: VoiceFormat; signal: AbortSignal };

/** `mime` is what the audio turned out to be, which a platform checks before posting it as a voice message. */
export type SpeechResult = { kind: "ok"; audio: Uint8Array; mime: string } | { kind: "error"; retryable: boolean; detail?: string };

/** A stretch of a voice message as she wrote it: words she says, or a cue for how she says them, without its markup. */
export type SpokenPart = { text: string; cue: boolean };

/**
 * How the words she writes for her voice can say how they're said. Each voice writes this its own way, so the reply model
 * is told by the backend that reads them, and the same backend takes them out again.
 */
export type SpeechCues = {
    /** Told to the reply model when she might talk, after the description of how to write for her voice. */
    guidance: string;
    /** The words alone, for her own record of what she said and for anything she ends up typing instead. */
    strip(text: string): string;
    /** Words and cues in order, for the operator to see how she said it. */
    parts(text: string): SpokenPart[];
};

/** Turns what she wrote into her voice. Separate from LlmBackend, since only a few vendors do it and it returns sound, not text. */
export interface SpeechBackend {
    readonly cues: SpeechCues;
    synthesize(request: SpeechRequest): Promise<SpeechResult>;
}

/** What a recording costs, in the units config prices it by. */
export type SpeechUsageListener = (usage: Usage, model: string) => void;

/** Undefined when no voice is configured, and then she only ever types. */
export function createSpeechBackend(
    config: SpeechConfig,
    env: Readonly<Record<string, string | undefined>>,
    onUsage: SpeechUsageListener,
): SpeechBackend | undefined {
    if (config.type === "none") return undefined;
    return new FishSpeech({ ...config, apiKey: env[config.apiKeyEnv] ?? "", onUsage });
}

/** The environment variable a configured voice needs, if it's empty. */
export function missingSpeechKey(config: SpeechConfig, env: Readonly<Record<string, string | undefined>>): string | undefined {
    return config.type === "fish" && !env[config.apiKeyEnv] ? config.apiKeyEnv : undefined;
}

/** What the operator may see of it. The voice is someone's model on the vendor's site, so only the type and model come out. */
export function describeSpeechConfig(config: SpeechConfig) {
    return config.type === "none" ? { type: config.type } : { type: config.type, model: config.model };
}
