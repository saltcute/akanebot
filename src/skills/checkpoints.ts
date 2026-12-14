// A worker can request one of these events. It cannot choose a recipient or write chat text.
export const checkpoints = ["method_found", "prototype_ready", "need_scope", "need_example", "need_approach"] as const;
export type Checkpoint = (typeof checkpoints)[number];

// The worker provides public observations, never a ready-to-send message or a raw tool transcript.
export function finding(value: unknown, limit = 500) {
    if (typeof value !== "string") return "";
    if (
        /\b(?:bearer\s+\S{6,}|sk-[\w-]{8,}|(?:password|secret|api[_ -]?key|token|cookie|authorization)\s*[:=])|[\w-]{32,}|\d{9}|@|\x60\x60\x60|\/home\/|\/work\//iu.test(
            value,
        )
    )
        return "";
    return value
        .replace(/(?:https?:\/\/|www\.)\S+/giu, "")
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim()
        .slice(0, limit);
}
