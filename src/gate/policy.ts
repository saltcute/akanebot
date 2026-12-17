import type { ChatMessage } from "../adapters/types.ts";
import { userKey } from "../control/state.ts";
import type { Rng } from "../lib/rng.ts";
import { isAddressed } from "../perception/channel.ts";
import type { Persona } from "../persona/schema.ts";
import { answeredMessage } from "../reply/mentions.ts";
import { OWN_REACTION_PREFIX } from "../reply/prompt.ts";
import type { GateFeatures } from "./features.ts";

export type Turn = "forced" | "mention" | "name" | "direct" | GateFeatures["audience"] | "cooldown";
export type SpeakDecision = {
    turn: Turn;
    speak: boolean;
    probability: number;
    addressed: boolean;
    followUp: boolean;
    /** The reply model must see this read, so a quick reaction can't take its place. */
    requiresReplyModel: boolean;
};

export type RepeatDecision = { repeat: boolean; probability: number };

/** The state of the body, the relationship and the question at the moment of deciding. */
export type SpeakContext = {
    /** From 1 (rested) to 0 (done talking for today). */
    battery: number;
    joinFactor: number;
    /** From -1 (can't stand them) to 1 (favourite). */
    affinity: number;
    staleMs: number;
    /** The person already got ignored once and is asking again. */
    forceAnswer: boolean;
    outOfDepth: boolean;
};

export const NEUTRAL_CONTEXT: SpeakContext = { battery: 1, joinFactor: 1, affinity: 0, staleMs: 0, forceAnswer: false, outOfDepth: false };

const ALREADY_ANSWERED_FACTOR = 0.4;
const LOW_BATTERY = 0.3;
const EMPTY_BATTERY_ANSWER_FACTOR = 0.3;
const STALE_JOIN_MS = 20 * 60_000;
const STALE_ASK_MS = 12 * 3_600_000;
const STALE_FACTOR = 0.3;
const FOLLOW_UP_FACTOR = 0.5;
const EXCHANGE_MS = 2 * 60_000;
/** One-character aliases are parts of other words too often, as 茜 is in 小顺茜, to count as being named. */
const MIN_NAME_LENGTH = 2;

function clamp(value: number): number {
    return Math.min(1, Math.max(0, value));
}

/** Names in mentions of other people and in media descriptions aren't words the sender wrote to her. */
function written(message: ChatMessage): string {
    const text = (message.mentions ?? []).reduce((text, name) => text.replaceAll(`@${name}`, " "), message.text);
    return text.replace(/\[(?:animated image|image|card|link|forwarded messages|shared card)\b[^\]]*\]/gi, " ").trim();
}

export function findNamer(newMessages: readonly ChatMessage[], persona: Persona): ChatMessage | undefined {
    const names = [persona.name, ...persona.aliases].filter((name) => [...name].length >= MIN_NAME_LENGTH).map((name) => name.toLowerCase());
    return newMessages.findLast((message) => {
        if (message.isSelf || message.sender.isBot || message.groupEvent) return false;
        const text = written(message).toLowerCase();
        return names.some((name) => text.includes(name));
    });
}

/** A missing quote preview doesn't turn a reply into a question for the room. A self-quote can supply context for a request. */
export function aimedElsewhere(message: ChatMessage, persona: Persona): boolean {
    if (isAddressed(message) || findNamer([message], persona)) return false;
    if (message.mentions?.length) return true;
    return !!(message.replyTo || message.replyToMessageId) && message.replyTo?.byUser !== userKey(message);
}

/**
 * The gate must recognize a specific answer. Check that it came in the first turn after she answered this person,
 * while their invitation is still recent. Her own messages cannot start or prolong that invitation.
 */
function continuesExchange(window: readonly ChatMessage[], first: ChatMessage, message: ChatMessage, persona: Persona): boolean {
    const words = written(message)
        .replace(/\[[^\]]*\]|(^|\s)\/\S+/g, " ")
        .trim();
    if (!words) return false;
    const start = window.indexOf(first);
    const previous = window.slice(0, start).findLast((line) => !line.groupEvent);
    if (!previous?.isSelf || !previous.answeredMessageId || message.sentAt < previous.sentAt) return false;
    if (previous.text.trim() === message.text.trim()) return false;
    const invitation = window.find((line) => line.messageId === previous.answeredMessageId);
    if (!invitation || invitation.sender.id !== message.sender.id || message.sentAt - invitation.sentAt > EXCHANGE_MS) return false;
    if (!isAddressed(invitation) && !findNamer([invitation], persona)) return false;
    const intervening = window.slice(start, window.indexOf(message));
    return intervening.every((line) => line.groupEvent || (line.sender.id === message.sender.id && !aimedElsewhere(line, persona)));
}

/** These signals don't depend on the gate's interpretation. Give it the right line to describe in a busy read. */
export function directTurn(newMessages: readonly ChatMessage[], persona: Persona): { turn: Turn; asker: ChatMessage } | undefined {
    const forced = newMessages.findLast((line) => line.forced);
    if (forced) return { turn: "forced", asker: forced };
    const mention = newMessages.findLast((line) => line.mentionsSelf);
    if (mention) return { turn: "mention", asker: mention };
    const namer = findNamer(newMessages, persona);
    if (namer) return { turn: "name", asker: namer };
    const direct = newMessages.findLast(isAddressed);
    return direct ? { turn: "direct", asker: direct } : undefined;
}

