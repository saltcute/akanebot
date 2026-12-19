// biome-ignore-all lint/style/useNamingConvention: these names are the Telegram Bot API's wire format
import sharp from "sharp";
import { z } from "zod";
import { fetchOverHttp, TELEGRAM_FILE_SCHEME } from "../images/download.ts";
import type { Clock } from "../lib/clock.ts";
import type {
    Adapter,
    ChannelRef,
    ChatImage,
    ChatMessage,
    ForwardedLine,
    GroupEvent,
    GroupEventKind,
    LateImages,
    MessageRemoval,
    MessageRevision,
    OutgoingImage,
    OutgoingMention,
    OutgoingVoice,
    QuotedMessage,
    ReactionEvent,
    Sender,
    SendOptions,
} from "./types.ts";
import { privateChannelId, privatePartner } from "./types.ts";

const API_ROOT = "https://api.telegram.org";
/** Telegram's own limit on a message. */
const MAX_MESSAGE_CHARS = 4096;
const MAX_DESCRIBABLE_IMAGE_BYTES = 5_000_000;
/** The same as a Discord or QQ card. */
const MAX_PLACEHOLDER_CHARS = 300;
const CALL_TIMEOUT_MS = 15_000;
/** A picture of a few megabytes takes longer to send than a line of text. */
const UPLOAD_TIMEOUT_MS = 60_000;
/** How long Telegram holds a poll open while nothing happens. The request itself is given a little longer. */
const POLL_SECONDS = 50;
const POLL_TIMEOUT_MS = (POLL_SECONDS + 15) * 1000;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
/** Telegram keeps a day of updates for a bot that was offline, and those must never be answered as if live. */
const MAX_LIVE_AGE_MS = 120_000;
/** A WebP no larger than this each way goes out as a sticker, the way Telegram people send reaction pictures. */
const MAX_STICKER_EDGE = 512;
/** Reactions don't say which forum topic their message is in, so the topic of messages seen in one is kept, up to this many. */
const MAX_REMEMBERED_TOPICS = 5000;
/** Reactions and member changes only arrive when asked for by name. */
const UPDATES = ["message", "edited_message", "message_reaction", "chat_member", "my_chat_member"];
/** Telegram turns an @ followed by a username into a mention of its own accord, and a mention notifies. */
const AUTO_MENTION = /@(?=[A-Za-z0-9_])/g;
/** U+2060, which shows as nothing. */
const WORD_JOINER = String.fromCodePoint(0x2060);
const MEMBER_STATUSES = ["member", "restricted", "administrator", "creator"];

const userSchema = z.object({
    id: z.number(),
    is_bot: z.boolean().default(false),
    first_name: z.string().default(""),
    last_name: z.string().optional(),
    username: z.string().optional(),
});
const chatSchema = z.object({ id: z.number(), type: z.string(), title: z.string().optional() });
const entitySchema = z.object({
    type: z.string(),
    offset: z.number(),
    length: z.number(),
    url: z.string().optional(),
    user: userSchema.optional(),
});
const fileSchema = z.object({ file_id: z.string(), file_size: z.number().optional() });
const mediaFileSchema = fileSchema.extend({ mime_type: z.string().optional(), thumbnail: fileSchema.optional() });
const stickerSchema = fileSchema.extend({
    emoji: z.string().optional(),
    is_animated: z.boolean().default(false),
    is_video: z.boolean().default(false),
    thumbnail: fileSchema.optional(),
});
const originSchema = z.object({
    type: z.string(),
    sender_user: userSchema.optional(),
    sender_user_name: z.string().optional(),
    sender_chat: chatSchema.optional(),
    chat: chatSchema.optional(),
});
/** Fields only ever checked for being there. */
const present = z.unknown().optional();

const messageFields = {
    message_id: z.number(),
    message_thread_id: z.number().optional(),
    is_topic_message: z.boolean().optional(),
    from: userSchema.optional(),
    /** Someone posting as a channel, or an admin posting anonymously as the group. */
    sender_chat: chatSchema.optional(),
    date: z.number(),
    chat: chatSchema,
    text: z.string().optional(),
    caption: z.string().optional(),
    entities: z.array(entitySchema).optional(),
    caption_entities: z.array(entitySchema).optional(),
    photo: z.array(fileSchema).optional(),
    sticker: stickerSchema.optional(),
    animation: mediaFileSchema.optional(),
    document: mediaFileSchema.optional(),
    video: present,
    video_note: present,
    voice: fileSchema.partial().optional(),
    audio: present,
    contact: present,
    location: present,
    venue: z.object({ title: z.string() }).optional(),
    poll: z.object({ question: z.string(), options: z.array(z.object({ text: z.string() })) }).optional(),
    dice: z.object({ emoji: z.string(), value: z.number() }).optional(),
    story: present,
    game: present,
    forward_origin: originSchema.optional(),
    /** The part of the replied-to message someone picked to quote, which is what Telegram shows above the reply. */
    quote: z.object({ text: z.string() }).optional(),
    forum_topic_created: z.object({ name: z.string() }).optional(),
    new_chat_members: z.array(userSchema).optional(),
    left_chat_member: userSchema.optional(),
    pinned_message: z.object({ message_id: z.number() }).optional(),
    boost_added: present,
    migrate_to_chat_id: z.number().optional(),
};
/** What a reply carries of the message it answers. Telegram doesn't nest them any deeper. */
const repliedSchema = z.object(messageFields);
const messageSchema = z.object({ ...messageFields, reply_to_message: repliedSchema.optional() });

