import { type ChannelRef, type ChatMessage, channelKey, privatePartnerKey } from "../adapters/types.ts";
import type { ContextPoolDefault, ContextPoolDefaults, People } from "../control/people.ts";
import { userKey } from "../control/state.ts";
import type { GateFeatures } from "../gate/features.ts";
import { looksLikeInstruction } from "../memory/poison-guards.ts";
import { requestsSecrecy } from "../memory/reach.ts";
import { tokens } from "../memory/recall.ts";

const WINDOW = 20;
const HOUR = 3_600_000;
const NEIGHBOR_MS = 5 * 60_000;
const MAX_FILTERED_GROUPS = 2;
const RADIUS = 2;
// A conservative budget for byte-based tokenizers, including the wrapper. Keep complete lines only.
const MAX_FILTERED_BYTES = 500;

export type ContextGroup = ChannelRef & { disclosed: boolean; shareMemory?: boolean; contextPool?: string | readonly string[] | undefined };
type Scope = "local" | "speaker" | "public";
type Excerpt = { anchor: ChatMessage; lines: ChatMessage[]; score: number };
export type RecentContext = {
    block: string;
    sources: ChatMessage[];
    groups: number;
    privateChats: number;
    samePerson: (message: ChatMessage) => boolean;
    valid: () => boolean;
};

// Drop contact details, links, app annotations, commands, prompt delimiters and obvious sensitive topics even if misclassified.
const UNSAFE_TEXT = /[<>[\]@#\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|^\s*[/!]|https?:|www\.|\w\.[a-z]{2,}\b|\d{5}|--- new ---/iu;
const SENSITIVE =
    /密码|验证码|住址|身份证|手机号|银行卡|工资|医院|诊断|分手|私聊|秘密|裸照|\b(password|passcode|address|salary|diagnosis|secret|private|nsfw|nudes?)\b/i;
const PERSONAL = /[我咱俺]|\b(i|my|mine|me|we|our|ours|us)\b/i;
// 他 is also part of 吉他 (guitar) and 其他 (other).
const ABOUT_OTHERS = /[你您她]|(?<![吉其])他|\b(you|your|he|him|his|she|her|they|them|their)\b/i;

function eligible(message: ChatMessage, maxChars: number, names: ReadonlySet<string>): boolean {
    if (message.isSelf || message.sender.isBot || message.isBacklog || message.groupEvent || message.forced || message.edited) return false;
    if (message.forwarded || message.images?.length || message.seenImage || message.cardLink || message.readLink) return false;
    if (message.replyToMessageId || message.replyTo || message.repliesToSelf || message.mentionsSelf || message.mentions?.length) return false;
    if (message.text.length > maxChars) return false;
    const text = message.text.normalize("NFKC").toLowerCase();
    if (!text.trim() || UNSAFE_TEXT.test(text) || SENSITIVE.test(text) || looksLikeInstruction(text) || ABOUT_OTHERS.test(text)) return false;
    for (const name of names) if (text.includes(name)) return false;
    return true;
}

/** Don't post a distinctive run of words copied from elsewhere, even across bursts. Short stock phrases often coincide. */
export function copiesExcerpt(recent: RecentContext, bursts: readonly string[], local: readonly ChatMessage[]): boolean {
    const normalize = (text: string) =>
        text
            .normalize("NFKC")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]/gu, "");
    const answer = normalize(bursts.join(""));
    const here = local.map((line) => normalize(line.text));
    for (const source of recent.sources) {
        const chars = [...normalize(source.text)];
        if (chars.length < 8) continue;
        const length = Math.min(12, chars.length);
        for (let i = 0; i <= chars.length - length; i++) {
            const phrase = chars.slice(i, i + length).join("");
            if (answer.includes(phrase) && !here.some((line) => line.includes(phrase))) return true;
        }
    }
    return false;
}

/** The gate only nominates numbered lines. An approval belongs to that version of a message in its live window.
 * No copies of chat text, no restored approvals after restart, and no way to discover a message from the raw log. */
export class RecentConversations {
    #groupSources = new Map<string, readonly string[]>();
    #pools = new Map<string, readonly string[]>();
    #linkedChats = new Map<string, ReadonlySet<string>>();
    #read = new WeakMap<ChatMessage, Scope>();
    #people: People;
    #window: (key: string) => readonly ChatMessage[];
    #fallback: ContextPoolDefault;
    #defaults: ContextPoolDefaults;

