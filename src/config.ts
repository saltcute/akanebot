import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { privateChannelId } from "./adapters/types.ts";
import { contextPoolDefaultSchema, contextPoolLabel, peopleSchema } from "./control/people.ts";
import { pricesSchema } from "./lib/cost.ts";
import { linksConfigSchema } from "./links/config.ts";
import { embedderConfigSchema } from "./llm/embedder.ts";
import { llmConfigSchema, roleTargetSchema } from "./llm/registry.ts";
import { searchConfigSchema } from "./llm/search.ts";
import { speechConfigSchema } from "./llm/speech.ts";
import { pacingSchema } from "./reply/timing.ts";

const contextPoolSchema = z.union([contextPoolLabel, z.array(contextPoolLabel).min(1)]).optional();
const learningAccount = z.string().regex(/^(discord|qq|telegram):[0-9]+$/);
const learningSwitches = { practice: z.boolean().default(false), traceMoe: z.boolean().default(false) };
const automatic = z.enum(["automatic", "disabled"]).default("automatic");
const approval = z.enum(["approval", "disabled"]).default("approval");
// automatic: a skill she wrote goes into use as soon as it passes its fresh-workspace run. approval: the operator approves it first.
const installation = z.enum(["approval", "automatic", "disabled"]).default("approval");
// Changes to her own source. approval: she can write them, and they only ever go on a branch once the operator commits them in the
// console. deploy: the operator can also deploy one from the console, which moves the checkout forward to it and restarts the bot,
// so only use it under a service manager that starts the bot again when it exits with an error.
const learningPermissions = z.strictObject({
    research: automatic,
    createSkills: automatic,
    installTools: installation,
    externalUploads: approval,
    selfChanges: z.enum(["approval", "deploy", "disabled"]).default("approval"),
    // Who can have her use what she learned. Only the listed operators can ever have her learn something or change herself.
    useSkills: z.enum(["operators", "everyone"]).default("operators"),
});

/**
 * Roles every message she reads can reach, so a missing one is caught at startup rather than mid-reply. `explicit`, `intent` and
 * `audit` are optional: without an audit, every draft goes out unchecked.
 */
const REQUIRED_ROLES = ["gate", "reply", "technical", "vision", "extract", "consolidate"];

