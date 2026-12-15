import type { Adapter, ChannelRef, ChatMessage, OutgoingImage, OutgoingVoice, SendOptions } from "../adapters/types.ts";
import { channelKey } from "../adapters/types.ts";
import type { Clock } from "../lib/clock.ts";
import type { DecisionTrace } from "../lib/trace.ts";
import type { ReactionChoice } from "../persona/schema.ts";

export type GuardLimits = {
    /** Largest burst of messages across all channels. */
    bucketCapacity: number;
    refillPerMinute: number;
    /** How many recent turns per channel count towards the agent's share. A burst of her lines in a row is one turn. */
    shareWindow: number;
    /** The agent stops talking above this fraction of recent turns. */
    maxShare: number;
    /** The share breaker ignores channels with fewer recent messages than this. */
    minShareSample: number;
};

export type Observation = "new" | "duplicate" | "self_echo" | "backlog";

type BlockReason = "aborted" | "rate_limited" | "share_breaker" | "bot_loop" | "shadow";
type Speaker = "self" | "bot" | "human";
type Post = Promise<{ messageId: string }>;

export type GuardedSendOptions = SendOptions & {
    /**
     * Skips the share breaker. For the later lines of a reply whose first line passed it, so a reply goes out whole or not at all,
     * and for a task an admin made her do. Every other limit still applies.
     */
    skipShare?: boolean;
};

export type SendOutcome =
    | { kind: "sent"; messageId: string }
    | { kind: "blocked"; reason: BlockReason }
    /** Delivery is unknown. It is never retried, because a retry after a timeout double-posts. */
    | { kind: "failed"; detail: string };

const MAX_REMEMBERED_IDS = 5000;
/** With no human among this many recent messages, the agent is just talking to another bot. */
const BOT_LOOP_WINDOW = 8;

/** The last line of defence against double-posting, echo loops and spam. */
export class SendGuard {
    #clock: Clock;
    #trace: DecisionTrace;
    #limits: GuardLimits;
    #seen = new Set<string>();
    #recent = new Map<string, Speaker[]>();
    #tokens: number;
    #lastRefill: number;
    #shadowChannels: ReadonlySet<string>;

    constructor(options: { clock: Clock; trace: DecisionTrace; limits: GuardLimits; shadowChannels?: ReadonlySet<string> }) {
        this.#clock = options.clock;
        this.#trace = options.trace;
        this.#limits = options.limits;
        this.#tokens = options.limits.bucketCapacity;
        this.#lastRefill = options.clock.now();
        this.#shadowChannels = options.shadowChannels ?? new Set();
    }

