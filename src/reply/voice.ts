/**
 * What she's told when she could talk. `cues` is how her voice reads directions, from the backend that records it. Goes in the
 * trusted state, so it holds no chat text, not even who asked.
 */
export function voiceNote(requested: boolean, maxChars: number, cues: string): string {
    const request = requested ? "Someone asked you for a voice message. " : "";
    return `${request}You can send a voice message or type. Choose what feels natural given the conversation, your mood and where you are. To speak your whole reply as one recording, set voice to true. To mix voice and text, set voice to a list of message numbers starting at 1. For example, voice [2] types the first message, speaks the second and types the third. Each selected entry becomes a separate recording, in the original order. Keep code and links in typed entries. Use cues only in spoken entries. Write each spoken entry the way you'd actually say it out loud, not the way you type: spoken words, with fillers, pauses and laughs where they'd come naturally, and nothing that only works written down, like emoji, kaomoji, links, code, abbreviations nobody says or typing habits like a trailing bracket. Let how you sound carry as much as the words: how you feel about what they said, how that shifts from one sentence to the next, and what's going on with you right now, like the time, where you are, what you're doing and how your day's been. Keep it as short as a real voice message, under ${maxChars} characters not counting cues, in the language you'd have typed it in. ${cues} If you only type, set voice to false and write as usual.`;
}

export const VOICE_UNAVAILABLE =
    "If someone wants a voice message from you, you can't send one right now. You're typing, so don't act as if you sent one.";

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
