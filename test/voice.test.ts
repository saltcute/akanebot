import { describe, expect, it } from "vitest";
import { oggOpusShape } from "../src/adapters/ogg.ts";
import type { Adapter, OutgoingVoice } from "../src/adapters/types.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { DecisionTrace } from "../src/lib/trace.ts";
import { audioMime } from "../src/llm/audio.ts";
import { FISH_CUES, FishSpeech, fishSpeechConfigSchema } from "../src/llm/fish.ts";
import { createSpeechBackend, describeSpeechConfig, missingSpeechKey, speechConfigSchema } from "../src/llm/speech.ts";
import { toBursts } from "../src/reply/bursts.ts";
import { SendGuard } from "../src/reply/guards.ts";
import { renderOwnVoice } from "../src/reply/prompt.ts";
import { forVoice, spokenLength, voiceChance, voiceNote, voiceRequestNote, withoutCues } from "../src/reply/voice.ts";
import { oggOpus, oggPage, opusHeaders } from "./fixtures.ts";

const FISH = fishSpeechConfigSchema.parse({ type: "fish", model: "s3-pro", voice: "voice-id" });
const MP3 = Uint8Array.of(0x49, 0x44, 0x33, 4, 0, 0);
// biome-ignore lint/style/useNamingConvention: an environment variable's name
const KEY = { FISH_API_KEY: "k" };

type Sent = { url: string; init: RequestInit };

function fish(respond: () => Response | Promise<Response>, options: Record<string, unknown> = {}) {
    const sent: Sent[] = [];
    const usage: [number, string][] = [];
    const speech = new FishSpeech({
        ...FISH,
        options,
        apiKey: "secret",
        onUsage: (spent, model) => usage.push([spent.inputTokens, model]),
        fetch: (async (url: string, init: RequestInit) => {
            sent.push({ url, init });
            return respond();
        }) as typeof fetch,
    });
    return { speech, sent, usage };
}

describe("Fish Audio", () => {
    it("asks for her voice by model and voice ID, with the text and format she gave, whatever config adds", async () => {
        const { speech, sent, usage } = fish(() => new Response(MP3), { latency: "normal", format: "wav", text: "not hers" });
        const result = await speech.synthesize({ text: "[sighing] 好吧", format: "mp3", signal: new AbortController().signal });
        expect(result).toEqual({ kind: "ok", audio: MP3, mime: "audio/mpeg" });
        expect(sent[0]?.url).toBe("https://api.fish.audio/v1/tts");
        expect(sent[0]?.init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer secret", model: "s3-pro" });
        expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
            latency: "normal",
            text: "[sighing] 好吧",
            // biome-ignore lint/style/useNamingConvention: Fish Audio's field
            reference_id: "voice-id",
            format: "mp3",
        });
        // Billed by the UTF-8 byte: ten for the cue and space, six for the two characters.
        expect(usage).toEqual([[16, "s3-pro"]]);
    });

    it("says what the recording turned out to be, whatever was asked for", async () => {
        const { speech } = fish(() => new Response(oggOpus([10])));
        expect(await speech.synthesize({ text: "hi", format: "opus", signal: new AbortController().signal })).toMatchObject({ mime: "audio/ogg" });
    });

    it("reports failures without throwing, and which are worth trying again", async () => {
        const signal = new AbortController().signal;
        const busy = fish(() => new Response('{"status":429,"message":"Too many requests"}', { status: 429 }));
        expect(await busy.speech.synthesize({ text: "hi", format: "mp3", signal })).toMatchObject({ kind: "error", retryable: true, detail: /^429/ });
        expect(busy.usage).toEqual([]);
        const unpaid = fish(() => new Response("{}", { status: 402 }));
        expect(await unpaid.speech.synthesize({ text: "hi", format: "mp3", signal })).toMatchObject({ kind: "error", retryable: false });
        const empty = fish(() => new Response(new Uint8Array()));
        expect(await empty.speech.synthesize({ text: "hi", format: "mp3", signal })).toMatchObject({ kind: "error", detail: "no audio" });
        const down = fish(() => Promise.reject(new Error("socket hang up")));
        expect(await down.speech.synthesize({ text: "hi", format: "mp3", signal })).toMatchObject({ kind: "error", retryable: true });
    });

    it("stops when the reply does", async () => {
        const controller = new AbortController();
        const { speech } = fish(() => {
            controller.abort();
            return Promise.reject(new Error("aborted"));
        });
        expect(await speech.synthesize({ text: "hi", format: "mp3", signal: controller.signal })).toEqual({
            kind: "error",
            retryable: false,
            detail: "aborted",
        });
    });

    it("takes out the cues and leaves the words, code-like brackets included", () => {
        expect(FISH_CUES.strip("[laughing] 不是吧 [sighing] 行吧")).toBe("不是吧 行吧");
        expect(FISH_CUES.strip("好 [break] ，我知道了 [long-break]。")).toBe("好，我知道了。");
        expect(FISH_CUES.strip("[laughing nervously] I mean it. <whisper>go on</whisper>")).toBe("I mean it. go on");
        expect(FISH_CUES.strip("arr[i] and [1] and [链接]")).toBe("arr[i] and [1] and [链接]");
        expect(FISH_CUES.strip("[still half asleep, voice low][soft tone] 早… [yawning] 几点了")).toBe("早… 几点了");
        expect(FISH_CUES.guidance).toContain("[gasping]");
        expect(FISH_CUES.guidance).toContain("start nearly every sentence with one");
        expect(FISH_CUES.guidance).toContain("[walking outside, a bit out of breath]");
    });

    it("splits what she wrote into words and cues, for the operator to see how she said it", () => {
        expect(FISH_CUES.parts("[laughing] 不是吧 [slightly sad] 行吧")).toEqual([
            { text: "laughing", cue: true },
            { text: "不是吧", cue: false },
            { text: "slightly sad", cue: true },
            { text: "行吧", cue: false },
        ]);
        expect(FISH_CUES.parts("I'm fine. <whisper>Go on</whisper> arr[i]")).toEqual([
            { text: "I'm fine.", cue: false },
            { text: "whisper", cue: true },
            { text: "Go on", cue: false },
            { text: "arr[i]", cue: false },
        ]);
        expect(FISH_CUES.parts("[lying in bed, keeping quiet][whispering] 别吵")).toEqual([
            { text: "lying in bed, keeping quiet", cue: true },
            { text: "whispering", cue: true },
            { text: "别吵", cue: false },
        ]);
        expect(FISH_CUES.parts("")).toEqual([]);
    });

    it("is configured by model and voice, with a key from the environment", () => {
        expect(FISH).toMatchObject({ apiKeyEnv: "FISH_API_KEY", baseUrl: "https://api.fish.audio", options: {} });
        expect(fishSpeechConfigSchema.safeParse({ type: "fish", model: "s1", voice: "v" }).success).toBe(false);
        expect(speechConfigSchema.parse(undefined)).toEqual({ type: "none" });
        expect(missingSpeechKey(FISH, {})).toBe("FISH_API_KEY");
        expect(missingSpeechKey(FISH, KEY)).toBeUndefined();
        expect(missingSpeechKey({ type: "none" }, {})).toBeUndefined();
        expect(createSpeechBackend({ type: "none" }, {}, () => {})).toBeUndefined();
        expect(createSpeechBackend(FISH, KEY, () => {})).toBeInstanceOf(FishSpeech);
        expect(describeSpeechConfig(FISH)).toEqual({ type: "fish", model: "s3-pro" });
    });
});