const reactionTypeSchema = z.object({ type: z.string(), emoji: z.string().optional() });
const reactionUpdateSchema = z.object({
    chat: chatSchema,
    message_id: z.number(),
    /** Absent when it was anonymous, which only gives a count. */
    user: userSchema.optional(),
    date: z.number(),
    old_reaction: z.array(reactionTypeSchema).default([]),
    new_reaction: z.array(reactionTypeSchema).default([]),
});
const memberSchema = z.object({
    status: z.string(),
    user: userSchema,
    until_date: z.number().optional(),
    can_send_messages: z.boolean().optional(),
});
const memberUpdateSchema = z.object({
    chat: chatSchema,
    from: userSchema,
    date: z.number(),
    old_chat_member: memberSchema,
    new_chat_member: memberSchema,
});
const fileInfoSchema = z.object({ file_path: z.string().optional(), file_size: z.number().optional() });

type User = z.infer<typeof userSchema>;
type Entity = z.infer<typeof entitySchema>;
type File = z.infer<typeof fileSchema>;
type Origin = z.infer<typeof originSchema>;
type RepliedMessage = z.infer<typeof repliedSchema>;
export type TelegramMessage = z.infer<typeof messageSchema>;
export type TelegramReactionUpdate = z.infer<typeof reactionUpdateSchema>;
export type TelegramMemberUpdate = z.infer<typeof memberUpdateSchema>;

/** Who the bot is: its account, its username, and the persona's name, which is how a mention of it is written. */
export type TelegramSelf = { id: string; username: string; name: string };

/** Display names by lowercased username, so an @username reads as the person's name, the way Discord shows it. */
type Usernames = ReadonlyMap<string, string>;

