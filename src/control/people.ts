import { z } from "zod";
import { isTimeZone } from "../persona/schema.ts";

export const contextPoolLabel = z.string().trim().min(1).max(64);
export const contextModeSchema = z.enum(["none", "filtered", "full", "speakerOnly"]);
export const contextPoolDefaultSchema = contextModeSchema.exclude(["full"]);
type ContextMode = z.infer<typeof contextModeSchema>;
export type ContextPoolDefault = z.infer<typeof contextPoolDefaultSchema>;
export type ContextPoolDefaults = Readonly<Record<string, ContextPoolDefault>>;

const personSchema = z.strictObject({
    /** What she knows them as, whatever their display name is today. */
    name: z.string().min(1),
    /** Every `platform:userId` this person uses. */
    ids: z.array(z.string().regex(/^[a-z]+:.+$/, "Expected platform:userId")).min(1),
    /** How she knows them, shown to her only while they are talking. Goes by account, so nobody can claim it with a nickname. */
    note: z.string().min(1).optional(),
    /** Other names people call them by. Two characters at least, since one would turn up inside unrelated words. */
    aliases: z.array(z.string().trim().min(2)).optional(),
    /** Their IANA zone, so their local time is worked out in code. Shown to her while they're in the conversation or someone there names them. */
    timezone: z.string().refine(isTimeZone, "Unknown time zone").optional(),
    /** An adult who wants explicit chat with her. Only a conversation where everyone talking has this goes to the `explicit` role. */
    explicit: z.boolean().optional(),
    /** Recent group context when replying to this person, by shared pool label. */
    contextPools: z.record(contextPoolLabel, contextModeSchema).optional(),
});

export type PersonEntry = z.infer<typeof personSchema>;

export const peopleSchema = z
    .array(personSchema)
    .superRefine((entries, context) => {
        const seen = new Set<string>();
        for (const id of entries.flatMap((entry) => entry.ids)) {
            if (seen.has(id)) context.addIssue({ code: "custom", message: `${id} is listed more than once, but an account can only be one person` });
            seen.add(id);
        }
        const aliasOwners = new Map<string, PersonEntry>();
        for (const entry of entries) {
            for (const alias of entry.aliases ?? []) {
                const owner = aliasOwners.get(alias.toLowerCase());
                if (owner && owner !== entry)
                    context.addIssue({ code: "custom", message: `${alias} is an alias of both ${owner.name} and ${entry.name}` });
                aliasOwners.set(alias.toLowerCase(), entry);
            }
        }
        for (const entry of entries) {
            const owner = aliasOwners.get(entry.name.toLowerCase());
            if (owner && owner !== entry) context.addIssue({ code: "custom", message: `${entry.name} is also an alias of ${owner.name}` });
        }
    })
    .default([]);

/**
 * Which accounts belong to the same person, as the operator declared it. An account nobody listed is simply its own person.
 * Links are looked up when needed and never written to the database, so editing the list needs no migration.
 */
export class People {
    #byAccount = new Map<string, PersonEntry>();

    constructor(entries: readonly PersonEntry[] = []) {
        for (const entry of entries) for (const id of entry.ids) this.#byAccount.set(id, entry);
    }

    entries(): readonly PersonEntry[] {
        return [...new Set(this.#byAccount.values())];
    }

    accountsOf(user: string): readonly string[] {
        return this.#byAccount.get(user)?.ids ?? [user];
    }

    /** The same value for all of someone's accounts. Only for comparing people, since it changes if the list is reordered. */
    personOf(user: string): string {
        return this.accountsOf(user)[0] ?? user;
    }

    nameOf(user: string): string | undefined {
        return this.#byAccount.get(user)?.name;
    }

    noteOf(user: string): string | undefined {
        return this.#byAccount.get(user)?.note;
    }

    timezoneOf(user: string): string | undefined {
        return this.#byAccount.get(user)?.timezone;
    }

    /** Whether the operator said this person may get explicit chat. Anyone unlisted may not. */
    allowsExplicit(user: string): boolean {
        return this.#byAccount.get(user)?.explicit === true;
    }

    /** Personal rules take precedence. A speaker-only pool extends continuity without limiting a shared circle. */
    contextMode(user: string, sharedPools: readonly string[], fallback: ContextPoolDefault, defaults: ContextPoolDefaults = {}): ContextMode {
        if (sharedPools.length === 0) return "none";
        const rules = this.#byAccount.get(user)?.contextPools;
        if (rules) {
            const modes = new Set(sharedPools.map((label) => rules[label]));
            if (modes.has("none")) return "none";
            if (modes.has("filtered")) return "filtered";
            if (modes.has("full")) return "full";
            if (modes.has("speakerOnly")) return "speakerOnly";
        }
        // A pool that grants nothing by default mustn't disable another pool both groups belong to.
        const modes = new Set(sharedPools.map((label) => (Object.hasOwn(defaults, label) ? defaults[label] : fallback)));
        if (modes.has("filtered")) return "filtered";
        return modes.has("speakerOnly") ? "speakerOnly" : "none";
    }

    aliasesOf(user: string): readonly string[] {
        return this.#byAccount.get(user)?.aliases ?? [];
    }
}

export const NO_LINKS = new People();