describe("recordings", () => {
    it("are recognized by their first bytes", () => {
        expect(audioMime(oggOpus([10]))).toBe("audio/ogg");
        expect(audioMime(MP3)).toBe("audio/mpeg");
        expect(audioMime(Uint8Array.of(0xff, 0xfb, 0x90))).toBe("audio/mpeg");
        expect(audioMime(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3))).toBe("audio/webm");
        expect(audioMime(Uint8Array.of(1, 2, 3))).toBe("application/octet-stream");
    });

    it("read as Ogg Opus give how long they play, less the pre-skip, and a waveform from their packet sizes", () => {
        const shape = oggOpusShape(oggOpus([3, 3, 100, 200, 100, 3], 312));
        expect(shape?.seconds).toBeCloseTo(0.12);
        expect([...Buffer.from(shape?.waveform ?? "", "base64")]).toEqual([0, 0, 126, 255, 126, 0]);
    });

    it("never have more than 256 points of waveform", () => {
        // A page holds at most 255 packets, so 600 take three.
        const pages = [0, 1, 2].map((page) => {
            const sizes = Array.from({ length: 200 }, (_, index) => 10 + (index % 50));
            return oggPage(sizes, new Uint8Array(sizes.reduce((total, size) => total + size, 0)), BigInt((page + 1) * 200 * 960), page + 2);
        });
        const shape = oggOpusShape(Buffer.concat([...opusHeaders(0), ...pages]));
        expect(Buffer.from(shape?.waveform ?? "", "base64")).toHaveLength(256);
        expect(shape?.seconds).toBeCloseTo(12);
    });

    it("follow a packet that carries on onto the next page", () => {
        const pages = [...opusHeaders(0), oggPage([20, 255], new Uint8Array(275), -1n, 2), oggPage([45, 20], new Uint8Array(65), 3n * 960n, 3)];
        const shape = oggOpusShape(Buffer.concat(pages));
        expect(shape?.seconds).toBeCloseTo(0.06);
        expect([...Buffer.from(shape?.waveform ?? "", "base64")]).toEqual([0, 255, 0]);
    });

    it("aren't read as Ogg Opus when they're anything else", () => {
        expect(oggOpusShape(MP3)).toBeUndefined();
        expect(oggOpusShape(Buffer.concat([oggPage([5], new TextEncoder().encode("Vorbi"), 0n, 0), oggOpus([10]).subarray(0)]))).toBeUndefined();
        expect(oggOpusShape(oggOpus([10]).subarray(0, 40))).toBeUndefined();
        expect(oggOpusShape(Buffer.concat(opusHeaders()))).toBeUndefined();
    });
});

