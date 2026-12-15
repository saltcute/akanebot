import { type OfferState, offerChance } from "../images/offer.ts";
import type { Persona } from "../persona/schema.ts";

/**
 * Whether this reply could go out as a voice message. Code rolls it, so she talks now and then rather than whenever a model
 * feels like it, and the reply model still chooses. A request she isn't going along with is declined, and she's told so.
 */
export type VoiceOffer = { kind: "offered"; requested: boolean; chance: number } | { kind: "declined"; reason: VoiceDeclined; chance?: number };

/** She doesn't feel like talking, or there's no way to: no voice in config, a platform without them, or today's cap used up. */
export type VoiceDeclined = "unwilling" | "unable";

/** Her mood, her energy and who's asking bend the persona's rates the same way they do for her saved pictures. */
export function voiceChance(voice: Persona["voice"], state: OfferState): number {
    return offerChance({ useRate: voice.whim, requestRate: voice.requestRate }, state);
}

/**
 * What she's told when she could talk. `cues` is how her voice reads directions, from the backend that records it. Goes in the
 * trusted state, so it holds no chat text, not even who asked.
 */
export function voiceNote(requested: boolean, maxChars: number, cues: string): string {
    const why = requested
        ? "Someone asked you for a voice message, and you're up for it this time."
        : "You're in the mood to say this one out loud instead of typing it.";
    return `${why} To send your reply as one voice message, set voice to true. Then messages is what you say into your phone, recorded in your voice, so write it the way you'd actually say it out loud, not the way you type: spoken words, with fillers, pauses and laughs where they'd come naturally, and nothing that only works written down, like emoji, kaomoji, links, code, abbreviations nobody says or typing habits like a trailing bracket. Let how you sound carry as much as the words: how you feel about what they said, how that shifts from one sentence to the next, and what's going on with you right now, like the time, where you are, what you're doing and how your day's been. Keep it as short as a real voice message, under ${maxChars} characters not counting cues, in the language you'd have typed it in. ${cues} If you'd rather type after all, set voice to false and write as usual.`;
}

/** She has to be told when she isn't sending one, or she'd play along as if she had. */
export function voiceRequestNote(reason: VoiceDeclined): string {
    return reason === "unwilling"
        ? "If someone wants a voice message from you, you don't feel like talking out loud right now. You're typing, so don't act as if you sent one."
        : "If someone wants a voice message from you, you can't send one right now. You're typing, so don't act as if you sent one.";
}

/** How long what she says is, for her limit: the words alone, without the directions for how they're said. */
export function spokenLength(text: string, strip: (text: string) => string): number {
    return [...strip(text)].length;
}

/** What goes to her voice: her lines as one message, and a name she'd @ is just said. Emoji have no sound, so they go. */
export function forVoice(lines: readonly string[]): string {
    return lines
        .join(" ")
        .replace(/(^|\s)@(?=\S)/g, "$1")
        .replace(/\p{Extended_Pictographic}\uFE0F?/gu, "")
        .replace(/\s{2,}/g, " ")
        .trim();
}

/** What she wrote, without the directions for her voice, for when it's typed after all. Code is left as it is. */
export function withoutCues(lines: readonly string[], strip: (text: string) => string): string[] {
    return lines.flatMap((line) => {
        if (line.startsWith("```")) return [line];
        const words = strip(line);
        return words ? [words] : [];
    });
}
