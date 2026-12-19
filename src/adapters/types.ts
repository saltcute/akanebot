export type Platform = "discord" | "qq" | "telegram" | "cli";

export type ChannelRef = {
    platform: Platform;
    channelId: string;
};

export type Sender = {
    id: string;
    displayName: string;
    /** The name on the account itself, the same in every group: a QQ nickname or a Discord username. `displayName` is what this group shows. */
    accountName?: string;
    isBot: boolean;
};

/** Automated group posts stay in the transcript but never take a turn. */
export function isPassiveBot(message: ChatMessage): boolean {
    return message.sender.isBot && !message.isSelf && chatKind(message) === "group";
}

export type MessageReaction = { emoji: string; by: string; byUser: string };

export type ReactionEvent = ChannelRef & {
    messageId: string;
    emoji: string;
    reactor: Sender;
    isSelf: boolean;
    removed: boolean;
};

export type GroupEventKind =
    | "muted"
    | "unmuted"
    | "muted_all"
    | "unmuted_all"
    | "kicked"
    | "left"
    | "joined"
    | "admin_added"
    | "admin_removed"
    | "pinned"
    | "unpinned"
    | "poked"
    | "recalled"
    | "renamed"
    | "boosted"
    | "command";

/** Something the platform itself reports happening in a group, as opposed to anything someone said. */
export type GroupEvent = ChannelRef & {
    kind: GroupEventKind;
    actor?: Sender | undefined;
    target?: Sender | undefined;
    /** The target is the agent's own account. */
    targetIsSelf: boolean;
    durationMs?: number | undefined;
    /** The message that was pinned or unpinned. */
    messageId?: string | undefined;
    /** The name someone had before a rename, or the command someone used. Typed by a person, so it's data. */
    detail?: string | undefined;
    at: number;
};

/** The message a reply points at, as the chat app previews it above the reply. `byUser` is who wrote it, as a user key. */
export type QuotedMessage = { messageId: string; by: string; byUser: string; text: string; isSelf: boolean };

/** One message inside a forward. `by` and `byUser` are only what the forward claims, because QQ lets people forge them, and Discord doesn't say. */
export type ForwardedLine = {
    by?: string | undefined;
    byUser?: string | undefined;
    text: string;
    /** Pictures still to be looked at, each with an `[image]` waiting in `text`. They stay here rather than on the message, so they go when the forward does. */
    images?: readonly ChatImage[];
    /** A forward inside this one. `text` holds its placeholder. */
    forwarded?: readonly ForwardedLine[];
};

/**
 * `url` is what to look at. `link` is set when posting this link again is how to share the picture, because there's no file to keep.
 *
 * `preview` marks the picture a shared card shows, like a video's cover. She looks at it like any picture, but it's the site's,
 * not the sender's, so it's never kept.
 *
 * `firstFrameOnly` marks a still of something that moves, when the still is all there is to fetch, like a Telegram GIF's
 * thumbnail. She's told she saw only its first frame, and it's never kept.
 */
export type ChatImage = { url: string; link?: string; preview?: true; firstFrameOnly?: true };

/** A picture the platform only worked out after delivering the message. */
export type LateImages = ChannelRef & { messageId: string; images: readonly ChatImage[] };

/** Messages their author took back or a moderator removed. Nothing derived from them may outlive this. */
export type MessageRemoval = ChannelRef & { messageIds: readonly string[] };

/** A message as it reads now. `edited` is false when the platform only filled something in, such as a link's preview. */
export type MessageRevision = { message: ChatMessage; edited: boolean };

export type ChatMessage = ChannelRef & {
    messageId: string;
    sender: Sender;
    text: string;
    /** Pictures attached to this message. Described only if the agent actually reads it. */
    images?: readonly ChatImage[];
    /** The picture the agent looked at when it read this, so it can look again while the message is in view. Never set by an adapter. */
    seenImage?: ChatImage;
    /** Live only. A platform file reference, never part of the transcript or the raw log. */
    voiceFile?: string;
    /** Emoji reactions other people have put on this message. */
    reactions?: readonly MessageReaction[];
    sentAt: number;
    mentionsSelf: boolean;
    /** Names of the other people this message @-mentions, as they appear in the text. Never includes @everyone. */
    mentions?: readonly string[];
    repliesToSelf: boolean;
    replyToMessageId?: string;
    /** Absent on a reply if the platform couldn't say what it was replying to, or that person has been forgotten. */
    replyTo?: QuotedMessage;
    /**
     * Where a shared card leads, when the card shows in the text without its address. She can open it as she would a link in the text,
     * and what she reads takes the card's place. Never put in the text, so it can't be pasted back.
     */
    cardLink?: string;
    /** What a forward carried, in the order it was sent. Absent if it couldn't be opened. Never saved, and not the sender's own words. */
    forwarded?: readonly ForwardedLine[];
    /** For a direct answer she sent, the line she answered even without a visible quote. Only in the live window. */
    answeredMessageId?: string;
    /** The agent's own account sent this. */
    isSelf: boolean;
    /** Delivered as history (for example after a reconnect) rather than live. */
    isBacklog: boolean;
    /** What the agent read at a link while reading this, and the text it took the place of: the link, or the card it was behind. Never set by an adapter. */
    readLink?: { replaced: string; caption: string };
    /** Its author changed it after sending. Never set by an adapter. */
    edited?: boolean;
    /**
     * A voice message she sent, as she wrote it for her voice, cues and all. Only the operator's page shows it: her own view of
     * the chat and her memories go by `text`, which holds the words alone. Never set by an adapter.
     */
    spoken?: string;
    /** An admin's request through the force command, which she goes along with. Never set by an adapter. */
    forced?: boolean;
    /** A private, authorized attachment explicitly submitted for source lookup. Never set by adapters. */
    sourceRequest?: boolean;
    /** This line is a platform event rather than something someone said. `involves` is who it's about, as user keys, and `quotes` is the message it shows part of. */
    groupEvent?: { involves: readonly string[]; quotes?: string };
};