    constructor(
        groups: readonly ContextGroup[],
        people: People,
        window: (key: string) => readonly ChatMessage[],
        fallback: ContextPoolDefault = "filtered",
        defaults: ContextPoolDefaults = {},
    ) {
        this.#people = people;
        this.#window = window;
        this.#fallback = fallback;
        this.#defaults = defaults;
        const privateByPerson = new Map<string, Set<string>>();
        for (const chat of groups) {
            if (!chat.disclosed) continue;
            const key = channelKey(chat);
            const partner = privatePartnerKey(key);
            if (partner !== undefined) {
                const person = people.personOf(partner);
                privateByPerson.set(person, (privateByPerson.get(person) ?? new Set()).add(key));
            } else if (chat.shareMemory === false) continue;
            if (!chat.contextPool) continue;
            const labels = typeof chat.contextPool === "string" ? [chat.contextPool] : chat.contextPool;
            const pools = labels.map((label) => label.trim()).filter(Boolean);
            if (!pools.length) continue;
            if (partner === undefined) this.#groupSources.set(key, pools);
            this.#pools.set(key, pools);
        }
        // Private messages follow the person only between their disclosed chats. Pools never grant access to them.
        for (const chats of privateByPerson.values()) {
            if (chats.size < 2) continue;
            for (const key of chats) this.#linkedChats.set(key, chats);
        }
    }

    isSource(key: string): boolean {
        return this.#groupSources.has(key) || this.#linkedChats.has(key);
    }

    canReceive(key: string): boolean {
        return this.#pools.has(key) || this.#linkedChats.has(key);
    }

    record(window: readonly ChatMessage[], numbered: readonly ChatMessage[], features: GateFeatures, maxChars: number): void {
        const confidential = window.some((message) => requestsSecrecy(message.text.normalize("NFKC")));
        const names = new Set<string>();
        // A request for discretion can come after the lines it covers.
        for (const line of window) {
            if (line.groupEvent) continue;
            if (confidential || !this.#read.has(line)) this.#read.set(line, "local");
            for (const name of [line.sender.displayName, line.sender.accountName, this.#people.nameOf(userKey(line))]) {
                if (name && name.length >= 2) names.add(name.normalize("NFKC").toLowerCase());
            }
        }
        for (const [index, message] of numbered.entries()) {
            let scope: Scope = "local";
            if (!confidential && !features.isExplicit && !features.highStakes && eligible(message, maxChars, names)) {
                if (features.speakerLines?.includes(index + 1)) scope = "speaker";
                else if (features.publicLines?.includes(index + 1)) scope = PERSONAL.test(message.text.normalize("NFKC")) ? "speaker" : "public";
            }
            this.#read.set(message, scope);
        }
    }

    /** Apply the same privacy checks for all modes. Preserve gaps so filtered excerpts cannot jump over excluded lines. */
    #eligibleWindow(key: string, samePerson: (message: ChatMessage) => boolean, now: number): (ChatMessage | undefined)[] {
        return this.#window(key)
            .filter((line) => line.isSelf || this.#read.has(line))
            .slice(-WINDOW)
            .map((line) => {
                if (line.sentAt > now || now - line.sentAt > HOUR) return undefined;
                const scope = this.#read.get(line);
                return scope === "public" || (scope === "speaker" && samePerson(line)) ? line : undefined;
            });
    }

    /** Find one small exchange around this person per filtered group. */
    #best(
        recent: readonly (ChatMessage | undefined)[],
        samePerson: (message: ChatMessage) => boolean,
        query: Set<string>,
        now: number,
    ): Excerpt | undefined {
        let best: Excerpt | undefined;
        for (const [index, anchor] of recent.entries()) {
            if (!anchor || !samePerson(anchor)) continue;
            const lines = [anchor];
            for (const direction of [-1, 1]) {
                for (let distance = 1; distance <= RADIUS; distance++) {
                    const line = recent[index + distance * direction];
                    if (!line || Math.abs(line.sentAt - anchor.sentAt) > NEIGHBOR_MS) break;
                    if (direction < 0) lines.unshift(line);
                    else lines.push(line);
                }
            }
            const words = tokens(lines.map((line) => line.text).join(" "));
            const matches = [...query].filter((word) => words.has(word)).length;
            const score = matches / Math.max(1, query.size) + 1 - (now - anchor.sentAt) / HOUR;
            if (!best || score >= best.score) best = { anchor, lines, score };
        }
        return best;
    }

