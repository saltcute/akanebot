// biome-ignore-all lint/style/useNamingConvention: these names are the Telegram Bot API's wire format

import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import {
    outgoingText,
    renderText,
    TelegramAdapter,
    TelegramError,
    type TelegramMemberUpdate,
    type TelegramMessage,
    type TelegramReactionUpdate,
    type TelegramTransport,
    telegramOverHttp,
    toChatMessage,
    toMemberEvent,
    toReactionEvents,
    toRevision,
    toServiceEvents,
    uploadFor,
} from "../src/adapters/telegram.ts";
import type { ChatMessage, GroupEvent, MessageRevision, ReactionEvent } from "../src/adapters/types.ts";
import { isImageSource } from "../src/images/download.ts";
import { ManualClock } from "../src/lib/clock.ts";

const NOW = 1_800_000_000_000;
const SELF = { id: "999", username: "akane_bot", name: "小茜" };
const USERNAMES = new Map([["bob_tg", "Bob Lee"]]);
const ALICE = { id: 7, is_bot: false, first_name: "Alice", last_name: "Wong", username: "alice_tg" };
const BOT = { id: 999, is_bot: true, first_name: "Akane", username: "akane_bot" };
const GROUP = { id: -1001, type: "supergroup", title: "测试群" };

function message(overrides: Record<string, unknown> = {}): TelegramMessage {
    return { message_id: 55, from: ALICE, date: NOW / 1000, chat: GROUP, text: "hello", ...overrides } as TelegramMessage;
}

function map(overrides: Record<string, unknown> = {}, now = NOW): ChatMessage | undefined {
    return toChatMessage(message(overrides), SELF, now, USERNAMES);
}

function entity(type: string, offset: number, length: number, extra: Record<string, unknown> = {}) {
    return { type, offset, length, ...extra };
}

describe("Telegram message mapping", () => {
    it("maps an ordinary group message, with the account's name and its username apart", () => {
        expect(map()).toEqual({
            platform: "telegram",
            channelId: "-1001",
            messageId: "55",
            sender: { id: "7", displayName: "Alice Wong", accountName: "alice_tg", isBot: false },
            text: "hello",
            sentAt: NOW,
            mentionsSelf: false,
            repliesToSelf: false,
            isSelf: false,
            isBacklog: false,
        });
    });

    it("names a private chat by the other person", () => {
        expect(map({ chat: { id: 7, type: "private", first_name: "Alice" } })?.channelId).toBe("private:7");
    });

    it("makes each forum topic a chat of its own, and doesn't take the topic's first message for something replied to", () => {
        const mapped = map({
            is_topic_message: true,
            message_thread_id: 12,
            reply_to_message: { message_id: 12, from: ALICE, date: 1, chat: GROUP, forum_topic_created: { name: "游戏" } },
        });
        expect(mapped?.channelId).toBe("-1001/12");
        expect(mapped?.replyToMessageId).toBeUndefined();
        expect(map({ message_thread_id: 3 })?.channelId).toBe("-1001");
    });

    it("ignores channels and service messages with nothing to read", () => {
        expect(map({ chat: { id: -1002, type: "channel", title: "news" } })).toBeUndefined();
        expect(map({ text: undefined, new_chat_members: [ALICE] })).toBeUndefined();
    });

    it("counts someone posting as a channel or anonymously as the group as a bot", () => {
        expect(map({ from: { id: 1087968824, is_bot: true, first_name: "Group" }, sender_chat: GROUP })?.sender).toEqual({
            id: "-1001",
            displayName: "测试群",
            isBot: true,
        });
    });

    it("marks old deliveries as backlog so they're never answered", () => {
        expect(map({}, NOW + 121_000)?.isBacklog).toBe(true);
        expect(map({}, NOW + 60_000)?.isBacklog).toBe(false);
    });

    it("recognises a reply to her, showing the part someone quoted", () => {
        const replied = { message_id: 40, from: BOT, date: 1, chat: GROUP, text: "第一句。第二句。" };
        expect(map({ reply_to_message: replied, quote: { text: "第二句。" } })).toMatchObject({
            repliesToSelf: true,
            replyToMessageId: "40",
            replyTo: { messageId: "40", by: "Akane", byUser: "telegram:999", text: "第二句。", isSelf: true },
        });
        expect(map({ reply_to_message: { ...replied, from: ALICE } })).toMatchObject({
            repliesToSelf: false,
            replyTo: { by: "Alice Wong", byUser: "telegram:7", text: "第一句。第二句。", isSelf: false },
        });
    });
});

