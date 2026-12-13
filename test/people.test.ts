import { describe, expect, it } from "vitest";
import { currentRelationship, updateRelationship } from "../src/body/relationships.ts";
import { NO_LINKS, People, peopleSchema } from "../src/control/people.ts";
import { ControlState, MemoryControlStore } from "../src/control/state.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { type MemoryDraft, MemoryStore } from "../src/memory/store.ts";

const PEOPLE = new People([{ name: "土豆", ids: ["qq:1", "discord:2"], note: "老朋友" }]);

function draft(overrides: Partial<MemoryDraft> = {}): MemoryDraft {
    return {
        scope: "qq:group",
        kind: "fact",
        subject: "qq:1",
        attributedTo: "qq:1",
        gist: "something",
        detail: "",
        importance: 0.5,
        salience: 0.1,
        confidence: 0.8,
        embedding: undefined,
        embeddingModel: null,
        sources: [{ messageId: "m1", speaker: "qq:1" }],
        createdAt: 0,
        ...overrides,
    };
}

describe("People", () => {
    it("applies only directly shared pool defaults and falls back per label", () => {
        const defaults = { personal: "none", school: "filtered", music: "speakerOnly" } as const;
        const mode = (labels: string[]) => PEOPLE.contextMode("qq:1", labels, "filtered", defaults);
        expect(mode([])).toBe("none");
        expect(mode(["personal"])).toBe("none");
        expect(mode(["personal", "school"])).toBe("filtered");
        expect(mode(["friends", "personal"])).toBe("filtered");
        expect(mode(["music", "personal"])).toBe("speakerOnly");
    });

    it("keeps explicit restrictions and uses speakerOnly when that is the only personal rule", () => {
        const people = new People([
            {
                name: "a",
                ids: ["qq:1", "discord:2"],
                contextPools: { privateCircle: "none", friends: "full", school: "filtered", personal: "speakerOnly" },
            },
        ]);
        const mode = (...labels: string[]) => people.contextMode("discord:2", labels, "filtered", { personal: "none" });
        expect(mode("personal")).toBe("speakerOnly");
        expect(mode("personal", "friends")).toBe("full");
        expect(mode("school", "personal")).toBe("filtered");
        expect(mode("friends", "school", "personal")).toBe("filtered");
        expect(mode("personal", "privateCircle", "friends")).toBe("none");
    });

    it("treats every linked account as one person", () => {
        expect(PEOPLE.accountsOf("discord:2")).toEqual(["qq:1", "discord:2"]);
        expect(PEOPLE.personOf("discord:2")).toBe(PEOPLE.personOf("qq:1"));
        expect(PEOPLE.nameOf("discord:2")).toBe("土豆");
        expect(PEOPLE.noteOf("qq:1")).toBe("老朋友");
    });

    it("rejects a time zone that doesn't exist", () => {
        expect(peopleSchema.safeParse([{ name: "a", ids: ["qq:1"], timezone: "Mars/Olympus" }]).success).toBe(false);
        expect(peopleSchema.safeParse([{ name: "a", ids: ["qq:1"], timezone: "Asia/Tokyo" }]).success).toBe(true);
    });

    it("leaves an unlisted account as its own person", () => {
        expect(PEOPLE.accountsOf("qq:9")).toEqual(["qq:9"]);
        expect(PEOPLE.personOf("qq:9")).toBe("qq:9");
        expect(PEOPLE.nameOf("qq:9")).toBeUndefined();
    });

    it("rejects an account listed under two people", () => {
        const result = peopleSchema.safeParse([
            { name: "a", ids: ["qq:1"] },
            { name: "b", ids: ["qq:1"] },
        ]);
        expect(result.success).toBe(false);
    });

    it("rejects an ID without a platform", () => {
        expect(peopleSchema.safeParse([{ name: "a", ids: ["12345"] }]).success).toBe(false);
    });

    it("rejects an alias that could mean two people", () => {
        const a = { name: "a", ids: ["qq:1"], aliases: ["Potato"] };
        expect(peopleSchema.safeParse([a, { name: "b", ids: ["qq:2"], aliases: ["potato"] }]).success).toBe(false);
        expect(peopleSchema.safeParse([a, { name: "potato", ids: ["qq:2"] }]).success).toBe(false);
    });

    it("rejects a one-character alias", () => {
        expect(peopleSchema.safeParse([{ name: "a", ids: ["qq:1"], aliases: ["薯"] }]).success).toBe(false);
    });

    it("accepts aliases that only repeat within one person", () => {
        expect(peopleSchema.safeParse([{ name: "土豆", ids: ["qq:1"], aliases: ["土豆", "薯仔", "薯仔"] }]).success).toBe(true);
    });
});