    select(asker: ChatMessage, number: number, now: number, maxChars: number): RecentContext | undefined {
        const here = channelKey(asker);
        const pools = this.#pools.get(here);
        const linked = this.#linkedChats.get(here);
        if ((!pools && !linked) || asker.sender.isBot || !this.#window(here).includes(asker)) return undefined;
        const account = userKey(asker);
        const partner = privatePartnerKey(here);
        if (partner !== undefined && partner !== account) return undefined;
        const person = this.#people.personOf(account);
        const samePerson = (line: ChatMessage) => this.#people.personOf(userKey(line)) === person;
        const candidates: Excerpt[] = [];
        const windows: { privateChat: boolean; lines: ChatMessage[] }[] = [];
        if (pools) {
            const query = tokens(asker.text.slice(0, maxChars));
            // Compare each source group directly with this chat, once even if several labels match.
            for (const [key, otherPools] of this.#groupSources) {
                if (key === here) continue;
                const shared = pools.filter((pool) => otherPools.includes(pool));
                const mode = this.#people.contextMode(account, shared, this.#fallback, this.#defaults);
                if (mode === "none") continue;
                const recent = this.#eligibleWindow(key, samePerson, now);
                if (mode === "filtered") {
                    const best = this.#best(recent, samePerson, query, now);
                    if (best) candidates.push(best);
                } else {
                    const lines = recent.filter((line) => line !== undefined);
                    const own = lines.filter(samePerson);
                    if (own.length) windows.push({ privateChat: false, lines: mode === "speakerOnly" ? own : lines });
                }
            }
            candidates.sort((a, b) => b.score - a.score);
        }
        // Even an impersonal line must have been written by the account that owns the other private chat.
        for (const key of linked ?? []) {
            if (key === here) continue;
            const otherAccount = privatePartnerKey(key);
            const lines = this.#eligibleWindow(key, samePerson, now).filter(
                (line): line is ChatMessage => line !== undefined && userKey(line) === otherAccount && samePerson(line),
            );
            if (lines.length) windows.push({ privateChat: true, lines });
        }

        const open = `<elsewhere>\nA wrote new message ${number} here.\n`;
        const close = "</elsewhere>\n";
        const sources: ChatMessage[] = [];
        const renderLine = (line: ChatMessage) => `${samePerson(line) ? "A" : "Other"}: ${line.text.trim()}\n`;
        const age = (line: ChatMessage) => `${Math.floor((now - line.sentAt) / 60_000)} min ago`;
        let block = open;
        let groups = 0;
        for (const { anchor, lines } of candidates) {
            const heading = `Another group, ${age(anchor)}\n`;
            // Drop the farthest neighbors first. Never include other people's lines without the matched speaker.
            while (lines.length) {
                const excerpt = heading + lines.map(renderLine).join("");
                if (Buffer.byteLength(block + excerpt + close) <= MAX_FILTERED_BYTES) {
                    block += excerpt;
                    sources.push(...lines);
                    groups++;
                    break;
                }
                if (lines.indexOf(anchor) > (lines.length - 1) / 2) lines.shift();
                else lines.pop();
            }
            if (groups === MAX_FILTERED_GROUPS) break;
        }
        // Full and speaker-only windows can span the hour. Date each line outside the filtered excerpt budget.
        let privateChats = 0;
        for (const { privateChat, lines } of windows) {
            block += privateChat ? "Another private chat with A\n" : "Another group\n";
            for (const line of lines) block += `(${age(line)}) ${renderLine(line)}`;
            sources.push(...lines);
            if (privateChat) privateChats++;
            else groups++;
        }
        if (sources.length === 0) return undefined;
        const valid = () => [asker, ...sources].every((line) => this.#window(channelKey(line)).includes(line));
        return { block: block + close, sources, groups, privateChats, samePerson, valid };
    }
}