describe("Telegram text", () => {
    const render = (text: string, entities: ReturnType<typeof entity>[]) => renderText(text, entities as never, SELF, USERNAMES);

    it("writes a mention of her by her name, and counts it as addressing her", () => {
        expect(render("@akane_bot 在吗", [entity("mention", 0, 10)])).toEqual({ text: "@小茜 在吗", mentionsSelf: true, mentions: [] });
        expect(render("@Akane_Bot 在吗", [entity("mention", 0, 10)]).mentionsSelf).toBe(true);
    });

    it("writes others by the name she knows them by, and keeps a username she doesn't know", () => {
        expect(render("@bob_tg @carol_x hi", [entity("mention", 0, 7), entity("mention", 8, 8)])).toEqual({
            text: "@Bob Lee @carol_x hi",
            mentionsSelf: false,
            mentions: ["Bob Lee", "carol_x"],
        });
    });

    it("reads mentions of people without a username, which carry the account", () => {
        const text = "Dan 和 Akane 来看";
        const result = render(text, [
            entity("text_mention", 0, 3, { user: { id: 5, first_name: "Dan" } }),
            entity("text_mention", 6, 5, { user: { id: 999, first_name: "Akane" } }),
        ]);
        expect(result).toEqual({ text: "@Dan 和 @小茜 来看", mentionsSelf: true, mentions: ["Dan"] });
    });

    it("counts offsets in UTF-16 code units, as Telegram does", () => {
        expect(render("😀😀 @bob_tg", [entity("mention", 5, 7)]).text).toBe("😀😀 @Bob Lee");
    });

    it("shows where a link hidden behind words goes, like a plain link", () => {
        expect(render("看这个 here", [entity("text_link", 4, 4, { url: "https://example.com/a" })]).text).toBe("看这个 here (https://example.com/a)");
        expect(render("看 https://example.com", [entity("text_link", 2, 19, { url: "https://example.com" })]).text).toBe("看 https://example.com");
        expect(render("看 here", [entity("text_link", 2, 4, { url: "tg://resolve?domain=x" })]).text).toBe("看 here");
    });

    it("takes off the @ a client adds to a command for her, so the control plane reads it", () => {
        expect(render("/akanebot@akane_bot status", [entity("bot_command", 0, 19)]).text).toBe("/akanebot status");
        expect(render("/start@other_bot", [entity("bot_command", 0, 16)]).text).toBe("/start@other_bot");
    });

    it("finds a mention inside formatting", () => {
        expect(render("hi @bob_tg!", [entity("bold", 0, 11), entity("mention", 3, 7)]).text).toBe("hi @Bob Lee!");
    });
});

describe("Telegram media", () => {
    it("looks at the largest size of a photo small enough to describe, named by file ID", () => {
        const photo = [
            { file_id: "small", file_size: 1000 },
            { file_id: "medium", file_size: 100_000 },
            { file_id: "huge", file_size: 9_000_000 },
        ];
        expect(map({ text: undefined, photo, caption: "看猫" })).toMatchObject({ text: "[image] 看猫", images: [{ url: "telegram-file:medium" }] });
    });

    it("looks at a still sticker, and at only a still of a moving one", () => {
        const sticker = { file_id: "s1", file_size: 20_000, emoji: "😂", is_animated: false, is_video: false };
        expect(map({ text: undefined, sticker })).toMatchObject({ text: "[sticker: 😂] [image]", images: [{ url: "telegram-file:s1" }] });
        const moving = { ...sticker, is_video: true, thumbnail: { file_id: "t1", file_size: 5000 } };
        expect(map({ text: undefined, sticker: moving })).toMatchObject({
            text: "[sticker: 😂] [image]",
            images: [{ url: "telegram-file:t1", firstFrameOnly: true }],
        });
        expect(map({ text: undefined, sticker: { ...moving, thumbnail: undefined } })).toMatchObject({ text: "[sticker: 😂]" });
    });

    it("sees only a still of a GIF, which Telegram keeps as a video, and reads it once though it comes as a document too", () => {
        const animation = { file_id: "a1", mime_type: "video/mp4", thumbnail: { file_id: "t2", file_size: 4000 } };
        const mapped = map({ text: undefined, animation, document: animation });
        expect(mapped).toMatchObject({ text: "[image]", images: [{ url: "telegram-file:t2", firstFrameOnly: true }] });
        expect(map({ text: undefined, animation: { file_id: "g", mime_type: "image/gif", file_size: 100 } })?.images).toEqual([
            { url: "telegram-file:g" },
        ]);
        expect(map({ text: undefined, animation: { file_id: "a1" } })?.text).toBe("[GIF]");
    });

    it("uses placeholders for other media, keeping what someone shares out of brackets", () => {
        expect(map({ text: undefined, document: { file_id: "d", mime_type: "application/pdf" } })?.text).toBe("[file]");
        expect(map({ text: undefined, document: { file_id: "d", mime_type: "image/png", file_size: 10 } })?.images).toEqual([
            { url: "telegram-file:d" },
        ]);
        const voice = { file_id: "recording" };
        expect(map({ text: undefined, voice })).toMatchObject({ text: "[voice message]", voiceFile: "telegram-file:recording" });
        expect(map({ text: undefined, voice, forward_origin: { type: "user", sender_user: ALICE } })?.voiceFile).toBeUndefined();
        expect(map({ text: undefined, voice: {} })?.text).toBe("[voice message]");
        expect(map({ text: undefined, video: {}, caption: "lol" })?.text).toBe("[video] lol");
        expect(map({ text: undefined, location: {}, venue: { title: "Tim [Hortons]" } })?.text).toBe("[location: Tim Hortons]");
        expect(map({ text: undefined, location: {} })?.text).toBe("[location]");
        expect(map({ text: undefined, poll: { question: "吃啥", options: [{ text: "面" }, { text: "饭" }] } })?.text).toBe("[poll: 吃啥 · 面 · 饭]");
        expect(map({ text: undefined, dice: { emoji: "🎲", value: 4 } })?.text).toBe("[rolled a dice: 4]");
        expect(map({ text: undefined, dice: { emoji: "🎯", value: 6 } })?.text).toBe("[played: 🎯 6]");
    });
});