describe("opting out with linked accounts", () => {
    const state = () => new ControlState({ clock: new ManualClock(), store: new MemoryControlStore(), people: PEOPLE });

    it("covers every account, whichever one opted out", () => {
        const control = state();
        control.optOut("discord:2");
        expect(control.isOptedOut("qq:1")).toBe(true);
        expect(control.isOptedOut("discord:2")).toBe(true);
    });

    it("is undone from any account", () => {
        const control = state();
        control.optOut("discord:2");
        control.optIn("qq:1");
        expect(control.isOptedOut("discord:2")).toBe(false);
    });
});

describe("forgetting a linked person", () => {
    it("removes what came from every account and what others said about any of their names", () => {
        const store = new MemoryStore(":memory:");
        store.addMemory(draft());
        store.addMemory(
            draft({ scope: "discord:g", subject: "discord:2", attributedTo: "discord:2", sources: [{ messageId: "m2", speaker: "discord:2" }] }),
        );
        store.addMemory(draft({ kind: "claim", subject: "name:土豆", attributedTo: "qq:7", sources: [{ messageId: "m3", speaker: "qq:7" }] }));
        const unrelated = store.addMemory(draft({ subject: "qq:7", attributedTo: "qq:7", sources: [{ messageId: "m4", speaker: "qq:7" }] }));
        expect(store.forgetImpact("discord:2", PEOPLE).memories).toBe(3);
        expect(store.forgetUser("discord:2", PEOPLE)).toBe(3);
        expect(store.all().map((memory) => memory.id)).toEqual([unrelated]);
    });

    it("removes what others said about them under an alias, whatever its case", () => {
        const people = new People([{ name: "土豆", ids: ["qq:1"], aliases: ["薯仔", "potato"] }]);
        const store = new MemoryStore(":memory:");
        for (const [i, subject] of ["name:薯仔", "name:Potato"].entries()) {
            store.addMemory(draft({ kind: "claim", subject, attributedTo: "qq:7", sources: [{ messageId: `m${i}`, speaker: "qq:7" }] }));
        }
        const unrelated = store.addMemory(
            draft({ kind: "claim", subject: "name:番茄", attributedTo: "qq:7", sources: [{ messageId: "m9", speaker: "qq:7" }] }),
        );
        expect(store.forgetUser("qq:1", people)).toBe(2);
        expect(store.all().map((memory) => memory.id)).toEqual([unrelated]);
    });

    it("clears relationships on every account", () => {
        const store = new MemoryStore(":memory:");
        updateRelationship(store, "qq:group", "qq:1", 1, true, 0, PEOPLE);
        updateRelationship(store, "discord:g", "discord:2", 1, true, 1, PEOPLE);
        store.forgetUser("qq:1", PEOPLE);
        expect(store.relationshipsOf(["qq:1", "discord:2"])).toEqual([]);
    });
});

describe("relationships across linked accounts", () => {
    it("carries from one platform to the other", () => {
        const store = new MemoryStore(":memory:");
        updateRelationship(store, "qq:group", "qq:1", -1, true, 0, PEOPLE);
        expect(currentRelationship(store, "discord:2", 0, PEOPLE).affinity).toBeCloseTo(-0.15);
    });

    it("stays separate without a link", () => {
        const store = new MemoryStore(":memory:");
        updateRelationship(store, "qq:group", "qq:1", -1, true, 0, NO_LINKS);
        expect(currentRelationship(store, "discord:2", 0, NO_LINKS).affinity).toBe(0);
    });

    it("keeps the highest familiarity when older rows disagree", () => {
        const store = new MemoryStore(":memory:");
        store.saveRelationship({ channel: "qq:group", userKey: "qq:1", familiarity: 0.8, affinity: 0, updatedAt: 0, gainDay: 0, dayGain: 0 });
        store.saveRelationship({ channel: "discord:g", userKey: "discord:2", familiarity: 0.2, affinity: 0, updatedAt: 5, gainDay: 0, dayGain: 0 });
        expect(currentRelationship(store, "discord:2", 5, PEOPLE).familiarity).toBe(0.8);
    });
});
