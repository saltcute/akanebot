import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { privatePartnerKey } from "../adapters/types.ts";
import { NO_LINKS, type People } from "../control/people.ts";
import type { Clock } from "../lib/clock.ts";
import { checkpoints, finding } from "./checkpoints.ts";
import { type KeyValues, keyName, keyValue, MAX_KEYS, plainResult, type SkillStatus, type SkillTask, taskSchema, topicSchema } from "./research.ts";

export function reference(...ids: string[]) {
    return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}
// Guidance goes to the worker as the operator wrote it, unscreened: keeping secrets and personal details out of it is the operator's call.
// Only its shape is checked, since the worker's steering channel takes one line of at most 500 characters.
export const guidanceSchema = z
    .string()
    .trim()
    .min(2)
    .max(500)
    .refine((text) => !/[\p{Cc}\p{Cf}]/u.test(text));
export const skillKinds = z.enum(["program", "change", "image_source", "anime_scene"]);
export type SkillKind = z.infer<typeof skillKinds>;
export const controlSchema = z.enum(["guide", "remember", "resume", "stop", "status"]);
export const rememberApproach = "Prefer the approach from the previous findings when it still applies.";
export type Control = z.infer<typeof controlSchema>;
export const progressSchema = z.enum(["thinking", "search", "searched", "shell", "ran", "tool_failed", "testing", ...checkpoints]);
export type Progress = z.infer<typeof progressSchema>;
export type SessionKey = { id: number; run: number };
export type Phase = "queued" | "running" | "completed" | "failed" | "stopped" | "interrupted";
export const activePhase = (state: Phase) => state === "queued" || state === "running";
export type Origin = { room: string; owner: string; source: string };
export function origin(channel: string, account: string, id: string): Origin {
    return { room: reference(channel), owner: reference(account), source: reference(channel, id) };
}
/**
 * Which sessions a line can reach. A group reaches only what its author started there. A private chat reaches all they started
 * anywhere, as memories about someone come with them there. Nothing started in one chat is ever reachable from another group.
 */
export type SessionScope = Pick<Origin, "room" | "owner"> & { privateOwners?: readonly string[] };
export function sessionScope(channel: string, account: string, people: People = NO_LINKS): SessionScope {
    const scope = { room: reference(channel), owner: reference(account) };
    if (privatePartnerKey(channel) !== account) return scope;
    return { ...scope, privateOwners: people.accountsOf(account).map((id) => reference(id)) };
}
export function inScope(scope: SessionScope, s: Pick<Origin, "room" | "owner">): boolean {
    return scope.privateOwners ? scope.privateOwners.includes(s.owner) : s.owner === scope.owner && s.room === scope.room;
}

// Keep the original account on each session. Resolve linked owners before ordering and limiting the results.
function scopeParams(scope: SessionScope) {
    return [JSON.stringify(scope.privateOwners ?? [scope.owner]), scope.room, scope.privateOwners ? 1 : 0] as const;
}
/**
 * How a use of the program a session built went: a skill's own status, or crashed when it never reported back, as when the
 * sandbox couldn't start, or timeout.
 */
export type UseOutcome = SkillStatus | "crashed" | "timeout";
/** A use this recent is still what "it" means, like the focus on a session. */
export const RECENT_USE_MS = 30 * 60_000;
/** How many uses a session keeps. Each goes with the line it ran for. */
const KEPT_USES = 5;
type Entry = {
    seq: number;
    run: number;
    at: number;
    kind: Phase | Progress | "guide" | "remember" | "resume" | "used";
    text: string;
    source?: string;
    delivered?: boolean;
    outcome?: UseOutcome;
};
export type Session = SessionKey &
    Origin & {
        topic: string;
        skill: SkillKind;
        /** For a program: what the operator asked for and the input from their line to test on. */
        task?: string;
        example?: string;
        state: Phase;
        updated: number;
        entries: Entry[];
        lastSeq?: number;
        checkpoint: string;
        inheritedFrom?: string;
    };