describe("what she says out loud", () => {
    it("is her lines as one message, saying a name rather than pinging it and leaving out emoji", () => {
        expect(forVoice(["[laughing] @bob 你也太菜了 😭", "下次吧"])).toBe("[laughing] bob 你也太菜了 下次吧");
        expect(forVoice(["email me@x.com"])).toBe("email me@x.com");
    });

    it("is measured without its cues", () => {
        expect(spokenLength("[sighing] 好吧 [break] 行", FISH_CUES.strip)).toBe(4);
    });

    it("is typed without its cues when it doesn't go out as a voice message, and code is left alone", () => {
        expect(withoutCues(["[laughing] 哈哈", "[sighing]", "```\nx = a[i]\n```"], FISH_CUES.strip)).toEqual(["哈哈", "```\nx = a[i]\n```"]);
    });

    it("is remembered as words she said, and she never types that record herself", () => {
        expect(renderOwnVoice("好吧\n行")).toBe("[sent a voice message: 好吧 行]");
        expect(toBursts(["[sent a voice message: 好吧]", "嗯"])).toEqual(["嗯"]);
    });

    it("comes to mind as often as her persona and her day say, and more when she's asked", () => {
        const settings = { whim: 0.1, requestRate: 0.8, dailyCap: 5, maxChars: 100 };
        const day = { mood: 0, affinity: 0, battery: 1 };
        expect(voiceChance(settings, { ...day, requested: false })).toBeCloseTo(0.1);
        expect(voiceChance(settings, { ...day, requested: true })).toBeCloseTo(0.8);
        expect(voiceChance({ ...settings, whim: 0 }, { ...day, mood: 1, requested: false })).toBe(0);
        expect(voiceChance(settings, { ...day, battery: 0, requested: true })).toBe(0);
    });

    it("is explained to her with how her voice reads cues, and declining says she's typing", () => {
        const note = voiceNote(true, 120, FISH_CUES.guidance);
        expect(note).toContain("Someone asked you for a voice message");
        expect(note).toContain("set voice to true");
        expect(note).toContain("under 120 characters");
        expect(note).toContain("[laughing]");
        expect(note).toContain("what's going on with you right now");
        expect(voiceNote(false, 120, "")).toContain("in the mood to say this one out loud");
        expect(voiceRequestNote("unwilling")).toContain("don't act as if you sent one");
        expect(voiceRequestNote("unable")).toContain("can't send one right now");
    });
});

describe("SendGuard voice messages", () => {
    const channel = { platform: "cli", channelId: "group" } as const;
    const Limits = { bucketCapacity: 3, refillPerMinute: 6, shareWindow: 10, maxShare: 0.4, minShareSample: 5 };
    const voice: OutgoingVoice = { bytes: MP3, mime: "audio/mpeg" };

    function adapter(): Adapter & { voices: OutgoingVoice[] } {
        const voices: OutgoingVoice[] = [];
        return {
            platform: "cli",
            voices,
            start: async () => {},
            stop: async () => {},
            sendTyping: async () => {},
            send: async () => ({ messageId: "t" }),
            sendVoice: async (_channel, sent) => {
                voices.push(sent);
                return { messageId: "v1" };
            },
        };
    }

    const said = { words: "好吧", spoken: "[sighing] 好吧" };

    it("count as talking, and are traced by the words said and how she wrote them for her voice", async () => {
        const clock = new ManualClock();
        const trace = new DecisionTrace(clock);
        const guard = new SendGuard({ clock, trace, limits: Limits });
        const target = adapter();
        expect(await guard.sendVoice(target, channel, said, async () => voice)).toEqual({ kind: "sent", messageId: "v1" });
        expect(target.voices).toEqual([voice]);
        expect(trace.ofKind("send.sent")[0]?.detail).toEqual({ text: "(voice message: 好吧)", spoken: "[sighing] 好吧" });
        expect(guard.snapshot().tokens).toBe(2);
    });

    it("never ask for the recording in shadow mode", async () => {
        const clock = new ManualClock();
        const trace = new DecisionTrace(clock);
        const guard = new SendGuard({ clock, trace, limits: Limits, shadowChannels: new Set(["cli:group"]) });
        let recorded = false;
        const outcome = await guard.sendVoice(adapter(), channel, said, async () => {
            recorded = true;
            return voice;
        });
        expect(outcome).toEqual({ kind: "blocked", reason: "shadow" });
        expect(recorded).toBe(false);
        expect(trace.ofKind("send.shadow")[0]?.detail).toEqual({ text: "(voice message: 好吧)", spoken: "[sighing] 好吧" });
    });

    it("fail on a platform that can't send them", async () => {
        const clock = new ManualClock();
        const guard = new SendGuard({ clock, trace: new DecisionTrace(clock), limits: Limits });
        const { sendVoice: _, ...textOnly } = adapter();
        expect(await guard.sendVoice(textOnly, channel, said, async () => voice)).toMatchObject({ kind: "failed" });
    });
});