    /** For the operator. Reading it refills nothing. */
    snapshot(): { tokens: number; capacity: number; maxShare: number; channels: { channel: string; share: number; sample: number }[] } {
        const { bucketCapacity: capacity, refillPerMinute, maxShare } = this.#limits;
        const refilled = ((this.#clock.now() - this.#lastRefill) / 60_000) * refillPerMinute;
        return {
            tokens: Math.floor(Math.min(capacity, this.#tokens + refilled)),
            capacity,
            maxShare,
            channels: [...this.#recent].map(([channel, recent]) => ({
                channel,
                share: recent.filter((speaker) => speaker === "self").length / recent.length,
                sample: recent.length,
            })),
        };
    }

    /** Classifies an incoming event. Only "new" messages may reach perception. */
    observe(message: ChatMessage): Observation {
        const id = idKey(message, message.messageId);
        if (message.isSelf || this.#isOwnSend(message)) return "self_echo";
        if (this.#seen.has(id)) return "duplicate";
        this.#remember(id);
        if (message.isBacklog) return "backlog";
        this.#recordSpeaker(channelKey(message), message.sender.isBot ? "bot" : "human");
        return "new";
    }

    async send(adapter: Adapter, channel: ChannelRef, text: string, options: GuardedSendOptions = {}): Promise<SendOutcome> {
        const { skipShare, ...sendOptions } = options;
        return this.#checked(channel, text, sendOptions, skipShare === true, () => adapter.send(channel, text, sendOptions));
    }

    /** A picture counts as talking, under the same limits. `description` stands in for it in the trace. */
    async sendImage(
        adapter: Adapter,
        channel: ChannelRef,
        image: OutgoingImage,
        description: string,
        options: GuardedSendOptions = {},
    ): Promise<SendOutcome> {
        const post = adapter.sendImage?.bind(adapter);
        if (!post) return { kind: "failed", detail: "this platform can't send pictures" };
        const { skipShare, ...sendOptions } = options;
        return this.#checked(channel, `(sends a picture: ${description})`, sendOptions, skipShare === true, () => post(channel, image, sendOptions));
    }

    /**
     * A voice message counts as talking, under the same limits. Its words stand in for it in the trace, which also keeps what she
     * wrote for her voice, cues and all, for the operator. `recording` is only asked for once the message may go out, so nothing
     * is recorded for a channel in shadow mode or a send the limits block.
     */
    async sendVoice(
        adapter: Adapter,
        channel: ChannelRef,
        said: { words: string; spoken: string },
        recording: () => Promise<OutgoingVoice>,
        options: GuardedSendOptions = {},
    ): Promise<SendOutcome> {
        const post = adapter.sendVoice?.bind(adapter);
        if (!post) return { kind: "failed", detail: "this platform can't send voice messages" };
        const { skipShare, mention: _, ...sendOptions } = options;
        const text = `(voice message: ${said.words})`;
        return this.#checked(channel, text, sendOptions, skipShare === true, async () => post(channel, await recording(), sendOptions), {
            spoken: said.spoken,
        });
    }

    /** `traced` is added to the trace of the send, whether it goes out or shadow mode holds it. */
    #checked(
        channel: ChannelRef,
        text: string,
        options: SendOptions,
        skipShare: boolean,
        post: () => Post,
        traced: Record<string, unknown> = {},
    ): Promise<SendOutcome> | SendOutcome {
        const key = channelKey(channel);
        if (options.signal?.aborted) return this.#blocked(key, "aborted", text);
        const share = skipShare ? undefined : this.#shareExceeded(key);
        if (share) return this.#blocked(key, "share_breaker", text, share);
        if (this.#inBotLoop(key))
            return this.#blocked(key, "bot_loop", text, { recent: speakerLine((this.#recent.get(key) ?? []).slice(-BOT_LOOP_WINDOW)) });
        // The bucket is shared, and words nobody will see mustn't use up what a live group has left.
        if (!this.#shadowChannels.has(key) && !this.#takeToken()) return this.#blocked(key, "rate_limited", text, { tokens: this.#tokens });
        return this.#deliver(channel, text, options, post, traced);
    }

    /** A reaction counts against the rate limit but not as talking. */
    async react(adapter: Adapter, channel: ChannelRef, messageId: string, reaction: ReactionChoice): Promise<"reacted" | "shadow" | "failed"> {
        const key = channelKey(channel);
        if (this.#shadowChannels.has(key)) {
            this.#trace.record("send.shadow", { channel: key, messageId, detail: { text: `(reacts ${reaction.label})` } });
            return "shadow";
        }
        if (!adapter.react || !this.#takeToken()) return "failed";
        try {
            await adapter.react(channel, messageId, reaction.id);
            this.#trace.record("send.reacted", { channel: key, messageId, detail: { emoji: reaction.label } });
            return "reacted";
        } catch (error) {
            this.#trace.record("send.failed", { channel: key, messageId, detail: { error: String(error) } });
            return "failed";
        }
    }

    /** Cosmetic, so a failure here is ignored. */
    async typing(adapter: Adapter, channel: ChannelRef): Promise<void> {
        if (this.#shadowChannels.has(channelKey(channel))) return;
        await adapter.sendTyping(channel).catch(() => {});
    }

    /** For safety responses and admin confirmations, which must get through. Still at-most-once. */
    sendUrgent(adapter: Adapter, channel: ChannelRef, text: string): Promise<SendOutcome> {
        return this.#deliver(channel, text, {}, () => adapter.send(channel, text, {}));
    }

    async #deliver(
        channel: ChannelRef,
        text: string,
        options: SendOptions,
        post: () => Post,
        traced: Record<string, unknown> = {},
    ): Promise<SendOutcome> {
        const key = channelKey(channel);
        const mention = options.mention ? { mention: text.slice(options.mention.start + 1, options.mention.end) } : {};
        if (this.#shadowChannels.has(key)) {
            const replyTo = options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {};
            this.#trace.record("send.shadow", { channel: key, detail: { text, ...traced, ...replyTo, ...mention } });
            return { kind: "blocked", reason: "shadow" };
        }
        try {
            const { messageId } = await post();
            this.#remember(ownKey(channel, messageId));
            this.#recordSpeaker(key, "self");
            this.#trace.record("send.sent", { channel: key, messageId, detail: { text, ...traced, ...mention } });
            return { kind: "sent", messageId };
        } catch (error) {
            const detail = String(error);
            this.#trace.record("send.failed", { channel: key, detail: { error: detail } });
            return { kind: "failed", detail };
        }
    }

    /** The trace carries what was held back and the numbers that held it back, so a block can be explained afterwards. */
    #blocked(channel: string, reason: BlockReason, text: string, why: Record<string, unknown> = {}): SendOutcome {
        this.#trace.record("send.blocked", { channel, detail: { reason, text, ...why } });
        return { kind: "blocked", reason };
    }

    #isOwnSend(message: ChatMessage): boolean {
        return this.#seen.has(ownKey(message, message.messageId));
    }

    #remember(id: string): void {
        this.#seen.add(id);
        if (this.#seen.size <= MAX_REMEMBERED_IDS) return;
        const oldest = this.#seen.values().next().value;
        if (oldest !== undefined) this.#seen.delete(oldest);
    }

    #recordSpeaker(channel: string, speaker: Speaker): void {
        const recent = this.#recent.get(channel) ?? [];
        // She often answers in a burst of short lines. Counting each would hold her to one line per human message.
        if (speaker === "self" && recent.at(-1) === "self") return;
        recent.push(speaker);
        if (recent.length > this.#limits.shareWindow) recent.shift();
        this.#recent.set(channel, recent);
    }

    /** The counts that tripped the breaker, or undefined when it holds. */
    #shareExceeded(channel: string): { own: number; sample: number; share: number; maxShare: number; recent: string } | undefined {
        const recent = this.#recent.get(channel) ?? [];
        if (recent.length < this.#limits.minShareSample) return undefined;
        const own = recent.filter((speaker) => speaker === "self").length;
        const share = own / recent.length;
        if (share <= this.#limits.maxShare) return undefined;
        return { own, sample: recent.length, share: Math.round(share * 100) / 100, maxShare: this.#limits.maxShare, recent: speakerLine(recent) };
    }

    #inBotLoop(channel: string): boolean {
        const latest = (this.#recent.get(channel) ?? []).slice(-BOT_LOOP_WINDOW);
        return latest.length === BOT_LOOP_WINDOW && !latest.includes("human") && latest.includes("self");
    }

    #takeToken(): boolean {
        const now = this.#clock.now();
        const refilled = ((now - this.#lastRefill) / 60_000) * this.#limits.refillPerMinute;
        this.#tokens = Math.min(this.#limits.bucketCapacity, this.#tokens + refilled);
        this.#lastRefill = now;
        if (this.#tokens < 1) return false;
        this.#tokens -= 1;
        return true;
    }
}

/** Oldest first, one letter each: s for her, h for a human, b for another bot. Short enough for a trace. */
function speakerLine(recent: readonly Speaker[]): string {
    return recent.map((speaker) => (speaker === "self" ? "s" : speaker === "human" ? "h" : "b")).join("");
}

function idKey(channel: ChannelRef, messageId: string): string {
    return `${channelKey(channel)}:${messageId}`;
}

function ownKey(channel: ChannelRef, messageId: string): string {
    return `self:${idKey(channel, messageId)}`;
}