const OUTCOMES: Record<UseOutcome, string> = {
    found: "found a result",
    empty: "found nothing that matches",
    invalid: "said the input doesn't work",
    unavailable: "said the site refused or isn't answering",
    error: "broke: the script exited with a code that isn't one of its statuses",
    crashed: "never reported back: the sandbox couldn't run it",
    timeout: "ran out of time",
};
/** A use as the worker reads it. Plain facts, then the untrusted reason and output. */
export function describeUse(use: { input: string; outcome: UseOutcome; reason?: string | undefined; text?: string | undefined }) {
    const reason = use.reason && plainResult(use.reason, 300);
    const text = use.text && plainResult(use.text, 400);
    return [
        `Input ${JSON.stringify(use.input)}: ${OUTCOMES[use.outcome]}.`,
        reason && `Its last line of stderr: ${reason}`,
        text && `It printed: ${text}`,
    ]
        .filter(Boolean)
        .join("\n");
}

const PHASES: readonly string[] = ["queued", "running", "completed", "failed", "stopped", "interrupted"] satisfies Phase[];
/** The newest use of the program since the work on it last changed phase, if it was at `since` or later. */
export function lastUse(s: Pick<Session, "entries">, since: number) {
    const latest = s.entries.findLast((e) => e.kind === "used" || PHASES.includes(e.kind));
    return latest?.kind === "used" && latest.at >= since ? latest : undefined;
}

/** What the worker builds for a session. One from before tasks were stored goes by its label. */
export function sessionTask(s: Pick<Session, "task" | "example" | "topic">): SkillTask {
    return { task: s.task ?? `Build a reusable ability for: ${s.topic}.`, ...(s.example ? { example: s.example } : {}) };
}

// Sessions from before skills were programs researched a "public lookup".
function decode(body: unknown): Session {
    const s = JSON.parse(String(body)) as Omit<Session, "skill"> & { skill: string };
    return { ...s, skill: s.skill === "public_lookup" ? "program" : (s.skill as Session["skill"]) };
}
export type LiveJob = {
    context: string;
    pending: () => { id: number; text: string }[];
    accepted: (id: number) => void;
    event: (event: Progress, detail?: string) => void;
};
export function publicSession(session: Session) {
    const { id, run, topic, skill, state, updated, entries } = session;
    const notes = entries.filter((e) => e.kind === "remember").map(({ seq, text }) => ({ seq, text }));
    return { id, run, topic, skill, state, updated, notes, entries: entries.slice(-100).map(({ source: _, ...entry }) => entry) };
}

export class SessionStore {
    #db: DatabaseSync;
    #clock: Clock;
    constructor(db: DatabaseSync, clock: Clock) {
        this.#db = db;
        this.#clock = clock;
        db.exec(`CREATE TABLE IF NOT EXISTS learningSessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL,owner TEXT NOT NULL,topic TEXT NOT NULL,updated INTEGER NOT NULL,body TEXT NOT NULL
        ); CREATE INDEX IF NOT EXISTS learningOwner ON learningSessions(room,owner,updated);
        CREATE TABLE IF NOT EXISTS learningFocus (
            room TEXT NOT NULL, owner TEXT NOT NULL, session INTEGER NOT NULL REFERENCES learningSessions(id) ON DELETE CASCADE,
            run INTEGER NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(room,owner)
        );
        CREATE TABLE IF NOT EXISTS learningKeys (
            session INTEGER NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(session,name)
        );`);
    }

