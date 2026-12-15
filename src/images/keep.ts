import type { ChatImage, ChatMessage } from "../adapters/types.ts";
import type { ImageLook } from "./look.ts";

export type KeepVerdict = "keep" | "not_theirs" | "only_a_still" | "sensitive" | "not_reaction" | "not_interested";

/** She only collects reaction pictures she actually likes, posted by the person whose picture it is. */
export function judgeImage(look: ImageLook, message: ChatMessage, pickiness: number, image?: ChatImage): KeepVerdict {
    // A forward can't be tied to whoever made it, so nobody could opt it back out. A card's picture is the site's.
    if (message.sender.isBot || message.forwarded || image?.preview) return "not_theirs";
    // A still of a GIF isn't the picture anyone posted.
    if (image?.firstFrameOnly) return "only_a_still";
    if (look.sensitive) return "sensitive";
    if (!look.reactionImage || look.useFor === "") return "not_reaction";
    return look.appeal >= pickiness ? "keep" : "not_interested";
}