const appConfigFields = z.strictObject({
    ...llmConfigSchema.shape,
    prices: pricesSchema,
    persona: z.string().min(1),
    learning: z
        .union([
            z.strictObject({ operators: z.array(learningAccount).min(1), enabled: z.boolean(), permissions: learningPermissions.prefault({}) }),
            z.strictObject({ operators: z.array(learningAccount).min(1), ...learningSwitches }),
            z
                .strictObject({ operator: learningAccount, ...learningSwitches })
                .transform(({ operator, ...settings }) => ({ ...settings, operators: [operator] })),
        ])
        .optional(),
    /** Reads and decides, but never posts anything. Applies to any group that doesn't set its own `shadow`. */
    shadow: z.boolean().default(true),
    timing: z
        .strictObject({
            quietMs: z.number().positive().default(3000),
            maxWaitMs: z.number().positive().default(15_000),
            candidateTtlMs: z.number().positive().default(180_000),
            windowSize: z.number().int().positive().default(40),
        })
        .prefault({}),
    pacing: pacingSchema.prefault({}),
    /** The most pictures from the chat she looks at again while writing one reply. They cost far more than text. 0 leaves her with descriptions only. */
    pictures: z
        .strictObject({
            perReply: z.number().int().min(0).max(10).default(3),
            /**
             * They're downloaded and shrunk to fit this many pixels on the long edge before she looks again. 0 sends them as they are,
             * except a Telegram picture, which has no address a model could open and is shrunk to 1024.
             */
            maxEdge: z.number().int().min(0).default(1024),
        })
        .prefault({}),
    limits: z
        .strictObject({
            bucketCapacity: z.number().positive().default(10),
            refillPerMinute: z.number().positive().default(6),
            shareWindow: z.number().int().positive().default(20),
            maxShare: z.number().min(0).max(1).default(0.4),
            minShareSample: z.number().int().positive().default(5),
        })
        .prefault({}),
    embedder: embedderConfigSchema,
    search: searchConfigSchema,
    /** The voice her voice messages are recorded in. Whether she ever talks is up to the persona's `voice`. */
    speech: speechConfigSchema,
    /** How she opens links people post. Whether she does at all is up to the persona's `links`. */
    links: linksConfigSchema,
    memory: z.strictObject({
        path: z.string().min(1).default("data/memory.db"),
        /** A conversation counts as over after this many minutes without anything attended. */
        segmentGapMinutes: z.number().positive().default(20),
        maxSegmentMessages: z.number().int().positive().default(60),
        rawRetentionDays: z.number().positive().default(30),
        dailyWritesPerUser: z.number().int().positive().default(30),
    }),
    control: z.strictObject({
        commandPrefix: z.string().min(1).default("/akanebot"),
        bots: z.array(z.string().regex(/^(qq|discord|telegram|cli):.+$/)).default([]),
        /** `platform:userId` of each person allowed to run admin commands. */
        admins: z.array(z.string().min(1)).default([]),
        /** Each pool inherits the global default unless named here. Full windows require an explicit personal rule. */
        contextPoolDefault: contextPoolDefaultSchema.default("filtered"),
        contextPoolDefaults: z.record(contextPoolLabel, contextPoolDefaultSchema).default({}),
        /** The agent acts only in groups listed here with `disclosed: true`. */
        groups: z
            .array(
                z.strictObject({
                    platform: z.enum(["discord", "qq", "telegram", "cli"]),
                    channelId: z.string().min(1),
                    disclosed: z.boolean(),
                    /** False walls the group off, so it neither adds to the memories groups share nor recalls them. */
                    shareMemory: z.boolean().default(true),
                    /** Only chats with a common label can receive recent conversation from this group. */
                    contextPool: contextPoolSchema,
                    /** Overrides the top-level `shadow` for this group. */
                    shadow: z.boolean().optional(),
                }),
            )
            .default([]),
        /**
         * One-on-one chats she answers, each named by the person on the other side. Anyone not listed here is ignored in private.
         * `shareMemory` is off unless set, so what's said in private stays there.
         */
        privateChats: z
            .array(
                z.strictObject({
                    platform: z.enum(["discord", "qq", "telegram"]),
                    userId: z.string().min(1),
                    disclosed: z.boolean(),
                    shareMemory: z.boolean().default(false),
                    /** Receive recent group context without sharing private messages or enabling shared memories. */
                    contextPool: contextPoolSchema,
                    shadow: z.boolean().optional(),
                }),
            )
            .default([]),
        statePath: z.string().min(1).default("data/control.json"),
    }),
    /** Links one person's accounts across platforms, and says how she knows them. */
    people: peopleSchema,
    dailyBudgetUsd: z.number().positive(),
    /** A OneBot 11 server such as NapCat, needed for any `qq` group. Its access token, if any, comes from ONEBOT_TOKEN. */
    qq: z.strictObject({ url: z.string().min(1) }).optional(),
    /** Keeps reply requests so `pnpm replay` can try other models on them. Captures stay in the memory database and are forgotten with what they show. */
    replay: z
        .strictObject({
            capture: z.boolean().default(false),
            /** Each is tried in place of the reply model, by the name given here. "original" means what she actually said. */
            candidates: z
                .record(z.string(), roleTargetSchema)
                .refine((candidates) => !("original" in candidates), { message: '"original" is reserved for what she actually said' })
                .default({}),
        })
        .prefault({}),
    /** The operator's web UI. The login token comes from AKANEBOT_WEB_TOKEN, or is generated at startup. */
    web: z
        .strictObject({
            enabled: z.boolean().default(true),
            host: z.string().min(1).default("127.0.0.1"),
            port: z.number().int().min(0).max(65_535).default(8787),
        })
        .prefault({}),
});

export const appConfigSchema = appConfigFields.superRefine((config, context) => {
    for (const role of REQUIRED_ROLES) {
        if (!(role in config.roles)) context.addIssue({ code: "custom", path: ["roles", role], message: `Every reply needs a "${role}" role` });
    }
});

export type AppConfig = z.infer<typeof appConfigSchema>;

/**
 * Every channel she may act in: the groups, then the private chats under their channel IDs. One that doesn't say follows the
 * top-level `shadow`, so it only goes live when the config says so.
 */
export function resolveGroups(config: Pick<AppConfig, "shadow" | "control">) {
    const privateChats = config.control.privateChats.map(({ userId, ...chat }) => ({ ...chat, channelId: privateChannelId(userId) }));
    return [...config.control.groups, ...privateChats].map((group) => ({ ...group, shadow: group.shadow ?? config.shadow }));
}

/** `config.yaml` is the maintainer's own copy. Without one, the tracked example applies. */
export function loadConfig(path?: string): { config: AppConfig; path: string } {
    const resolved = path ?? process.env.AKANEBOT_CONFIG ?? (existsSync("config.yaml") ? "config.yaml" : "config.example.yaml");
    const parsed = appConfigSchema.safeParse(parse(readFileSync(resolved, "utf8")));
    if (!parsed.success) throw new Error(`Invalid config in ${resolved}:\n${z.prettifyError(parsed.error)}`);
    return { config: parsed.data, path: resolved };
}
