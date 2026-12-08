import { NO_LINKS, type People } from "../control/people.ts";
import type { MemoryStore, RelationshipRow } from "../memory/store.ts";

export type Relationship = { familiarity: number; affinity: number };

const DAY_MS = 86_400_000;
const AFFINITY_HALF_LIFE_DAYS = 30;
const FAMILIARITY_ADDRESSED = 0.03;
const FAMILIARITY_PRESENT = 0.005;
/** The most one read can move her: the model's judgment runs from -1 to 1 and code scales it. Hurt lands harder than kindness. */
const MAX_STEP_UP = 0.05;
const MAX_STEP_DOWN = 0.15;
/** Flattery has limits: nobody can become a favourite in one afternoon. Grudges have no such cap. */
const MAX_DAILY_GAIN = 0.1;

const STRANGER: Relationship = { familiarity: 0, affinity: 0 };

function dayOf(now: number): number {
    return Math.floor(now / DAY_MS);
}

function faded(row: RelationshipRow, now: number): number {
    return row.affinity * 0.5 ** ((now - row.updatedAt) / DAY_MS / AFFINITY_HALF_LIFE_DAYS);
}

/** One body, so a person is the same person in every group. Each update starts from this, so the newest row always holds where they stand. */
function standingOf(store: MemoryStore, user: string, people: People): RelationshipRow | undefined {
    const rows = store.relationshipsOf(people.accountsOf(user)).sort((a, b) => b.updatedAt - a.updatedAt);
    const [newest] = rows;
    return newest && { ...newest, familiarity: Math.max(...rows.map((row) => row.familiarity)) };
}

/** Where a single group's row stands today. Only meaningful for display, since standing goes by person. */
export function fadedAffinity(row: RelationshipRow, now: number): number {
    return faded(row, now);
}

export function currentRelationship(store: MemoryStore, user: string, now: number, people: People = NO_LINKS): Relationship {
    const row = standingOf(store, user, people);
    return row ? { familiarity: row.familiarity, affinity: faded(row, now) } : STRANGER;
}

export function updateRelationship(
    store: MemoryStore,
    channel: string,
    user: string,
    /** A model's judgment, from -1 to 1. It only suggests; the scale and the daily cap are decided here. */
    change: number,
    addressed: boolean,
    now: number,
    people: People = NO_LINKS,
): void {
    save(store, channel, user, change, addressed ? FAMILIARITY_ADDRESSED : FAMILIARITY_PRESENT, now, people);
}

/**
 * A judgment that arrives after she has finished with a read, so familiarity was already counted. False and nothing written when
 * she has no standing with them any more, because they were forgotten or opted out while she was replying.
 */
export function adjustAffinity(store: MemoryStore, channel: string, user: string, change: number, now: number, people: People = NO_LINKS): boolean {
    if (!standingOf(store, user, people)) return false;
    save(store, channel, user, change, 0, now, people);
    return true;
}

function save(store: MemoryStore, channel: string, user: string, change: number, familiarityGain: number, now: number, people: People): void {
    const row = standingOf(store, user, people);
    const today = dayOf(now);
    const gainedToday = row?.gainDay === today ? row.dayGain : 0;
    let affinity = row ? faded(row, now) : 0;
    const judged = Number.isFinite(change) ? Math.min(1, Math.max(-1, change)) : 0;
    let gain = 0;
    if (judged > 0) {
        gain = Math.min(judged * MAX_STEP_UP, Math.max(0, MAX_DAILY_GAIN - gainedToday));
        affinity += gain;
    } else if (judged < 0) {
        affinity += judged * MAX_STEP_DOWN;
    }
    store.saveRelationship({
        channel,
        userKey: user,
        familiarity: Math.min(1, (row?.familiarity ?? 0) + familiarityGain),
        affinity: Math.min(1, Math.max(-1, affinity)),
        updatedAt: now,
        gainDay: today,
        dayGain: gainedToday + gain,
    });
}

/**
 * An operator's correction. Every row gets the same values, because standing is read across rows and a change to just one
 * could be outvoted by the highest familiarity elsewhere. False when she has no feelings about them to correct.
 */
export function correctStanding(
    store: MemoryStore,
    user: string,
    correction: Partial<Relationship>,
    now: number,
    people: People = NO_LINKS,
): boolean {
    const standing = standingOf(store, user, people);
    if (!standing) return false;
    const familiarity = correction.familiarity ?? standing.familiarity;
    const affinity = correction.affinity ?? faded(standing, now);
    for (const row of store.relationshipsOf(people.accountsOf(user))) {
        store.saveRelationship({ ...row, familiarity, affinity, updatedAt: now, gainDay: standing.gainDay, dayGain: standing.dayGain });
    }
    return true;
}

/** Undefined when there's nothing worth mentioning. `introduced` means the operator already said how she knows them. */
export function describeRelationship({ familiarity, affinity }: Relationship, introduced = false): string | undefined {
    const parts: string[] = [];
    if (familiarity > 0.6) parts.push("you know them well");
    else if (familiarity < 0.1 && !introduced) parts.push("you barely know them");
    if (affinity > 0.25) parts.push("you like them");
    else if (affinity < -0.25) parts.push("they've annoyed you and you may be curt");
    return parts.length > 0 ? parts.join(", ") : undefined;
}