describe("Telegram forwards", () => {
    it("reads a forward as someone else's words, with its pictures kept on it", () => {
        const mapped = map({
            text: undefined,
            caption: "@akane_bot 看",
            caption_entities: [entity("mention", 0, 10)],
            photo: [{ file_id: "p", file_size: 10 }],
            forward_origin: { type: "user", date: 1, sender_user: { id: 5, first_name: "Dan" } },
        });
        expect(mapped).toMatchObject({
            text: "[forwarded messages]",
            mentionsSelf: false,
            forwarded: [{ by: "Dan", byUser: "telegram:5", text: "[image] @小茜 看", images: [{ url: "telegram-file:p" }] }],
        });
        expect(mapped?.images).toBeUndefined();
        expect(mapped?.mentions).toBeUndefined();
    });

    it("has only a name for someone who hides their account, and a title for a channel", () => {
        expect(map({ forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Eve" } })?.forwarded).toEqual([{ by: "Eve", text: "hello" }]);
        expect(map({ forward_origin: { type: "channel", date: 1, chat: { id: -5, type: "channel", title: "News" } } })?.forwarded).toEqual([
            { by: "News", text: "hello" },
        ]);
    });
});

describe("Telegram edits and reactions", () => {
    it("passes on an edit as one", () => {
        const revision = toRevision(message({ text: "changed", edit_date: NOW / 1000 + 5 }), SELF, NOW, USERNAMES);
        expect(revision).toMatchObject({ edited: true, message: { messageId: "55", text: "changed" } });
    });

    function reaction(old_reaction: unknown[], new_reaction: unknown[], user: unknown = ALICE): TelegramReactionUpdate {
        return { chat: GROUP, message_id: 40, user, date: NOW / 1000, old_reaction, new_reaction } as TelegramReactionUpdate;
    }
    const emoji = (value: string) => ({ type: "emoji", emoji: value });

    it("works out which reactions someone added and took off", () => {
        const events = toReactionEvents(reaction([emoji("👍"), emoji("🔥")], [emoji("🔥"), emoji("😭")]), "999", "-1001");
        expect(events.map(({ emoji, removed }) => [emoji, removed])).toEqual([
            ["😭", false],
            ["👍", true],
        ]);
        expect(events[0]).toMatchObject({
            platform: "telegram",
            channelId: "-1001",
            messageId: "40",
            reactor: { id: "7", displayName: "Alice Wong" },
        });
    });

    it("skips anonymous reactions and custom emoji, which have nothing to show", () => {
        expect(toReactionEvents({ ...reaction([], [emoji("👍")]), user: undefined }, "999", "-1001")).toEqual([]);
        expect(toReactionEvents(reaction([], [{ type: "custom_emoji", custom_emoji_id: "1" }]), "999", "-1001")).toEqual([]);
    });

    it("recognises her own", () => {
        expect(toReactionEvents(reaction([], [emoji("👍")], BOT), "999", "-1001")[0]?.isSelf).toBe(true);
    });
});

describe("Telegram group events", () => {
    const service = (overrides: Record<string, unknown>) => toServiceEvents(message({ text: undefined, ...overrides }), "999", NOW);
    const DAN = { id: 5, is_bot: false, first_name: "Dan" };

    it("reads joins, and tells someone leaving from someone being removed", () => {
        expect(service({ new_chat_members: [DAN, BOT] })).toMatchObject([
            { kind: "joined", target: { id: "5", displayName: "Dan" }, targetIsSelf: false },
            { kind: "joined", targetIsSelf: true },
        ]);
        expect(service({ from: DAN, left_chat_member: DAN })).toEqual([
            {
                platform: "telegram",
                channelId: "-1001",
                at: NOW,
                kind: "left",
                target: { id: "5", displayName: "Dan", isBot: false },
                targetIsSelf: false,
            },
        ]);
        expect(service({ left_chat_member: DAN })).toMatchObject([{ kind: "kicked", actor: { displayName: "Alice Wong" }, target: { id: "5" } }]);
    });

    it("leaves her own removal to the membership change, so it isn't told twice", () => {
        expect(service({ left_chat_member: BOT })).toEqual([]);
    });

    it("reads pins and boosts", () => {
        expect(service({ pinned_message: { message_id: 40, date: 1, chat: GROUP } })).toMatchObject([
            { kind: "pinned", actor: { id: "7" }, messageId: "40" },
        ]);
        expect(service({ boost_added: { boost_count: 1 } })).toMatchObject([{ kind: "boosted", actor: { id: "7" } }]);
    });

    it("drops stale ones replayed after being offline, and anything in a private chat", () => {
        expect(toServiceEvents(message({ new_chat_members: [DAN] }), "999", NOW + 300_000)).toEqual([]);
        expect(service({ chat: { id: 7, type: "private" }, pinned_message: { message_id: 1 } })).toEqual([]);
    });

    function change(before: Record<string, unknown>, after: Record<string, unknown>, target: unknown = DAN): TelegramMemberUpdate {
        return {
            chat: GROUP,
            from: ALICE,
            date: NOW / 1000,
            old_chat_member: { user: target, ...before },
            new_chat_member: { user: target, ...after },
        } as TelegramMemberUpdate;
    }
    const member = { status: "member" };
    const muted = (until = 0) => ({ status: "restricted", can_send_messages: false, until_date: until });

    it("reads mutes with how long they last, and unmutes", () => {
        expect(toMemberEvent(change(member, muted(NOW / 1000 + 600)), "999", NOW)).toMatchObject({
            kind: "muted",
            actor: { displayName: "Alice Wong" },
            target: { displayName: "Dan" },
            durationMs: 600_000,
        });
        expect(toMemberEvent(change(member, muted()), "999", NOW)?.durationMs).toBeUndefined();
        expect(toMemberEvent(change(muted(), member), "999", NOW)?.kind).toBe("unmuted");
        expect(toMemberEvent(change(member, muted()), "999", NOW + 300_000)).toBeUndefined();
    });

    it("reads admins being made and unmade, and her own removal", () => {
        expect(toMemberEvent(change(member, { status: "administrator" }), "999", NOW)?.kind).toBe("admin_added");
        expect(toMemberEvent(change({ status: "administrator" }, member), "999", NOW)?.kind).toBe("admin_removed");
        expect(toMemberEvent(change(member, { status: "kicked" }, BOT), "999", NOW)).toMatchObject({ kind: "kicked", targetIsSelf: true });
        expect(toMemberEvent(change(member, { status: "kicked" }), "999", NOW)).toBeUndefined();
        expect(toMemberEvent(change({ status: "administrator" }, { status: "left" }), "999", NOW)).toBeUndefined();
    });

    it("leaves out the actor when someone changed their own standing", () => {
        const left = change(muted(), member, ALICE);
        expect(toMemberEvent(left, "999", NOW)?.actor).toBeUndefined();
    });
});

describe("Telegram sending", () => {
    it("breaks up every @ Telegram would turn into a mention, without changing how it looks", () => {
        const { text, entities } = outgoingText("@bob_tg and a@b.com, @ alone", undefined);
        expect(text).toBe("@⁠bob_tg and a@⁠b.com, @ alone");
        expect(text.replaceAll("⁠", "")).toBe("@bob_tg and a@b.com, @ alone");
        expect(entities).toEqual([]);
    });

    it("marks the one resolved mention by account, counting what it shifted", () => {
        const { text, entities } = outgoingText("@x_y hi @Bob Lee", { userId: "42", start: 8, end: 16 });
        expect(text).toBe("@⁠x_y hi @⁠Bob Lee");
        expect(entities).toEqual([{ type: "text_mention", offset: 9, length: 9, user: { id: 42, is_bot: false, first_name: "Bob Lee" } }]);
        expect(text.slice(9, 18)).toBe("@⁠Bob Lee");
    });

    it("drops a mention the length limit cuts off", () => {
        const long = `${"a".repeat(5000)} @Bob`;
        const { text, entities } = outgoingText(long, { userId: "42", start: 5001, end: 5005 });
        expect(text.length).toBeLessThanOrEqual(4096);
        expect(entities).toEqual([]);
    });

    const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: "#f80" } });

    it("posts a GIF as an animation, a sticker-sized WebP as a sticker, and anything else as a photo", async () => {
        const gif = await picture(10, 10).gif().toBuffer();
        expect(await uploadFor({ bytes: gif, mime: "image/gif" })).toMatchObject({ method: "sendAnimation", field: "animation" });
        const png = await picture(10, 10).png().toBuffer();
        expect(await uploadFor({ bytes: png, mime: "image/png" })).toMatchObject({ method: "sendPhoto", field: "photo", name: "image.png" });
        const small = await picture(512, 300).webp().toBuffer();
        expect(await uploadFor({ bytes: small, mime: "image/webp" })).toMatchObject({ method: "sendSticker", field: "sticker" });
        const large = await uploadFor({ bytes: await picture(800, 300).webp().toBuffer(), mime: "image/webp" });
        expect(large).toMatchObject({ method: "sendPhoto", mime: "image/png" });
        expect((await sharp(large.bytes).metadata()).format).toBe("png");
    });

    it("turns a moving WebP into a GIF, since Telegram won't play one", async () => {
        const frames = await Promise.all(
            ["#f00", "#00f"].map((background) =>
                sharp({ create: { width: 8, height: 8, channels: 3, background } })
                    .png()
                    .toBuffer(),
            ),
        );
        const webp = await sharp(frames, { join: { animated: true } })
            .webp()
            .toBuffer();
        const upload = await uploadFor({ bytes: webp, mime: "image/webp" });
        expect(upload).toMatchObject({ method: "sendAnimation", mime: "image/gif" });
        expect((await sharp(upload.bytes, { animated: true }).metadata()).pages).toBe(2);
    });
});