/** Human lines leading up to this one, newest first, back to the last time she was involved. */
function withoutHer(window: readonly ChatMessage[], message: ChatMessage, persona: Persona): ChatMessage[] {
    const recent: ChatMessage[] = [];
    for (let i = window.indexOf(message) - 1; i >= 0; i--) {
        const earlier = window[i];
        if (!earlier || message.sentAt - earlier.sentAt > EXCHANGE_MS) break;
        if (earlier.groupEvent || (earlier.isSelf && earlier.text.startsWith(OWN_REACTION_PREFIX))) continue;
        if (earlier.isSelf || isAddressed(earlier) || findNamer([earlier], persona)) break;
        if (!earlier.sender.isBot) recent.push(earlier);
    }
    return recent;
}

/** A burst that starts with a reply to someone else often drops the @ on the next line. */
function continuesElsewhere(recent: readonly ChatMessage[], message: ChatMessage, persona: Persona): boolean {
    for (const earlier of recent) {
        if (earlier.sender.id !== message.sender.id) return earlier.replyTo?.byUser === userKey(message);
        if (aimedElsewhere(earlier, persona)) return true;
    }
    return false;
}

/** An inference belongs only to the numbered line the gate identified. */
export function inferTurn(
    window: readonly ChatMessage[],
    newMessages: readonly ChatMessage[],
    persona: Persona,
    features: GateFeatures,
): { turn: Turn; asker: ChatMessage | undefined } {
    const asker = answeredMessage(features.focusLine, newMessages);
    if (!asker) return { turn: "unclear", asker };
    const recent = withoutHer(window, asker, persona);
    if (aimedElsewhere(asker, persona) || continuesElsewhere(recent, asker, persona)) return { turn: "others", asker };
    // Her own uninvited line can't turn the next one into a request. A fresh ping, name or quote went through directTurn.
    const last = window.findLast((line) => line.isSelf && !line.text.startsWith(OWN_REACTION_PREFIX));
    if (last && asker.sentAt - last.sentAt <= EXCHANGE_MS) {
        if (features.audience === "room" || (features.audience === "personal" && !last.answeredMessageId)) return { turn: "cooldown", asker };
    }
    // On the third line of a conversation involving multiple people without her, a guess about "you" is too weak.
    if (features.audience === "personal" && recent.length >= 2 && recent.some((line) => line.sender.id !== asker.sender.id))
        return { turn: "unclear", asker };
    if (features.audience === "followUp") {
        const first = newMessages[0];
        return { turn: first && continuesExchange(window, first, asker, persona) ? "followUp" : "unclear", asker };
    }
    return { turn: features.audience, asker };
}

/** Pings and names always get the reply model's judgment. Only an admin request requires it to answer. */
export function decideToSpeak(
    features: GateFeatures,
    persona: Persona,
    turn: Turn,
    rng: Rng,
    context: SpeakContext = NEUTRAL_CONTEXT,
): SpeakDecision {
    const requiresReplyModel = turn === "mention" || turn === "name" || turn === "forced";
    const addressed = requiresReplyModel || turn === "direct" || turn === "personal";
    const followUp = turn === "followUp";
    let probability = 0;
    if (requiresReplyModel) probability = 1;
    else if (addressed) probability = answerProbability(persona, context);
    else if (followUp && context.staleMs <= EXCHANGE_MS && features.canFollow && !context.outOfDepth && !features.someoneAlreadyAnswered)
        probability = FOLLOW_UP_FACTOR * answerProbability(persona, { ...context, forceAnswer: false });
    else if (turn === "room") probability = joinProbability(features, persona, context);
    return { turn, speak: rng.chance(probability), probability, addressed, followUp, requiresReplyModel };
}

/** Joining a chain needs no interest in the topic, but it still takes being around and having the energy. */
export function decideToRepeat(features: GateFeatures, persona: Persona, rng: Rng, context: SpeakContext = NEUTRAL_CONTEXT): RepeatDecision {
    const probability = features.safeToRepeat && !features.highStakes ? repeatProbability(persona, context) : 0;
    return { repeat: rng.chance(probability), probability };
}

function repeatProbability(persona: Persona, context: SpeakContext): number {
    if (context.staleMs > STALE_JOIN_MS) return 0;
    let probability = persona.repeatRate * context.joinFactor;
    if (context.battery < LOW_BATTERY) probability *= context.battery / LOW_BATTERY;
    return clamp(probability);
}

function answerProbability(persona: Persona, context: SpeakContext): number {
    if (context.forceAnswer) return 1;
    // People get answered more readily by friends. Someone who's annoyed it gets left on read more.
    let probability = 1 - clamp(persona.ignoreDirectAsks * (1 - 0.7 * context.affinity));
    if (context.battery <= 0) probability *= EMPTY_BATTERY_ANSWER_FACTOR;
    if (context.staleMs > STALE_ASK_MS) probability *= STALE_FACTOR;
    return clamp(probability);
}

function joinProbability(features: GateFeatures, persona: Persona, context: SpeakContext): number {
    if (!features.canFollow || context.outOfDepth) return 0;
    // Steep in interest: background chatter rarely draws her in, while something she cares about still does.
    const interest = clamp(features.interest);
    let probability = persona.talkativeness * (2 * interest ** 3) * context.joinFactor;
    if (features.someoneAlreadyAnswered) probability *= ALREADY_ANSWERED_FACTOR;
    if (context.battery < LOW_BATTERY) probability *= context.battery / LOW_BATTERY;
    if (context.staleMs > STALE_JOIN_MS) probability *= STALE_FACTOR;
    return clamp(probability);
}
