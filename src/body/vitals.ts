import type { Clock } from "../lib/clock.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { Persona } from "../persona/schema.ts";
import { localTime } from "./schedule.ts";

const BATTERY_KEY = "socialBattery";
const MOOD_KEY = "moodSet";
/** The day rolls over in the small hours, so staying up past midnight doesn't refill anything. */
const DAY_ROLLOVER_MS = 5 * 3_600_000;
const IGNORE_MEMORY_MS = 30 * 60_000;

/** What she's used today: battery, and how many searches, links and voice messages. */
type Today = { date: string; used: number; searches?: number; links?: number; voices?: number };

/** Energy for socializing, which drains through the day and refills after sleep. Persisted across restarts. */
export class Vitals {
    #clock: Clock;
    #persona: () => Persona;
    #store: MemoryStore;
    #ignoredAt = new Map<string, number>();
    #linksFrom: { date: string; counts: Map<string, number> } = { date: "", counts: new Map() };

    constructor(options: { clock: Clock; persona: () => Persona; store: MemoryStore }) {
        this.#clock = options.clock;
        this.#persona = options.persona;
        this.#store = options.store;
    }

    /** From 1 (rested) to 0 (done talking for today). */
    battery(): number {
        return Math.max(0, 1 - this.#today().used / this.#persona().socialBattery);
    }

    spend(amount: number): void {
        const today = this.#today();
        this.#store.setMeta(BATTERY_KEY, JSON.stringify({ ...today, used: today.used + amount }));
    }

    /** An operator's correction, from 0 to 1. Today's counts of searches, links and voice messages stay as they are. */
    setBattery(level: number): void {
        const today = this.#today();
        this.#store.setMeta(BATTERY_KEY, JSON.stringify({ ...today, used: (1 - level) * this.#persona().socialBattery }));
    }

    /** Today's mood if an operator set it. It goes at midnight with the roll it replaced, not at the battery's rollover. */
    moodSet(): number | undefined {
        const saved = this.#store.getMeta(MOOD_KEY);
        const parsed = saved ? (JSON.parse(saved) as { date: string; mood: number }) : undefined;
        return parsed?.date === this.#calendarDate() ? parsed.mood : undefined;
    }

    /** An operator's correction, from -1 to 1, for the rest of today. Undefined goes back to the roll. */
    setMood(mood: number | undefined): void {
        this.#store.setMeta(MOOD_KEY, JSON.stringify(mood === undefined ? {} : { date: this.#calendarDate(), mood }));
    }

    searchesToday(): number {
        return this.#today().searches ?? 0;
    }

    noteSearch(): void {
        const today = this.#today();
        this.#store.setMeta(BATTERY_KEY, JSON.stringify({ ...today, searches: (today.searches ?? 0) + 1 }));
    }

    linksToday(): number {
        return this.#today().links ?? 0;
    }

    voicesToday(): number {
        return this.#today().voices ?? 0;
    }

    noteVoice(): void {
        const today = this.#today();
        this.#store.setMeta(BATTERY_KEY, JSON.stringify({ ...today, voices: (today.voices ?? 0) + 1 }));
    }

    /** Who posted each link she opened today is only kept in memory, so it goes with a restart and never outlives the day. */
    linksFrom(user: string): number {
        return this.#linksFrom.date === this.#today().date ? (this.#linksFrom.counts.get(user) ?? 0) : 0;
    }

    noteLink(user: string): void {
        const today = this.#today();
        this.#store.setMeta(BATTERY_KEY, JSON.stringify({ ...today, links: (today.links ?? 0) + 1 }));
        if (this.#linksFrom.date !== today.date) this.#linksFrom = { date: today.date, counts: new Map() };
        this.#linksFrom.counts.set(user, (this.#linksFrom.counts.get(user) ?? 0) + 1);
    }

    forgetLinksFrom(user: string): void {
        this.#linksFrom.counts.delete(user);
    }

    /** Whether this person's last direct question to it was left unanswered. */
    wasRecentlyIgnored(key: string): boolean {
        return (this.#ignoredAt.get(key) ?? -Infinity) + IGNORE_MEMORY_MS > this.#clock.now();
    }

    noteIgnored(key: string): void {
        this.#ignoredAt.set(key, this.#clock.now());
    }

    noteAnswered(key: string): void {
        this.#ignoredAt.delete(key);
    }

    /** The date her mood is rolled for, which turns over at midnight. */
    #calendarDate(): string {
        return localTime(this.#clock.now(), this.#persona().timezone).date;
    }

    #today(): Today {
        const date = localTime(this.#clock.now() - DAY_ROLLOVER_MS, this.#persona().timezone).date;
        const saved = this.#store.getMeta(BATTERY_KEY);
        const parsed = saved ? (JSON.parse(saved) as Today) : undefined;
        return parsed?.date === date ? parsed : { date, used: 0 };
    }
}