describe("Telegram pictures", () => {
    it("are only ever fetched by file ID, and only from Telegram", () => {
        expect(isImageSource("telegram", "telegram-file:AgAD")).toBe(true);
        expect(isImageSource("telegram", "telegram-file:")).toBe(false);
        expect(isImageSource("telegram", "https://api.telegram.org/file/bot123/photos/a.jpg")).toBe(false);
        for (const platform of ["discord", "qq", "cli"] as const) expect(isImageSource(platform, "telegram-file:AgAD")).toBe(false);
    });
});

type Call = { method: string; params: Record<string, unknown> | FormData };

/** Answers each method from a table, and holds a poll open until updates are pushed or it's aborted, as Telegram does. */
class FakeTelegram implements TelegramTransport {
    calls: Call[] = [];
    downloads: string[] = [];
    answers: Record<string, (params: Record<string, unknown>) => unknown> = {
        getMe: () => ({ ...BOT, can_read_all_group_messages: true }),
        sendMessage: () => ({ message_id: 70 }),
        sendPhoto: () => ({ message_id: 71 }),
        sendVoice: () => ({ message_id: 72 }),
        sendChatAction: () => true,
        setMessageReaction: () => true,
        deleteMessage: () => true,
        getFile: () => ({ file_path: "photos/file_1.jpg", file_size: 100 }),
    };
    #queued: unknown[][] = [];
    #waiting: ((updates: unknown[]) => void) | undefined;