/** A stretch of outgoing text, `@name` included, that should notify someone. Only `resolveMentions` makes these. */
export type OutgoingMention = { userId: string; start: number; end: number };

export type SendOptions = {
    replyToMessageId?: string;
    mention?: OutgoingMention;
    signal?: AbortSignal;
};

/** A picture to post, already on disk. Only ever bytes, so nothing a model wrote can make the bot fetch or link anything. */
export type OutgoingImage = { bytes: Uint8Array; mime: string };

/** What a platform's voice messages are recorded as. */
export type VoiceFormat = "mp3" | "opus";

/** A recorded voice message. `mime` is what the recording turned out to hold, which may not be the format asked for. */
export type OutgoingVoice = { bytes: Uint8Array; mime: string };

export interface Adapter {
    readonly platform: Platform;
    start(
        onMessage: (message: ChatMessage) => void,
        onReaction?: (event: ReactionEvent) => void,
        onGroupEvent?: (event: GroupEvent) => void,
        onLateImages?: (event: LateImages) => void,
        onRemoved?: (event: MessageRemoval) => void,
        onRevised?: (event: MessageRevision) => void,
    ): Promise<void>;
    stop(): Promise<void>;
    send(channel: ChannelRef, text: string, options?: SendOptions): Promise<{ messageId: string }>;
    sendImage?(channel: ChannelRef, image: OutgoingImage, options?: SendOptions): Promise<{ messageId: string }>;
    /** The format her voice is recorded in for this platform. Set whenever `sendVoice` is. */
    readonly voiceFormat?: VoiceFormat;
    /** For platforms that must convert their own recordings before they can be heard. */
    fetchVoice?(file: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
    /** Posts one voice message, never a mention. A platform that can't point it at a message ignores `replyToMessageId`. */
    sendVoice?(channel: ChannelRef, voice: OutgoingVoice, options?: SendOptions): Promise<{ messageId: string }>;
    sendTyping(channel: ChannelRef): Promise<void>;
    react?(channel: ChannelRef, messageId: string, emoji: string): Promise<void>;
    /** Takes back a message she sent. Throws if the platform refuses, such as once QQ's time to recall has passed. */
    unsend?(channel: ChannelRef, messageId: string): Promise<void>;
    /** A human-readable name for a channel, if the platform has one to hand. */
    channelName?(channelId: string): string | undefined;
}

export function channelKey(channel: ChannelRef): string {
    return `${channel.platform}:${channel.channelId}`;
}

/** Whether she's in a group with several people or in a one-on-one private chat. */
export type ChatKind = "group" | "private";

/**
 * A private chat's channel ID is the other person's account ID behind this prefix, on every platform. It keeps a QQ private chat
 * from sharing a key with a group of the same number, and lets config name a private chat by who it's with.
 */
const PRIVATE_PREFIX = "private:";

export function privateChannelId(userId: string): string {
    return `${PRIVATE_PREFIX}${userId}`;
}

/** The account on the other side of a private chat, or undefined for a group. */
export function privatePartner(channelId: string): string | undefined {
    return channelId.startsWith(PRIVATE_PREFIX) ? channelId.slice(PRIVATE_PREFIX.length) : undefined;
}

/** The user key of whoever a private chat is with, from its channel key: `qq:private:123` gives `qq:123`. Undefined for a group. */
export function privatePartnerKey(channel: string): string | undefined {
    const separator = channel.indexOf(":");
    const partner = privatePartner(channel.slice(separator + 1));
    return partner === undefined ? undefined : `${channel.slice(0, separator)}:${partner}`;
}

/** Takes a channel or a channel key such as `qq:private:123`. */
export function chatKind(channel: ChannelRef | string): ChatKind {
    const channelId = typeof channel === "string" ? channel.slice(channel.indexOf(":") + 1) : channel.channelId;
    return privatePartner(channelId) === undefined ? "group" : "private";
}