/** A Bot API call. Rejects with a `TelegramError` when Telegram refuses it. */
export type TelegramCall = (method: string, params: Record<string, unknown> | FormData, signal: AbortSignal) => Promise<unknown>;
/** Downloads a file by the path `getFile` gave for it. */
export type TelegramDownload = (filePath: string, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;
export type TelegramTransport = { call: TelegramCall; download: TelegramDownload };

export class TelegramError extends Error {
    /** Telegram's error code, which follows HTTP's: 401 is a bad token, 409 another poller or a webhook, 429 too many requests. */
    readonly code: number | undefined;
    readonly retryAfterMs: number | undefined;

    constructor(message: string, code?: number, retryAfterMs?: number) {
        super(message);
        this.code = code;
        this.retryAfterMs = retryAfterMs;
    }
}

const telegramResponseSchema = z.object({
    ok: z.boolean(),
    result: z.unknown().optional(),
    description: z.string().optional(),
    error_code: z.number().optional(),
    parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

/** Over HTTPS to Telegram. The token is in every address, so it's taken out of anything that goes wrong. */
export function telegramOverHttp(token: string, root = API_ROOT): TelegramTransport {
    const hide = (text: string) => text.replaceAll(token, "<token>");
    return {
        async call(method, params, signal) {
            let response: Response;
            try {
                response = await fetch(`${root}/bot${token}/${method}`, {
                    method: "POST",
                    signal,
                    ...(params instanceof FormData
                        ? { body: params }
                        : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
                });
            } catch (error) {
                throw new TelegramError(hide(`Telegram ${method}: ${String(error)}`));
            }
            const parsed = telegramResponseSchema.safeParse(await response.json().catch(() => undefined));
            if (parsed.success && parsed.data.ok) return parsed.data.result;
            const body = parsed.success ? parsed.data : undefined;
            const retryAfter = body?.parameters?.retry_after;
            throw new TelegramError(
                hide(`Telegram ${method} failed: ${body?.description ?? `HTTP ${response.status}`}`),
                body?.error_code ?? response.status,
                retryAfter === undefined ? undefined : retryAfter * 1000,
            );
        },
        async download(filePath, maxBytes, signal) {
            try {
                return await fetchOverHttp(`${root}/file/bot${token}/${filePath}`, maxBytes, signal);
            } catch (error) {
                throw new Error(hide(String(error)));
            }
        },
    };
}

function fullName(user: User): string {
    return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || String(user.id);
}

function person(user: User): Sender {
    return { id: String(user.id), displayName: fullName(user), ...(user.username ? { accountName: user.username } : {}), isBot: user.is_bot };
}

/** Someone posting as a channel or as the group itself can't be told apart from anyone else who could, so it counts as a bot. */
function senderOf(message: RepliedMessage): Sender | undefined {
    if (message.sender_chat) return { id: String(message.sender_chat.id), displayName: message.sender_chat.title || "anonymous", isBot: true };
    return message.from ? person(message.from) : undefined;
}

/**
 * A group's ID, or for a private chat the other person's account behind the private prefix. A topic in a forum group is a chat
 * of its own, written as the group's ID, a slash and the topic's. Undefined for a channel, which isn't a chat anyone talks in.
 */
function channelOf(message: Pick<RepliedMessage, "chat" | "is_topic_message" | "message_thread_id">): string | undefined {
    const { chat } = message;
    if (chat.type === "private") return privateChannelId(String(chat.id));
    if (chat.type !== "group" && chat.type !== "supergroup") return undefined;
    return message.is_topic_message && message.message_thread_id !== undefined ? `${chat.id}/${message.message_thread_id}` : String(chat.id);
}

/** Where a channel's messages go: the chat, and the forum topic if it's one. */
function destination(channel: ChannelRef): { chat_id: number; message_thread_id?: number } {
    const partner = privatePartner(channel.channelId);
    if (partner !== undefined) return { chat_id: Number(partner) };
    const [chat = "", topic] = channel.channelId.split("/");
    return { chat_id: Number(chat), ...(topic ? { message_thread_id: Number(topic) } : {}) };
}

/** Flattened and stripped of brackets like a Discord card, so nothing in it can close the placeholder it sits in. */
function placeholder(label: string, detail = ""): string {
    const text = detail
        .replace(/[[\]\s]+/g, " ")
        .trim()
        .slice(0, MAX_PLACEHOLDER_CHARS);
    return text === "" ? `[${label}]` : `[${label}: ${text}]`;
}

type Rendered = { text: string; mentionsSelf: boolean; mentions: string[] };

/**
 * Text as someone in the chat reads it. A mention is written by name, the bot's own by the persona's. A link hidden behind
 * words gets its address after them, the way a plain link would show. A command meant for her loses the @ Telegram adds to it.
 */
export function renderText(raw: string, entities: readonly Entity[], self: TelegramSelf, usernames: Usernames): Rendered {
    let text = "";
    let at = 0;
    let mentionsSelf = false;
    const mentions: string[] = [];
    const isSelf = (username: string) => self.username !== "" && username.toLowerCase() === self.username.toLowerCase();
    const rewrite = (entity: Entity, span: string): string | undefined => {
        switch (entity.type) {
            case "mention": {
                const username = span.slice(1);
                if (isSelf(username)) {
                    mentionsSelf = true;
                    return `@${self.name}`;
                }
                const name = usernames.get(username.toLowerCase()) ?? username;
                mentions.push(name);
                return `@${name}`;
            }
            case "text_mention": {
                if (!entity.user) return undefined;
                if (String(entity.user.id) === self.id) {
                    mentionsSelf = true;
                    return `@${self.name}`;
                }
                const name = span.replace(/^@/, "").trim() || fullName(entity.user);
                mentions.push(name);
                return `@${name}`;
            }
            case "text_link": {
                const url = entity.url ?? "";
                return /^https?:\/\//i.test(url) && span.trim() !== url ? `${span} (${url})` : undefined;
            }
            case "bot_command": {
                const command = /^(\/\w+)@(\w+)$/.exec(span);
                return entity.offset === 0 && command?.[1] && command[2] && isSelf(command[2]) ? command[1] : undefined;
            }
            default:
                return undefined;
        }
    };
    // Telegram counts offsets in UTF-16 code units, as JavaScript strings do. Formatting can wrap a mention, so only these are taken.
    for (const entity of [...entities].sort((a, b) => a.offset - b.offset)) {
        if (entity.offset < at || entity.offset + entity.length > raw.length) continue;
        const replacement = rewrite(entity, raw.slice(entity.offset, entity.offset + entity.length));
        if (replacement === undefined) continue;
        text += raw.slice(at, entity.offset) + replacement;
        at = entity.offset + entity.length;
    }
    return { text: text + raw.slice(at), mentionsSelf, mentions };
}

function fileImage(file: File, extra: Omit<ChatImage, "url"> = {}): ChatImage | undefined {
    return (file.file_size ?? 0) <= MAX_DESCRIBABLE_IMAGE_BYTES ? { url: `${TELEGRAM_FILE_SCHEME}${file.file_id}`, ...extra } : undefined;
}

/** A still of something that moves. Telegram's GIFs are videos and its moving stickers are animations, so a still is all there is to see. */
function stillOf(file: { thumbnail?: File | undefined }): ChatImage | undefined {
    return file.thumbnail && fileImage(file.thumbnail, { firstFrameOnly: true });
}

function diceText({ emoji, value }: { emoji: string; value: number }): string {
    return emoji === "🎲" && Number.isInteger(value) && value >= 1 && value <= 6
        ? `[rolled a dice: ${value}]`
        : placeholder("played", `${emoji} ${value}`);
}

type Media = { parts: string[]; images: ChatImage[] };

/** Each picture has an `[image]` in the text waiting for the captioner. Telegram puts at most one in a message. */
function mediaOf(message: RepliedMessage): Media {
    const parts: string[] = [];
    const images: ChatImage[] = [];
    const picture = (image: ChatImage | undefined, otherwise = "[image]") => {
        if (image) images.push(image);
        parts.push(image ? "[image]" : otherwise);
    };
    if (message.photo) {
        // Telegram lists a photo's sizes smallest first.
        const largest = message.photo.filter((size) => (size.file_size ?? 0) <= MAX_DESCRIBABLE_IMAGE_BYTES).at(-1);
        picture(largest && fileImage(largest));
    }
    if (message.sticker) {
        const { sticker } = message;
        parts.push(placeholder("sticker", sticker.emoji));
        const image = sticker.is_animated || sticker.is_video ? stillOf(sticker) : fileImage(sticker);
        if (image) picture(image);
    }
    // An animation comes with a document too, for clients too old to play it.
    if (message.animation) {
        const { animation } = message;
        picture((animation.mime_type === "image/gif" ? fileImage(animation) : undefined) ?? stillOf(animation), "[GIF]");
    } else if (message.document) {
        if (message.document.mime_type?.startsWith("image/")) picture(fileImage(message.document));
        else parts.push("[file]");
    }
    if (message.video !== undefined) parts.push("[video]");
    if (message.video_note !== undefined) parts.push("[video message]");
    if (message.voice !== undefined) parts.push("[voice message]");
    if (message.audio !== undefined) parts.push("[audio]");
    // A venue comes with its location too. A bare location says nothing more than that one was shared.
    if (message.venue) parts.push(placeholder("location", message.venue.title));
    else if (message.location !== undefined) parts.push("[location]");
    if (message.contact !== undefined) parts.push("[contact]");
    if (message.poll) parts.push(placeholder("poll", [message.poll.question, ...message.poll.options.map(({ text }) => text)].join(" · ")));
    if (message.dice) parts.push(diceText(message.dice));
    if (message.story !== undefined) parts.push("[story]");
    if (message.game !== undefined) parts.push("[game]");
    return { parts, images };
}

type Content = Rendered & { images: ChatImage[] };

function contentOf(message: RepliedMessage, self: TelegramSelf, usernames: Usernames): Content {
    const { parts, images } = mediaOf(message);
    const body = renderText(message.text ?? message.caption ?? "", message.entities ?? message.caption_entities ?? [], self, usernames);
    return { ...body, text: [...parts, body.text].join(" ").trim(), images };
}

/** Who a forward says it's from. Telegram fills this in itself, but someone who hides their account leaves only a name. */
function forwardedFrom(origin: Origin): Pick<ForwardedLine, "by" | "byUser"> {
    if (origin.type === "user" && origin.sender_user) return { by: fullName(origin.sender_user), byUser: `telegram:${origin.sender_user.id}` };
    if (origin.type === "hidden_user" && origin.sender_user_name) return { by: origin.sender_user_name };
    const title = (origin.sender_chat ?? origin.chat)?.title;
    return title ? { by: title } : {};
}

/** In a forum topic, a message that isn't a reply still points at the one that opened the topic. */
function isTopicRoot(message: TelegramMessage, replied: RepliedMessage): boolean {
    return replied.forum_topic_created !== undefined || (message.is_topic_message === true && replied.message_id === message.message_thread_id);
}

/** The message a reply answers, as Telegram previews it: the part someone picked to quote, or else the whole of it. */
function toQuotedMessage(replied: RepliedMessage, quote: string | undefined, self: TelegramSelf, usernames: Usernames): QuotedMessage | undefined {
    const author = senderOf(replied);
    if (!author) return undefined;
    const text = quote?.trim() || (replied.forward_origin ? "[forwarded messages]" : contentOf(replied, self, usernames).text);
    if (text === "") return undefined;
    return { messageId: String(replied.message_id), by: author.displayName, byUser: `telegram:${author.id}`, text, isSelf: author.id === self.id };
}

/** Returns undefined for anything that isn't someone saying something in a group or a private chat. */
export function toChatMessage(message: TelegramMessage, self: TelegramSelf, now: number, usernames: Usernames): ChatMessage | undefined {
    const channelId = channelOf(message);
    const sender = senderOf(message);
    if (channelId === undefined || !sender) return undefined;
    const content = contentOf(message, self, usernames);
    if (content.text === "") return undefined;
    // A forward is a message of its own on Telegram, which arrives with nothing else in it.
    const origin = message.forward_origin;
    const forwarded: ForwardedLine[] = origin
        ? [{ ...forwardedFrom(origin), text: content.text, ...(content.images.length > 0 ? { images: content.images } : {}) }]
        : [];
    const replied = message.reply_to_message && !isTopicRoot(message, message.reply_to_message) ? message.reply_to_message : undefined;
    const replyTo = replied ? toQuotedMessage(replied, message.quote?.text, self, usernames) : undefined;
    const mentions = origin ? [] : content.mentions;
    const sentAt = message.date * 1000;
    return {
        platform: "telegram",
        channelId,
        messageId: String(message.message_id),
        sender,
        text: origin ? "[forwarded messages]" : content.text,
        ...(!origin && message.voice?.file_id ? { voiceFile: TELEGRAM_FILE_SCHEME + message.voice.file_id } : {}),
        ...(!origin && content.images.length > 0 ? { images: content.images } : {}),
        sentAt,
        // Only a mention of its own account counts, so an @ inside a forward can't address her.
        mentionsSelf: !origin && content.mentionsSelf,
        ...(mentions.length > 0 ? { mentions } : {}),
        repliesToSelf: replied?.from !== undefined && String(replied.from.id) === self.id,
        ...(replied ? { replyToMessageId: String(replied.message_id) } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(forwarded.length > 0 ? { forwarded } : {}),
        isSelf: sender.id === self.id,
        isBacklog: now - sentAt > MAX_LIVE_AGE_MS,
    };
}

/** Telegram only reports a message changing when its author edited it. */
export function toRevision(message: TelegramMessage, self: TelegramSelf, now: number, usernames: Usernames): MessageRevision | undefined {
    const mapped = toChatMessage(message, self, now, usernames);
    return mapped && !mapped.isSelf ? { message: mapped, edited: true } : undefined;
}

/** Telegram sends someone's whole set of reactions on a message each time it changes, so what changed is worked out here. */
export function toReactionEvents(update: TelegramReactionUpdate, selfId: string, channelId: string): ReactionEvent[] {
    if (!update.user) return [];
    const emojis = (reactions: TelegramReactionUpdate["old_reaction"]) =>
        new Set(reactions.flatMap(({ type, emoji }) => (type === "emoji" && emoji ? [emoji] : [])));
    const before = emojis(update.old_reaction);
    const after = emojis(update.new_reaction);
    const reactor = person(update.user);
    const event = (emoji: string, removed: boolean): ReactionEvent => ({
        platform: "telegram",
        channelId,
        messageId: String(update.message_id),
        emoji,
        reactor,
        isSelf: reactor.id === selfId,
        removed,
    });
    return [
        ...[...after].filter((emoji) => !before.has(emoji)).map((emoji) => event(emoji, false)),
        ...[...before].filter((emoji) => !after.has(emoji)).map((emoji) => event(emoji, true)),
    ];
}

/**
 * Joins, departures, pins and boosts, which Telegram posts in the chat as service messages. Stale ones replayed after being
 * offline are dropped. Her own removal comes as a change to her membership instead.
 */
export function toServiceEvents(message: TelegramMessage, selfId: string, now: number): GroupEvent[] {
    const channelId = channelOf(message);
    const at = message.date * 1000;
    if (channelId === undefined || message.chat.type === "private" || now - at > MAX_LIVE_AGE_MS) return [];
    const base = { platform: "telegram", channelId, at } as const;
    const actor = message.from ? person(message.from) : undefined;
    const events: GroupEvent[] = (message.new_chat_members ?? []).map((member) => ({
        ...base,
        kind: "joined",
        target: person(member),
        targetIsSelf: String(member.id) === selfId,
    }));
    const left = message.left_chat_member;
    if (left && String(left.id) !== selfId) {
        const removed = actor !== undefined && actor.id !== String(left.id);
        events.push({ ...base, kind: removed ? "kicked" : "left", ...(removed ? { actor } : {}), target: person(left), targetIsSelf: false });
    }
    if (message.pinned_message) {
        events.push({ ...base, kind: "pinned", actor, targetIsSelf: false, messageId: String(message.pinned_message.message_id) });
    }
    if (message.boost_added !== undefined) events.push({ ...base, kind: "boosted", actor, targetIsSelf: false });
    return events;
}

function isMuted(member: TelegramMemberUpdate["old_chat_member"]): boolean {
    return member.status === "restricted" && member.can_send_messages === false;
}

function isAdmin(member: TelegramMemberUpdate["old_chat_member"]): boolean {
    return member.status === "administrator" || member.status === "creator";
}

/**
 * A change in someone's standing in a group: muted, unmuted, made an admin or no longer one, and her being removed. Anyone
 * else leaving or being removed shows up as a service message, so it isn't repeated here. Telegram only reports other people's
 * changes to a bot that's an admin.
 */
export function toMemberEvent(update: TelegramMemberUpdate, selfId: string, now: number): GroupEvent | undefined {
    const at = update.date * 1000;
    if (update.chat.type === "private" || now - at > MAX_LIVE_AGE_MS) return undefined;
    const { old_chat_member: before, new_chat_member: after } = update;
    const targetIsSelf = String(after.user.id) === selfId;
    const stillThere = MEMBER_STATUSES.includes(after.status);
    let kind: GroupEventKind | undefined;
    if (!isMuted(before) && isMuted(after)) kind = "muted";
    else if (isMuted(before) && !isMuted(after) && stillThere) kind = "unmuted";
    else if (!isAdmin(before) && isAdmin(after)) kind = "admin_added";
    else if (isAdmin(before) && !isAdmin(after) && stillThere) kind = "admin_removed";
    else if (targetIsSelf && after.status === "kicked") kind = "kicked";
    if (!kind) return undefined;
    const target = person(after.user);
    // Telegram's "until" of 0 means for good.
    const until = after.until_date ?? 0;
    return {
        platform: "telegram",
        channelId: String(update.chat.id),
        kind,
        ...(String(update.from.id) === target.id ? {} : { actor: person(update.from) }),
        target,
        targetIsSelf,
        durationMs: kind === "muted" && until > update.date ? (until - update.date) * 1000 : undefined,
        at,
    };
}

/** Breaks up anything Telegram would turn into a mention by itself, without changing how it looks. */
function defuse(text: string): string {
    return text.replace(AUTO_MENTION, `@${WORD_JOINER}`);
}

/**
 * Text that can only notify the person code resolved. Telegram would ping anyone whose username follows an @, so every @ is
 * broken up, and the resolved mention is marked by account. A mention cut off by the length limit is dropped rather than sent half-formed.
 */
export function outgoingText(fullText: string, mention: OutgoingMention | undefined): { text: string; entities: Record<string, unknown>[] } {
    const text = fullText.slice(0, MAX_MESSAGE_CHARS - (fullText.match(/@/g)?.length ?? 0));
    if (!mention || mention.end > text.length) return { text: defuse(text), entities: [] };
    const before = defuse(text.slice(0, mention.start));
    const named = defuse(text.slice(mention.start, mention.end));
    const user = { id: Number(mention.userId), is_bot: false, first_name: named.replace(/^@/, "").replace(WORD_JOINER, "") || "someone" };
    return {
        text: `${before}${named}${defuse(text.slice(mention.end))}`,
        entities: [{ type: "text_mention", offset: before.length, length: named.length, user }],
    };
}

type Upload = { method: string; field: string; bytes: Uint8Array; mime: string; name: string };

/** A GIF goes as an animation, a sticker-sized WebP as a sticker, and anything else as a photo. Telegram plays neither moving WebP nor stills sent as animations. */
export async function uploadFor(image: OutgoingImage): Promise<Upload> {
    if (image.mime === "image/gif") return { method: "sendAnimation", field: "animation", bytes: image.bytes, mime: image.mime, name: "image.gif" };
    if (image.mime !== "image/webp") {
        return { method: "sendPhoto", field: "photo", bytes: image.bytes, mime: image.mime, name: `image.${image.mime.split("/")[1]}` };
    }
    const { pages = 1, width = Number.POSITIVE_INFINITY, height = Number.POSITIVE_INFINITY } = await sharp(image.bytes).metadata();
    if (pages > 1) {
        const gif = await sharp(image.bytes, { animated: true }).gif().toBuffer();
        return { method: "sendAnimation", field: "animation", bytes: gif, mime: "image/gif", name: "image.gif" };
    }
    if (width <= MAX_STICKER_EDGE && height <= MAX_STICKER_EDGE) {
        return { method: "sendSticker", field: "sticker", bytes: image.bytes, mime: image.mime, name: "sticker.webp" };
    }
    const png = await sharp(image.bytes).png().toBuffer();
    return { method: "sendPhoto", field: "photo", bytes: png, mime: "image/png", name: "image.png" };
}

function replyParameters(options: SendOptions): Record<string, unknown> {
    return options.replyToMessageId ? { reply_parameters: { message_id: Number(options.replyToMessageId), allow_sending_without_reply: true } } : {};
}

function messageIdOf(result: unknown): { messageId: string } {
    return { messageId: String(z.object({ message_id: z.number() }).parse(result).message_id) };
}

type Handlers = {
    onMessage: (message: ChatMessage) => void;
    onReaction?: ((event: ReactionEvent) => void) | undefined;
    onGroupEvent?: ((event: GroupEvent) => void) | undefined;
    onRevised?: ((event: MessageRevision) => void) | undefined;
};

/**
 * A Telegram bot, through the Bot API's long polling. Telegram never tells a bot when a message is deleted, so nothing she
 * read there is ever taken back by its author. Its file addresses hold the bot's token, so pictures are named by file ID and
 * only this adapter fetches them.
 */
export class TelegramAdapter implements Adapter {
    readonly platform = "telegram" as const;
    #transport: TelegramTransport;
    #clock: Clock;
    #selfName: string;
    #onStatus: (status: string, detail?: string) => void;
    #self: TelegramSelf | undefined;
    #handlers: Handlers | undefined;
    #offset = 0;
    #stopped = true;
    #failing = false;
    #retryMs = FIRST_RETRY_MS;
    #inFlight = new Set<AbortController>();
    #wake: (() => void) | undefined;
    #loop: Promise<void> | undefined;
    #usernames = new Map<string, string>();
    #names = new Map<string, string>();
    #titles = new Map<string, string>();
    #topicNames = new Map<string, string>();
    #topicOf = new Map<string, string>();

    constructor(options: {
        token: string;
        clock: Clock;
        selfName: string;
        onStatus?: (status: string, detail?: string) => void;
        transport?: TelegramTransport;
    }) {
        this.#transport = options.transport ?? telegramOverHttp(options.token);
        this.#clock = options.clock;
        this.#selfName = options.selfName;
        this.#onStatus = options.onStatus ?? (() => {});
    }

    get username(): string | undefined {
        return this.#self?.username || undefined;
    }

    /**
     * A token Telegram rejects stops startup, as Discord's does. Anything else is only reported and retried in the background,
     * so a Telegram outage can't stop other platforms from starting.
     */
    async start(
        onMessage: (message: ChatMessage) => void,
        onReaction?: (event: ReactionEvent) => void,
        onGroupEvent?: (event: GroupEvent) => void,
        _onLateImages?: (event: LateImages) => void,
        _onRemoved?: (event: MessageRemoval) => void,
        onRevised?: (event: MessageRevision) => void,
    ): Promise<void> {
        this.#handlers = { onMessage, onReaction, onGroupEvent, onRevised };
        this.#stopped = false;
        try {
            await this.#identify();
        } catch (error) {
            if (error instanceof TelegramError && (error.code === 401 || error.code === 404)) throw error;
            this.#onStatus("error", String(error));
        }
        this.#loop = this.#run();
    }

    /** Confirms what was handled, so a restart doesn't get it again. */
    async stop(): Promise<void> {
        this.#stopped = true;
        this.#wake?.();
        for (const controller of this.#inFlight) controller.abort();
        await this.#loop;
        if (this.#self) await this.#call("getUpdates", { offset: this.#offset, limit: 1, timeout: 0 }, CALL_TIMEOUT_MS).catch(() => undefined);
    }

    async send(channel: ChannelRef, text: string, options: SendOptions = {}): Promise<{ messageId: string }> {
        const outgoing = outgoingText(text, options.mention);
        const params = {
            ...destination(channel),
            text: outgoing.text,
            ...(outgoing.entities.length > 0 ? { entities: outgoing.entities } : {}),
            ...replyParameters(options),
        };
        return this.#sent(channel, await this.#call("sendMessage", params, CALL_TIMEOUT_MS));
    }

    /** Uploaded, since a file ID would have to have come from Telegram and a link would have Telegram fetch it. */
    async sendImage(channel: ChannelRef, image: OutgoingImage, options: SendOptions = {}): Promise<{ messageId: string }> {
        return this.#upload(channel, await uploadFor(image), options);
    }

    readonly voiceFormat = "mp3";

    /** MP3 is one of the formats Telegram shows as a voice message rather than as a file. */
    async sendVoice(channel: ChannelRef, voice: OutgoingVoice, options: SendOptions = {}): Promise<{ messageId: string }> {
        const name = `voice.${voice.mime === "audio/ogg" ? "ogg" : "mp3"}`;
        return this.#upload(channel, { method: "sendVoice", field: "voice", bytes: voice.bytes, mime: voice.mime, name }, options);
    }

    async #upload(channel: ChannelRef, upload: Upload, options: SendOptions): Promise<{ messageId: string }> {
        const form = new FormData();
        for (const [key, value] of Object.entries({ ...destination(channel), ...replyParameters(options) })) {
            form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        form.append(upload.field, new Blob([new Uint8Array(upload.bytes)], { type: upload.mime }), upload.name);
        return this.#sent(channel, await this.#call(upload.method, form, UPLOAD_TIMEOUT_MS));
    }

    /** Her own messages in a topic are remembered too, so a reaction to one finds its topic. */
    #sent(channel: ChannelRef, result: unknown): { messageId: string } {
        const sent = messageIdOf(result);
        if (channel.channelId.includes("/")) this.#rememberTopic(String(destination(channel).chat_id), sent.messageId, channel.channelId);
        return sent;
    }

    #rememberTopic(chatId: string, messageId: string, channelId: string): void {
        this.#topicOf.set(`${chatId}:${messageId}`, channelId);
        if (this.#topicOf.size > MAX_REMEMBERED_TOPICS) this.#topicOf.delete(this.#topicOf.keys().next().value ?? "");
    }

    async sendTyping(channel: ChannelRef): Promise<void> {
        await this.#call("sendChatAction", { ...destination(channel), action: "typing" }, CALL_TIMEOUT_MS);
    }

    /** Only the emoji Telegram offers as reactions work, and a group can narrow them further. */
    async react(channel: ChannelRef, messageId: string, emoji: string): Promise<void> {
        const { chat_id } = destination(channel);
        await this.#call("setMessageReaction", { chat_id, message_id: Number(messageId), reaction: [{ type: "emoji", emoji }] }, CALL_TIMEOUT_MS);
    }

    /** A bot can delete its own messages for two days after sending them. */
    async unsend(channel: ChannelRef, messageId: string): Promise<void> {
        const { chat_id } = destination(channel);
        await this.#call("deleteMessage", { chat_id, message_id: Number(messageId) }, CALL_TIMEOUT_MS);
    }

    channelName(channelId: string): string | undefined {
        const partner = privatePartner(channelId);
        if (partner !== undefined) return `private chat with ${this.#names.get(partner) ?? partner}`;
        const [chat = "", topic] = channelId.split("/");
        const title = this.#titles.get(chat);
        if (topic === undefined) return title;
        return `${title ?? chat} / ${this.#topicNames.get(channelId) ?? `topic ${topic}`}`;
    }

    /** Fetches media named by its file ID. Only this adapter holds the token that Telegram's file addresses need. */
    async fetchFile(url: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
        if (!url.startsWith(TELEGRAM_FILE_SCHEME)) throw new Error("Not a Telegram file");
        const file = fileInfoSchema.parse(await this.#transport.call("getFile", { file_id: url.slice(TELEGRAM_FILE_SCHEME.length) }, signal));
        if (!file.file_path) throw new Error("Telegram has no file to download");
        if ((file.file_size ?? 0) > maxBytes) throw new Error("too large");
        return this.#transport.download(file.file_path, maxBytes, signal);
    }

    async #identify(): Promise<void> {
        const me = userSchema.extend({ can_read_all_group_messages: z.boolean().optional() }).parse(await this.#call("getMe", {}, CALL_TIMEOUT_MS));
        this.#self = { id: String(me.id), username: me.username ?? "", name: this.#selfName };
        this.#onStatus("connected", me.username ?? String(me.id));
        if (me.can_read_all_group_messages === false) {
            this.#onStatus(
                "privacy_mode",
                "she only sees commands and messages that mention or reply to her in groups. Turn it off with /setprivacy in @BotFather, then add her to each group again",
            );
        }
    }

    async #run(): Promise<void> {
        while (!this.#stopped) {
            try {
                if (!this.#self) await this.#identify();
                const result = await this.#call(
                    "getUpdates",
                    { offset: this.#offset, timeout: POLL_SECONDS, allowed_updates: UPDATES },
                    POLL_TIMEOUT_MS,
                );
                const updates = z.array(z.looseObject({ update_id: z.number() })).parse(result);
                if (this.#failing) this.#onStatus("reconnected");
                this.#failing = false;
                this.#retryMs = FIRST_RETRY_MS;
                for (const update of updates) {
                    this.#offset = Math.max(this.#offset, update.update_id + 1);
                    this.#onUpdate(update);
                }
            } catch (error) {
                if (this.#stopped) return;
                const wait = (error instanceof TelegramError && error.retryAfterMs) || this.#retryMs;
                this.#failing = true;
                this.#onStatus("disconnected", `${error instanceof Error ? error.message : String(error)}, retrying in ${Math.round(wait / 1000)}s`);
                await this.#sleep(wait);
                this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
            }
        }
    }

    #call(method: string, params: Record<string, unknown> | FormData, timeoutMs: number): Promise<unknown> {
        const controller = new AbortController();
        const cancelTimeout = this.#clock.setTimer(timeoutMs, () => controller.abort());
        this.#inFlight.add(controller);
        return this.#transport.call(method, params, controller.signal).finally(() => {
            cancelTimeout();
            this.#inFlight.delete(controller);
        });
    }

    #sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const cancel = this.#clock.setTimer(ms, () => {
                this.#wake = undefined;
                resolve();
            });
            this.#wake = () => {
                cancel();
                this.#wake = undefined;
                resolve();
            };
        });
    }

    /** One update that can't be read is reported and skipped, and never holds up the rest. */
    #onUpdate(update: Record<string, unknown>): void {
        const self = this.#self;
        const handlers = this.#handlers;
        if (!self || !handlers) return;
        try {
            const now = this.#clock.now();
            if (update.message !== undefined) {
                const message = messageSchema.parse(update.message);
                this.#learn(message);
                if (message.migrate_to_chat_id !== undefined) {
                    this.#onStatus("migrated", `group ${message.chat.id} is now ${message.migrate_to_chat_id}. List the new ID in control.groups`);
                }
                for (const event of toServiceEvents(message, self.id, now)) handlers.onGroupEvent?.(event);
                const mapped = toChatMessage(message, self, now, this.#usernames);
                if (mapped) handlers.onMessage(mapped);
            } else if (update.edited_message !== undefined) {
                const message = messageSchema.parse(update.edited_message);
                this.#learn(message);
                const revision = toRevision(message, self, now, this.#usernames);
                if (revision) handlers.onRevised?.(revision);
            } else if (update.message_reaction !== undefined) {
                const reaction = reactionUpdateSchema.parse(update.message_reaction);
                const channelId = this.#reactionChannel(reaction);
                if (channelId !== undefined) for (const event of toReactionEvents(reaction, self.id, channelId)) handlers.onReaction?.(event);
            } else if (update.chat_member !== undefined || update.my_chat_member !== undefined) {
                const event = toMemberEvent(memberUpdateSchema.parse(update.chat_member ?? update.my_chat_member), self.id, now);
                if (event) handlers.onGroupEvent?.(event);
            }
        } catch (error) {
            this.#onStatus("message_failed", String(error));
        }
    }

    #reactionChannel({ chat, message_id }: TelegramReactionUpdate): string | undefined {
        if (chat.type === "private") return privateChannelId(String(chat.id));
        if (chat.type !== "group" && chat.type !== "supergroup") return undefined;
        return this.#topicOf.get(`${chat.id}:${message_id}`) ?? String(chat.id);
    }

    /** Names for mentions, chat titles and topic names, and which topic each message is in. Telegram never offers them any other way. */
    #learn(message: TelegramMessage): void {
        for (const user of [message.from, message.reply_to_message?.from, ...(message.entities ?? []).map(({ user }) => user)]) {
            if (!user) continue;
            this.#names.set(String(user.id), fullName(user));
            if (user.username) this.#usernames.set(user.username.toLowerCase(), fullName(user));
        }
        if (message.chat.title) this.#titles.set(String(message.chat.id), message.chat.title);
        const channelId = channelOf(message);
        if (channelId === undefined || !channelId.includes("/")) return;
        const topic = message.forum_topic_created ?? message.reply_to_message?.forum_topic_created;
        if (topic) this.#topicNames.set(channelId, topic.name);
        this.#rememberTopic(String(message.chat.id), String(message.message_id), channelId);
    }
}
