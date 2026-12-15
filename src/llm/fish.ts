// biome-ignore-all lint/style/useNamingConvention: the request body is Fish Audio's wire format
import { z } from "zod";
import { audioMime } from "./audio.ts";
import type { SpeechBackend, SpeechCues, SpeechRequest, SpeechResult, SpeechUsageListener, SpokenPart } from "./speech.ts";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_AUDIO_BYTES = 10_000_000;
const ERROR_DETAIL_CHARS = 300;

export const fishSpeechConfigSchema = z.strictObject({
    type: z.literal("fish"),
    /** Sent as the API's model header. */
    model: z
        .string()
        .min(1)
        .refine((model) => model !== "s1", { message: "s1 reads cues in parentheses, and she writes them in square brackets. Use s3-pro" }),
    /** The ID of the voice model on fish.audio that she speaks with. */
    voice: z.string().min(1),
    /** The name of the environment variable holding the key, so the key itself stays out of config. */
    apiKeyEnv: z.string().min(1).default("FISH_API_KEY"),
    baseUrl: z.url().default("https://api.fish.audio"),
    /** Sent as fields of every request, such as latency, prosody or mp3_bitrate. The text, voice and format are always set here. */
    options: z.record(z.string(), z.unknown()).default({}),
});

export type FishSpeechConfig = z.infer<typeof fishSpeechConfigSchema>;

/**
 * Directions and sounds in square brackets, which the S2 models and later read, from [sighing] to a few words on what she's
 * doing as she talks. Only English words, with the odd comma, count as one, so a bracket of code or Chinese stays.
 */
const CUE = /\[[A-Za-z][A-Za-z',. -]{1,80}\]/g;
/** Tags that change only the words they wrap. She isn't told about them, but a model that knows the API may write them. */
const SCOPED_TAG = /<\/?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>/gi;
/** Either kind, with what each says. A closing tag says nothing new, so it's dropped from the parts. */
const ANY_CUE = new RegExp(`${CUE.source}|${SCOPED_TAG.source}`, "gi");

export const FISH_CUES: SpeechCues = {
    guidance:
        "Direct how it sounds with cues in square brackets, in English whatever language you're speaking, and use them generously: start nearly every sentence with one, so the listener hears your tone move as you go. A cue can be a feeling, with how strong it is when that matters, like [happy], [slightly embarrassed], [very excited], [sarcastic], [annoyed], [bored], [curious], [relieved] or [teasing]; the way your voice comes out, like [whispering], [soft tone], [mumbling], [shouting], [in a hurry tone], [sleepy] or [voice cracking]; or the situation you're talking in, when it changes how you sound, like [still half asleep], [lying in bed, keeping quiet so my roommate doesn't wake up], [walking outside, a bit out of breath] or [mouth full]. Put up to three together, like [sleepy][soft tone], or say it in a few words, like [laughing nervously] or [trying not to laugh]. Sounds go right where they happen, like [laughing], [chuckling], [giggling], [sighing], [gasping], [groaning], [yawning], [sniffling] or [clear throat], and [break] or [long-break] is a pause. Square brackets are only ever for cues.",
    strip: (text) =>
        text
            .replace(CUE, " ")
            .replace(SCOPED_TAG, "")
            .replace(/[ \t]{2,}/g, " ")
            .replace(/ +([,.!?，。！？、…])/g, "$1")
            .trim(),
    parts: (text) => {
        const parts: SpokenPart[] = [];
        const words = (stretch: string) => {
            const trimmed = stretch.trim();
            if (trimmed) parts.push({ text: trimmed, cue: false });
        };
        let from = 0;
        for (const match of text.matchAll(ANY_CUE)) {
            words(text.slice(from, match.index));
            from = match.index + match[0].length;
            if (!match[0].startsWith("</")) parts.push({ text: match[0].slice(1, -1), cue: true });
        }
        words(text.slice(from));
        return parts;
    },
};

/**
 * Fish Audio's text to speech. Billed by the UTF-8 byte of what's read, so a recording's usage is its text in bytes, counted
 * as input tokens: config prices the model per million bytes.
 */
export class FishSpeech implements SpeechBackend {
    readonly cues = FISH_CUES;
    #config: FishSpeechConfig;
    #apiKey: string;
    #onUsage: SpeechUsageListener | undefined;
    #fetch: typeof fetch;

    constructor(options: FishSpeechConfig & { apiKey: string; onUsage?: SpeechUsageListener; fetch?: typeof fetch }) {
        const { apiKey, onUsage, fetch: fetcher, ...config } = options;
        this.#config = config;
        this.#apiKey = apiKey;
        this.#onUsage = onUsage;
        this.#fetch = fetcher ?? fetch;
    }

    async synthesize({ text, format, signal }: SpeechRequest): Promise<SpeechResult> {
        const { baseUrl, model, voice, options } = this.#config;
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        try {
            const response = await this.#fetch(`${baseUrl.replace(/\/+$/, "")}/v1/tts`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${this.#apiKey}`, model },
                body: JSON.stringify({ ...options, text, reference_id: voice, format }),
                signal: AbortSignal.any([signal, timeout]),
            });
            if (!response.ok) {
                const status = response.status;
                const retryable = status === 408 || status === 429 || status >= 500;
                return { kind: "error", retryable, detail: `${status}: ${(await response.text()).slice(0, ERROR_DETAIL_CHARS)}` };
            }
            if (Number(response.headers.get("content-length") ?? 0) > MAX_AUDIO_BYTES) return { kind: "error", retryable: false, detail: "too long" };
            const audio = new Uint8Array(await response.arrayBuffer());
            if (audio.byteLength === 0) return { kind: "error", retryable: true, detail: "no audio" };
            if (audio.byteLength > MAX_AUDIO_BYTES) return { kind: "error", retryable: false, detail: "too long" };
            this.#onUsage?.({ inputTokens: Buffer.byteLength(text, "utf8"), cachedInputTokens: 0, outputTokens: 0 }, model);
            return { kind: "ok", audio, mime: audioMime(audio) };
        } catch (error) {
            if (signal.aborted) return { kind: "error", retryable: false, detail: "aborted" };
            return { kind: "error", retryable: true, detail: timeout.aborted ? "timed out" : String(error) };
        }
    }
}
