import type { GateFeatures } from "../src/gate/features.ts";
import type { Persona } from "../src/persona/schema.ts";
import type { Report } from "../src/skills/research.ts";
export const skillFixture = {
    name: "Video info",
    summary: "Reads a public video's title and description from its ID.",
    whenToUse: "Someone asks about a video by its ID.",
    input: { description: "A video ID", pattern: "BV[0-9A-Za-z]{10}", adult: "" },
    examples: [{ input: "BV1xx411c7mD", expect: ["Example title"], status: "found" as const }],
    script: "read -r id\nprintf 'Example title for %s' \"$id\"",
};
export const reportFixture: Report = {
    decision: "ready",
    skill: skillFixture,
    keys: [],
    evidence: "Ran it on two public videos.",
    blocker: "",
    network: "api.example.com receives the ID",
    terms: "None noted",
    sources: ["https://example.com/docs"],
    checks: [{ input: "BV1xx411c7mD", passed: true, detail: "Example title for BV1xx411c7mD" }],
};
export const blockedFixture: Report = {
    ...reportFixture,
    decision: "blocked",
    skill: null,
    blocker: "Needs an API key.",
    checks: [],
};
export const providerFixture = {
    service: "Test index",
    documentation: "https://images.example.com/docs",
    terms: "Synthetic test provider",
    adapter: {
        endpoint: "https://images.example.com/find",
        fileField: "image",
        fields: [{ name: "output", value: "json" }],
        auth: "none" as const,
        results: "matches",
        label: "data.name",
        score: "similarity",
        scale: "percent" as const,
        example: JSON.stringify({ matches: [{ data: { name: "Example Work" }, similarity: 96 }] }),
    },
};

export const PERSONA: Persona = {
    name: "小茜",
    aliases: ["akane"],
    timezone: "Asia/Shanghai",
    schedule: { sleep: { weekday: "01:30-08:40", weekend: "03:00-11:30" }, busy: [] },
    talkativeness: 0.35,
    stubbornness: 0.7,
    ignoreDirectAsks: 0.2,
    forgetfulness: 0.4,
    socialBattery: 60,
    maxCharsRead: 280,
    search: { curiosity: 0.3, dailyCap: 5 },
    links: { curiosity: 0, dailyCap: 0 },
    skills: { dataStructures: 3, web: 4, mathProofs: 2 },
    slipRate: 0.25,
    maxCodeLines: 12,
    lowEffort: 0,
    repeatRate: 0,
    reactions: { discord: ["👍", "😭"], qq: { thumbs: 76, "👍": 128077 }, telegram: ["👍", "🤔"] },
    savedImages: { taste: "", pickiness: 0.7, useRate: 0, requestRate: 0, maxKept: 200 },
    voice: { whim: 0, requestRate: 0, dailyCap: 0, maxChars: 150 },
    dailyLife: [],
    prose: "# Who I am\n小茜",
};

export function features(overrides: Partial<GateFeatures> = {}): GateFeatures {
    return {
        addressedToMe: "no",
        topic: "chat",
        interest: 0.5,
        canFollow: true,
        someoneAlreadyAnswered: false,
        isTechnical: false,
        domain: "other",
        difficulty: 1,
        highStakes: false,
        affinityChange: 0,
        lookUp: "",
        quickReaction: "",
        safeToRepeat: true,
        aboutPicture: false,
        asksForPicture: false,
        asksForVoice: false,
        asksToSearch: false,
        isExplicit: false,
        useSkill: "",
        skillInput: "",
        ...overrides,
    };
}

/** One Ogg page holding `data`, cut into packets by `lacing`. The checksum stays zero, since nothing here checks it. */
export function oggPage(lacing: readonly number[], data: Uint8Array, granule: bigint, sequence: number): Uint8Array {
    const page = new Uint8Array(27 + lacing.length + data.length);
    const view = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53], 0);
    view.setBigInt64(6, granule, true);
    view.setUint32(14, 1, true);
    view.setUint32(18, sequence, true);
    page[26] = lacing.length;
    page.set(lacing, 27);
    page.set(data, 27 + lacing.length);
    return page;
}

/** The two header packets of a mono Ogg Opus stream, each on its own page. */
export function opusHeaders(preSkip = 312): Uint8Array[] {
    const head = new Uint8Array(19);
    head.set(new TextEncoder().encode("OpusHead"));
    head[8] = 1;
    head[9] = 1;
    new DataView(head.buffer).setUint16(10, preSkip, true);
    new DataView(head.buffer).setUint32(12, 48_000, true);
    const tags = new Uint8Array(16);
    tags.set(new TextEncoder().encode("OpusTags"));
    return [oggPage([19], head, 0n, 0), oggPage([16], tags, 0n, 1)];
}

/** A mono Ogg Opus recording of 20 ms packets of these sizes, each under 255 bytes, on one page after the headers. */
export function oggOpus(sizes: readonly number[], preSkip = 312): Uint8Array {
    const audio = oggPage(sizes, new Uint8Array(sizes.reduce((total, size) => total + size, 0)), BigInt(preSkip + sizes.length * 960), 2);
    return Buffer.concat([...opusHeaders(preSkip), audio]);
}