    call = async (method: string, params: Record<string, unknown> | FormData, signal: AbortSignal): Promise<unknown> => {
        this.calls.push({ method, params });
        if (method === "getUpdates" && !(params instanceof FormData) && params.timeout !== 0) {
            const queued = this.#queued.shift();
            if (queued) return queued;
            return new Promise((resolve, reject) => {
                this.#waiting = resolve;
                signal.addEventListener("abort", () => reject(new Error("aborted")));
            });
        }
        if (method === "getUpdates") return [];
        const answer = this.answers[method];
        if (!answer) throw new TelegramError(`Telegram ${method} failed: Bad Request`, 400);
        return answer(params instanceof FormData ? {} : params);
    };

    download = async (filePath: string): Promise<Uint8Array> => {
        this.downloads.push(filePath);
        return Uint8Array.of(1, 2, 3);
    };

    push(...updates: unknown[]): void {
        const waiting = this.#waiting;
        this.#waiting = undefined;
        if (waiting) waiting(updates);
        else this.#queued.push(updates);
    }

    of(method: string): Call[] {
        return this.calls.filter((call) => call.method === method);
    }
}

async function connected(fake = new FakeTelegram()) {
    const clock = new ManualClock(NOW);
    const statuses: [string, string | undefined][] = [];
    const messages: ChatMessage[] = [];
    const reactions: ReactionEvent[] = [];
    const groupEvents: GroupEvent[] = [];
    const revisions: MessageRevision[] = [];
    const adapter = new TelegramAdapter({
        token: "123:secret",
        clock,
        selfName: "小茜",
        transport: fake,
        onStatus: (status, detail) => statuses.push([status, detail]),
    });
    await adapter.start(
        (message) => messages.push(message),
        (reaction) => reactions.push(reaction),
        (event) => groupEvents.push(event),
        undefined,
        undefined,
        (revision) => revisions.push(revision),
    );
    return { adapter, clock, fake, statuses, messages, reactions, groupEvents, revisions };
}