    /**
     * A key the operator entered in the console for a program's work. Only that work's runs and the program it built get it.
     * False when the work is gone, isn't a program, or already has as many keys as a program can read.
     */
    setKey(id: number, name: string, value: string) {
        const s = this.get(id);
        const named = keyName.parse(name);
        if (s?.skill !== "program") return false;
        const others = this.keyNames(id).filter((other) => other !== named);
        if (others.length >= MAX_KEYS) return false;
        this.#db
            .prepare("INSERT OR REPLACE INTO learningKeys(session,name,value,updated) VALUES(?,?,?,?)")
            .run(id, named, keyValue.parse(value), this.#clock.now());
        return true;
    }
    removeKey(id: number, name: string) {
        return this.#db.prepare("DELETE FROM learningKeys WHERE session=? AND name=?").run(id, name).changes > 0;
    }
    /** Which keys are set, never what they are. */
    keyNames(id: number): string[] {
        return this.#db
            .prepare("SELECT name FROM learningKeys WHERE session=? ORDER BY name")
            .all(id)
            .map((row) => String(row.name));
    }
    /** The values, only for the learning worker to hand to a sandbox. */
    keys(id: number): KeyValues {
        return Object.fromEntries(
            this.#db
                .prepare("SELECT name,value FROM learningKeys WHERE session=? ORDER BY name")
                .all(id)
                .map((row) => [String(row.name), String(row.value)]),
        );
    }
    // Only an operator interaction changes focus. Tool activity in other sessions cannot steal it.
    // Focus is kept per chat, on a session that chat can reach.
    focus(ref: SessionScope & Pick<Origin, "source">, key: SessionKey) {
        this.#db
            .prepare(`INSERT OR REPLACE INTO learningFocus(room,owner,session,run,source,at)
            SELECT ?,?,id,?,?,? FROM learningSessions WHERE id=? AND owner IN (SELECT value FROM json_each(?))
            AND (room=? OR ?) AND json_extract(body,'$.run')=?`)
            .run(ref.room, ref.owner, key.run, ref.source, this.#clock.now(), key.id, ...scopeParams(ref), key.run);
    }
    focused(scope: SessionScope): Session | undefined {
        const row = this.#db
            .prepare(`SELECT s.body FROM learningFocus f JOIN learningSessions s
            ON s.id=f.session AND json_extract(s.body,'$.run')=f.run
            WHERE f.room=? AND f.owner=? AND f.at>?`)
            .get(scope.room, scope.owner, this.#clock.now() - 30 * 60_000);
        const s = row ? decode(row.body) : undefined;
        return s && inScope(scope, s) ? s : undefined;
    }
    clearFocus(channel: string) {
        this.#db.prepare("DELETE FROM learningFocus WHERE room=?").run(reference(channel));
    }
    get(id: number): Session | undefined {
        const row = this.#db.prepare("SELECT body FROM learningSessions WHERE id=?").get(id);
        return row ? decode(row.body) : undefined;
    }
    forSource(source: string, topic: string): Session | undefined {
        const row = this.#db
            .prepare("SELECT body FROM learningSessions WHERE topic=? AND json_extract(body,'$.source')=? ORDER BY id DESC LIMIT 1")
            .get(topic, source);
        return row ? decode(row.body) : undefined;
    }
    list(scope?: SessionScope): Session[] {
        const rows = scope
            ? this.#db
                  .prepare(
                      "SELECT body FROM learningSessions WHERE owner IN (SELECT value FROM json_each(?)) AND (room=? OR ?) ORDER BY updated DESC,id DESC LIMIT 12",
                  )
                  .all(...scopeParams(scope))
            : this.#db.prepare("SELECT body FROM learningSessions ORDER BY updated DESC,id DESC LIMIT 40").all();
        return rows.map((row) => decode(row.body));
    }
    // The worker and bot can both append events. Serialize the short read/modify/write transaction.
    #edit(key: SessionKey, change: (s: Session) => undefined | false) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const s = this.get(key.id);
            if (!s || s.run !== key.run || change(s) === false) {
                this.#db.exec("ROLLBACK");
                return;
            }
            s.updated = this.#clock.now();
            this.#db.prepare("UPDATE learningSessions SET updated=?,body=? WHERE id=?").run(s.updated, JSON.stringify(s), key.id);
            this.#db.exec("COMMIT");
            return s;
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }
    #append(s: Session, kind: Entry["kind"], text = "", source?: string) {
        // A deleted note may still have a worker acknowledgement in flight.
        const seq = (s.lastSeq ?? s.entries.at(-1)?.seq ?? 0) + 1;
        s.lastSeq = seq;
        s.entries.push({ seq, run: s.run, at: this.#clock.now(), kind, text, ...(source ? { source } : {}) });
        // Retain guidance even if the worker executes many commands.
        if (s.entries.length > 200) {
            const index = s.entries.findIndex((e) => !["guide", "remember", "resume"].includes(e.kind));
            if (index >= 0) s.entries.splice(index, 1);
        }
    }
    create(ref: Origin, skill: SkillKind, topic: string, goal?: SkillTask) {
        const task = goal && taskSchema.parse(goal);
        const s: Session = {
            ...ref,
            skill,
            topic: topicSchema.parse(topic),
            ...(task ? { task: task.task, ...(task.example ? { example: task.example } : {}) } : {}),
            state: "queued",
            run: 1,
            id: 0,
            updated: this.#clock.now(),
            entries: [],
            checkpoint: "",
        };
        const previous = this.#db
            .prepare(
                "SELECT id FROM learningSessions WHERE room=? AND owner=? AND topic=? AND json_extract(body,'$.skill')=? ORDER BY updated DESC,id DESC LIMIT 1",
            )
            .get(ref.room, ref.owner, topic, skill);
        const saved = previous ? this.get(Number(previous.id)) : undefined;
        this.#append(s, s.state);
        for (const e of saved?.entries.filter((item) => item.kind === "remember").slice(-10) ?? []) this.#append(s, "remember", e.text, e.source);
        if (saved?.checkpoint && s.entries.some((e) => e.kind === "remember" && e.text === rememberApproach)) {
            // Findings remain untrusted evidence. They are never promoted into operator instructions.
            s.checkpoint = saved.checkpoint;
            s.inheritedFrom = saved.inheritedFrom ?? saved.source;
        }
        // Use SQLite's own row ID to avoid using user input as an identifier.
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            s.id = Number(
                this.#db
                    .prepare("INSERT INTO learningSessions(room,owner,topic,updated,body) VALUES(?,?,?,?,?)")
                    .run(s.room, s.owner, s.topic, s.updated, "{}").lastInsertRowid,
            );
            this.#db.prepare("UPDATE learningSessions SET body=? WHERE id=?").run(JSON.stringify(s), s.id);
            this.#db.exec("COMMIT");
            return s;
        } catch (e) {
            this.#db.exec("ROLLBACK");
            throw e;
        }
    }
    updateNote(key: SessionKey, seq: number, previous: string, text: string | null) {
        return this.#edit(key, (s) => {
            const index = s.entries.findIndex((e) => e.kind === "remember" && e.seq === seq && e.text === previous);
            const entry = s.entries[index];
            if (!entry) return false;
            if (text === null) {
                s.lastSeq ??= s.entries.at(-1)?.seq ?? 0;
                s.entries.splice(index, 1);
            } else {
                // Preserve the source and delivery state. A worker may already have read this instruction.
                entry.text = guidanceSchema.parse(text);
            }
        });
    }
    add(key: SessionKey, kind: "guide" | "remember" | "resume", text: string, source?: string) {
        return this.#edit(key, (s) => {
            if (kind === "resume") {
                if (activePhase(s.state)) throw new Error("Already active");
                s.run++;
                s.state = "queued";
            }
            this.#append(s, kind, text ? guidanceSchema.parse(text) : "", source);
        });
    }
    /**
     * A use of the program this session built, so later work on it knows how it did. `source` is the line it ran for, and the
     * use goes when that line does. Only the last few are kept.
     */
    used(id: number, outcome: UseOutcome, text: string, source: string) {
        const s = this.get(id);
        if (!s) return;
        return this.#edit(s, (row) => {
            this.#append(row, "used", text.slice(0, 900), source);
            const entry = row.entries.at(-1);
            if (entry) entry.outcome = outcome;
            const uses = row.entries.filter((e) => e.kind === "used");
            const dropped = new Set(uses.slice(0, -KEPT_USES));
            row.entries = row.entries.filter((e) => !dropped.has(e));
        });
    }
    finish(key: SessionKey, state: Exclude<Phase, "queued" | "running">, summary = "") {
        return this.#edit(key, (s) => {
            if (!activePhase(s.state)) return;
            s.state = state;
            if (summary) s.checkpoint = summary.slice(0, 1800);
            this.#append(s, state, summary.slice(0, 1800));
        });
    }
    recover() {
        for (const row of this.#db.prepare("SELECT id FROM learningSessions").all()) {
            const s = this.get(Number(row.id));
            if (s && activePhase(s.state)) this.finish(s, "interrupted");
        }
    }
    forget(source: string) {
        this.#db.prepare("DELETE FROM learningFocus WHERE source=?").run(source);
        for (const row of this.#db.prepare("SELECT id,body FROM learningSessions WHERE instr(body,?)>0").all(source)) {
            const s = decode(row.body);
            if (s.source === source || s.inheritedFrom === source || s.entries.some((e) => e.source === source && e.kind !== "used")) {
                this.#db.prepare("DELETE FROM learningSessions WHERE id=?").run(s.id);
                this.#db.prepare("DELETE FROM learningKeys WHERE session=?").run(s.id);
                this.#db.prepare("DELETE FROM skills WHERE session=?").run(s.id);
                this.#db.prepare("DELETE FROM changes WHERE session=?").run(s.id);
                continue;
            }
            // A use of the program goes with its line. The program and the work on it stay.
            const entries = s.entries.filter((e) => e.source !== source);
            if (entries.length !== s.entries.length)
                this.#db.prepare("UPDATE learningSessions SET body=? WHERE id=?").run(JSON.stringify({ ...s, entries }), s.id);
        }
    }
    forgetOwner(owner: string) {
        this.#db.prepare("DELETE FROM learningKeys WHERE session IN (SELECT id FROM learningSessions WHERE owner=?)").run(owner);
        this.#db.prepare("DELETE FROM learningSessions WHERE owner=?").run(owner);
    }
    queued(key: SessionKey) {
        const s = this.get(key.id);
        return s && s.run === key.run && activePhase(s.state) ? s : undefined;
    }
    connect(key: SessionKey): LiveJob {
        const s = this.#edit(key, (row) => {
            if (row.state !== "queued") throw new Error("Inactive");
            row.state = "running";
            this.#append(row, "running");
        });
        if (!s) throw new Error("Missing session");
        // Reuse only this session's own last version, never another room's work on a topic with the same name.
        const prior =
            s.run > 1 && s.skill === "program"
                ? this.#db.prepare("SELECT report FROM skills WHERE session=? ORDER BY id DESC LIMIT 1").get(s.id)
                : undefined;
        const context = JSON.stringify({
            previousFindings: s.checkpoint,
            previousDraft: prior ? String(prior.report).slice(0, 24000) : undefined,
            previousGuidance: s.entries
                .filter((e) => e.run < s.run && e.text && ["guide", "resume"].includes(e.kind))
                .slice(-16)
                .map((e) => e.text),
            savedPreferences: s.entries
                .filter((e) => e.run < s.run && e.kind === "remember")
                .slice(-10)
                .map((e) => e.text),
            // "Check why it fails" means nothing to the worker without what happened.
            recentUses: s.entries.filter((e) => e.run < s.run && e.kind === "used").map((e) => e.text),
        });
        return {
            context,
            pending: () =>
                this.queued(key)
                    ?.entries.filter((e) => e.run === key.run && !e.delivered && e.text && ["guide", "remember", "resume"].includes(e.kind))
                    .map((e) => ({ id: e.seq, text: e.text })) ?? [],
            accepted: (id) =>
                this.#edit(key, (row) => {
                    const e = row.entries.find((item) => item.seq === id && item.run === key.run);
                    if (e && activePhase(row.state)) e.delivered = true;
                }),
            event: (event, detail) =>
                this.#edit(key, (row) => {
                    if (activePhase(row.state))
                        this.#append(
                            row,
                            progressSchema.parse(event),
                            event === "testing" || checkpoints.some((c) => c === event) ? finding(detail) : "",
                        );
                }),
        };
    }
}
