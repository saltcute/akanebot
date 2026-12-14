import type { GateFeatures } from "../src/gate/features.ts";
import type { Persona } from "../src/persona/schema.ts";
import type { Report } from "../src/skills/research.ts";
export const reportFixture: Report = {
    service: "Public index",
    decision: "candidate",
    sources: ["https://example.com/docs"],
    evidence: "Generic result",
    requiredAccess: "none",
    dataSent: "query",
    costAndRetention: "unknown",
    unresolved: "quota",
    connector: "example",
    mockTests: "test",
};

export const programFixture = {
    ...reportFixture,
    program: { script: "read -r value\nprintf '%s' \"$value\"", exampleInput: "public example", exampleOutput: "public example" },
    programTest: "passed" as const,
};
export const lookupFixture = {
    ...reportFixture,
    decision: "candidate" as const,
    sources: ["https://docs.example.com/guide"],
    lookup: {
        endpoint: "https://api.example.com/repos/{input}",
        input: "repository" as const,
        auth: "none" as const,
        fields: [{ label: "Stars", path: "stats.stars", expected: "42" }],
        exampleInput: "test/project",
        exampleJson: JSON.stringify({ stats: { stars: 42 } }),
    },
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
    reactions: { discord: ["👍", "😭"], qq: { thumbs: 76, "👍": 128077 } },
    savedImages: { taste: "", pickiness: 0.7, useRate: 0, requestRate: 0, maxKept: 200 },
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
        asksToSearch: false,
        isExplicit: false,
        ...overrides,
    };
}