describe("TelegramAdapter", () => {
    it("learns who it is, then polls for messages, reactions and membership changes", async () => {
        const { adapter, fake, statuses } = await connected();
        await vi.waitFor(() => expect(fake.of("getUpdates")).toHaveLength(1));
        expect(statuses[0]).toEqual(["connected", "akane_bot"]);
        expect(adapter.username).toBe("akane_bot");
        expect(fake.of("getUpdates")[0]?.params).toMatchObject({
            offset: 0,
            allowed_updates: ["message", "edited_message", "message_reaction", "chat_member", "my_chat_member"],
        });
        await adapter.stop();
    });

    it("passes messages on in order and confirms each batch with the next poll", async () => {
        const { adapter, fake, messages } = await connected();
        fake.push({ update_id: 10, message: message({ text: "one" }) }, { update_id: 11, message: message({ message_id: 56, text: "two" }) });
        await vi.waitFor(() => expect(fake.of("getUpdates")).toHaveLength(2));
        expect(messages.map(({ text }) => text)).toEqual(["one", "two"]);
        expect(fake.of("getUpdates")[1]?.params).toMatchObject({ offset: 12 });
        await adapter.stop();
        expect(fake.of("getUpdates").at(-1)?.params).toMatchObject({ offset: 12, timeout: 0 });
    });

    it("skips an update it can't read without losing the rest", async () => {
        const { adapter, fake, messages, statuses } = await connected();
        fake.push({ update_id: 10, message: { chat: "nonsense" } }, { update_id: 11, message: message() });
        await vi.waitFor(() => expect(messages).toHaveLength(1));
        expect(statuses.some(([status]) => status === "message_failed")).toBe(true);
        await adapter.stop();
    });

    it("refuses to start with a token Telegram rejects", async () => {
        const fake = new FakeTelegram();
        fake.answers.getMe = () => {
            throw new TelegramError("Telegram getMe failed: Unauthorized", 401);
        };
        await expect(connected(fake)).rejects.toThrow("Unauthorized");
    });

    it("starts anyway when Telegram can't be reached, and keeps trying", async () => {
        const fake = new FakeTelegram();
        let down = true;
        fake.answers.getMe = () => {
            if (down) throw new TelegramError("Telegram getMe: fetch failed");
            return BOT;
        };
        const { adapter, clock, statuses } = await connected(fake);
        await vi.waitFor(() => expect(statuses.map(([status]) => status)).toContain("disconnected"));
        down = false;
        await clock.advance(1000);
        await vi.waitFor(() => expect(fake.of("getUpdates")).toHaveLength(1));
        expect(statuses.map(([status]) => status)).toEqual(["error", "disconnected", "connected"]);
        await adapter.stop();
    });

    it("waits as long as Telegram asks when told to slow down", async () => {
        const fake = new FakeTelegram();
        let polls = 0;
        const answer = fake.call;
        fake.call = async (method, params, signal) => {
            if (method === "getUpdates" && ++polls === 1) throw new TelegramError("Telegram getUpdates failed: Too Many Requests", 429, 30_000);
            return answer(method, params, signal);
        };
        const { adapter, clock, statuses } = await connected(fake);
        await vi.waitFor(() => expect(statuses.at(-1)?.[1]).toContain("retrying in 30s"));
        await clock.advance(29_000);
        expect(polls).toBe(1);
        await clock.advance(1000);
        await vi.waitFor(() => expect(polls).toBe(2));
        await adapter.stop();
    });

    it("warns when privacy mode keeps most group messages from her", async () => {
        const fake = new FakeTelegram();
        fake.answers.getMe = () => ({ ...BOT, can_read_all_group_messages: false });
        const { adapter, statuses } = await connected(fake);
        expect(statuses.map(([status]) => status)).toContain("privacy_mode");
        await adapter.stop();
    });

    it("reports a group that became a supergroup, since its ID changed", async () => {
        const { adapter, fake, statuses } = await connected();
        fake.push({ update_id: 1, message: message({ text: undefined, chat: { id: -5, type: "group" }, migrate_to_chat_id: -1005 }) });
        await vi.waitFor(() => expect(statuses.map(([status]) => status)).toContain("migrated"));
        await adapter.stop();
    });

    it("passes on edits, service messages and membership changes", async () => {
        const { adapter, fake, revisions, groupEvents } = await connected();
        fake.push(
            { update_id: 1, edited_message: message({ text: "fixed", edit_date: NOW / 1000 }) },
            { update_id: 2, message: message({ text: undefined, new_chat_members: [{ id: 5, first_name: "Dan" }] }) },
            {
                update_id: 3,
                chat_member: {
                    chat: GROUP,
                    from: ALICE,
                    date: NOW / 1000,
                    old_chat_member: { status: "member", user: { id: 5, first_name: "Dan" } },
                    new_chat_member: { status: "administrator", user: { id: 5, first_name: "Dan" } },
                },
            },
        );
        await vi.waitFor(() => expect(groupEvents).toHaveLength(2));
        expect(revisions[0]).toMatchObject({ edited: true, message: { text: "fixed" } });
        expect(groupEvents.map(({ kind }) => kind)).toEqual(["joined", "admin_added"]);
        await adapter.stop();
    });

    it("finds the forum topic of a reacted message, which the reaction doesn't say", async () => {
        const { adapter, fake, reactions } = await connected();
        const reacted = (message_id: number) => ({
            chat: GROUP,
            message_id,
            user: ALICE,
            date: NOW / 1000,
            old_reaction: [],
            new_reaction: [{ type: "emoji", emoji: "👍" }],
        });
        fake.push(
            { update_id: 1, message: message({ message_id: 80, is_topic_message: true, message_thread_id: 12 }) },
            { update_id: 2, message_reaction: reacted(80) },
            { update_id: 3, message_reaction: reacted(81) },
        );
        await vi.waitFor(() => expect(reactions).toHaveLength(2));
        expect(reactions.map(({ channelId }) => channelId)).toEqual(["-1001/12", "-1001"]);
        await adapter.send({ platform: "telegram", channelId: "-1001/12" }, "hi");
        fake.push({ update_id: 4, message_reaction: reacted(70) });
        await vi.waitFor(() => expect(reactions).toHaveLength(3));
        expect(reactions[2]?.channelId).toBe("-1001/12");
        await adapter.stop();
    });

    it("sends to a group, a topic and a private chat, quoting and mentioning as asked", async () => {
        const { adapter, fake } = await connected();
        expect(await adapter.send({ platform: "telegram", channelId: "-1001" }, "hi @bob_tg")).toEqual({ messageId: "70" });
        await adapter.send({ platform: "telegram", channelId: "-1001/12" }, "@Bob", {
            replyToMessageId: "55",
            mention: { userId: "42", start: 0, end: 4 },
        });
        await adapter.send({ platform: "telegram", channelId: "private:7" }, "hey");
        expect(fake.of("sendMessage").map(({ params }) => params)).toEqual([
            { chat_id: -1001, text: "hi @⁠bob_tg" },
            {
                chat_id: -1001,
                message_thread_id: 12,
                text: "@⁠Bob",
                entities: [{ type: "text_mention", offset: 0, length: 5, user: { id: 42, is_bot: false, first_name: "Bob" } }],
                reply_parameters: { message_id: 55, allow_sending_without_reply: true },
            },
            { chat_id: 7, text: "hey" },
        ]);
        await adapter.stop();
    });

    it("uploads a picture with where it goes", async () => {
        const { adapter, fake } = await connected();
        const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#000" } })
            .png()
            .toBuffer();
        expect(
            await adapter.sendImage({ platform: "telegram", channelId: "-1001/12" }, { bytes: png, mime: "image/png" }, { replyToMessageId: "55" }),
        ).toEqual({
            messageId: "71",
        });
        const form = fake.of("sendPhoto")[0]?.params as FormData;
        expect(form.get("chat_id")).toBe("-1001");
        expect(form.get("message_thread_id")).toBe("12");
        expect(JSON.parse(String(form.get("reply_parameters")))).toEqual({ message_id: 55, allow_sending_without_reply: true });
        expect(form.get("photo")).toBeInstanceOf(Blob);
        await adapter.stop();
    });

    it("sends a voice message as one, with where it goes", async () => {
        const { adapter, fake } = await connected();
        expect(adapter.voiceFormat).toBe("mp3");
        const voice = { bytes: Uint8Array.of(0x49, 0x44, 0x33, 4), mime: "audio/mpeg" };
        expect(await adapter.sendVoice({ platform: "telegram", channelId: "-1001/12" }, voice, { replyToMessageId: "55" })).toEqual({
            messageId: "72",
        });
        const form = fake.of("sendVoice")[0]?.params as FormData;
        expect(form.get("chat_id")).toBe("-1001");
        expect(form.get("message_thread_id")).toBe("12");
        expect(JSON.parse(String(form.get("reply_parameters")))).toEqual({ message_id: 55, allow_sending_without_reply: true });
        const file = form.get("voice") as File;
        expect(file.name).toBe("voice.mp3");
        expect(file.type).toBe("audio/mpeg");
        await adapter.stop();
    });

    it("types, reacts and takes back her own messages", async () => {
        const { adapter, fake } = await connected();
        await adapter.sendTyping({ platform: "telegram", channelId: "-1001/12" });
        await adapter.react({ platform: "telegram", channelId: "private:7" }, "55", "👍");
        await adapter.unsend({ platform: "telegram", channelId: "-1001/12" }, "70");
        expect(fake.calls.filter(({ method }) => !method.startsWith("get")).map(({ method, params }) => [method, params])).toEqual([
            ["sendChatAction", { chat_id: -1001, message_thread_id: 12, action: "typing" }],
            ["setMessageReaction", { chat_id: 7, message_id: 55, reaction: [{ type: "emoji", emoji: "👍" }] }],
            ["deleteMessage", { chat_id: -1001, message_id: 70 }],
        ]);
        await adapter.stop();
    });

    it("fetches a picture by its file ID, and nothing else", async () => {
        const { adapter, fake } = await connected();
        const signal = new AbortController().signal;
        expect(await adapter.fetchFile("telegram-file:AgAD", 5_000_000, signal)).toEqual(Uint8Array.of(1, 2, 3));
        expect(fake.of("getFile")[0]?.params).toEqual({ file_id: "AgAD" });
        expect(fake.downloads).toEqual(["photos/file_1.jpg"]);
        await expect(adapter.fetchFile("https://example.com/a.png", 5_000_000, signal)).rejects.toThrow("Not a Telegram file");
        fake.answers.getFile = () => ({ file_path: "photos/big.jpg", file_size: 9_000_000 });
        await expect(adapter.fetchFile("telegram-file:big", 5_000_000, signal)).rejects.toThrow("too large");
        expect(fake.downloads).toHaveLength(1);
        await adapter.stop();
    });

    it("names groups, topics and private chats from what it has seen", async () => {
        const { adapter, fake, messages } = await connected();
        fake.push(
            {
                update_id: 1,
                message: message({
                    is_topic_message: true,
                    message_thread_id: 12,
                    reply_to_message: { message_id: 12, date: 1, chat: GROUP, forum_topic_created: { name: "游戏" } },
                }),
            },
            { update_id: 2, message: message({ chat: { id: 7, type: "private" } }) },
        );
        await vi.waitFor(() => expect(messages).toHaveLength(2));
        expect(adapter.channelName("-1001")).toBe("测试群");
        expect(adapter.channelName("-1001/12")).toBe("测试群 / 游戏");
        expect(adapter.channelName("-1001/13")).toBe("测试群 / topic 13");
        expect(adapter.channelName("private:7")).toBe("private chat with Alice Wong");
        await adapter.stop();
    });

    it("keeps the token out of anything that goes wrong", async () => {
        // An address that can't be parsed fails before anything is sent, with the whole address in the error.
        const transport = telegramOverHttp("123:secret", "not a root");
        const signal = new AbortController().signal;
        const error = await transport.call("getMe", {}, signal).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(TelegramError);
        expect(String(error)).toContain("<token>");
        expect(String(error)).not.toContain("secret");
        const failed = await transport.download("photos/a.jpg", 100, signal).catch((caught: unknown) => caught);
        expect(String(failed)).not.toContain("secret");
    });
});
