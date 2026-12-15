import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ConversationDetail, ConversationMessage, ConversationSummary } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showDecisions, showPerson } from "./dialogs.tsx";
import {
    act,
    api,
    BackButton,
    confirm,
    count,
    formatTime,
    Loading,
    Menu,
    NameButton,
    type Opened,
    type Option,
    Pill,
    QuoteBox,
    Select,
    SmallButton,
    Spoken,
    Time,
    tick,
    toast,
    useOpened,
    useStore,
} from "./ui.tsx";

const STICK_TO_BOTTOM_PX = 40;
const MUTE_CHOICES: Option[] = [
    ["15", "15 minutes"],
    ["60", "1 hour"],
    ["480", "8 hours"],
    ["1440", "1 day"],
    ["10080", "1 week"],
];

type Forwarded = NonNullable<ConversationMessage["forwarded"]>;

function conversationTitle(conversation: ConversationSummary): string {
    return conversation.name ?? conversation.key;
}

type Conversations = {
    conversations: ConversationSummary[] | undefined;
    selected: string | undefined;
    conversation: ConversationDetail | undefined;
};

/** Fetches again on every poll, and keeps the last answer when nothing changed so the page isn't redrawn for nothing. */
function useConversations() {
    const polls = useStore(tick);
    const [state, setState] = useState<Conversations>({ conversations: undefined, selected: undefined, conversation: undefined });
    const selected = useRef<string | undefined>(undefined);
    const latest = useRef("");

    const load = async () => {
        const { conversations } = await api<{ conversations: ConversationSummary[] }>("/conversations");
        selected.current ??= conversations[0]?.key;
        const key = selected.current;
        const conversation = key ? await api<ConversationDetail>(`/conversations/${encodeURIComponent(key)}`) : undefined;
        if (key !== selected.current) return;
        const next = { conversations, selected: key, conversation };
        const serialized = JSON.stringify(next);
        if (serialized === latest.current) return;
        latest.current = serialized;
        setState(next);
    };

    // A new poll is the reason to fetch again.
    useEffect(() => {
        load().catch(() => {});
    }, [polls]);

    return {
        ...state,
        load: () => act(load),
        select(key: string) {
            selected.current = key;
            act(load);
        },
    };
}

type ConversationsState = ReturnType<typeof useConversations>;

function Badges({ conversation }: { conversation: ConversationSummary }) {
    return (
        <>
            {conversation.shadow ? <Pill tone="warn">Shadow, sends nothing</Pill> : undefined}
            {conversation.attending ? <Pill tone="accent">Reading now</Pill> : undefined}
            {conversation.unread > 0 ? <Pill tone="accent">{`${conversation.unread} unread`}</Pill> : undefined}
            {conversation.mutedUntil ? <Pill tone="warn">{`Muted until ${formatTime(conversation.mutedUntil)}`}</Pill> : undefined}
        </>
    );
}

function ConversationList({ state, onOpen }: { state: ConversationsState; onOpen: (key: string) => void }) {
    if (state.conversations === undefined)
        return (
            <div class="empty">
                <Loading />
            </div>
        );
    if (state.conversations.length === 0) return <div class="empty">No channels are allowed yet. Add one under control.groups in the config.</div>;
    return (
        <ul>
            {state.conversations.map((conversation) => (
                <li key={conversation.key}>
                    <button type="button" class="row" aria-current={conversation.key === state.selected} onClick={() => onOpen(conversation.key)}>
                        <div class="flex items-baseline justify-between gap-2">
                            <span class="font-semibold break-words">{conversationTitle(conversation)}</span>
                            <span class="text-sm whitespace-nowrap text-base-content/60">{formatTime(conversation.lastMessage?.sentAt)}</span>
                        </div>
                        <div class="mt-0.5 mb-1 truncate text-sm text-base-content/60">
                            {conversation.lastMessage ? `${conversation.lastMessage.senderName}: ${conversation.lastMessage.text}` : "Nothing yet"}
                        </div>
                        <div class="meta">
                            <Badges conversation={conversation} />
                        </div>
                    </button>
                </li>
            ))}
        </ul>
    );
}

/** Left uncontrolled, so a poll redrawing the transcript doesn't fold it back up while someone is reading. */
function Forward({ lines, topLevel = false }: { lines: Forwarded; topLevel?: boolean }) {
    return (
        <details class="mt-1 border-l-2 border-current/25 pl-2 text-sm">
            <summary class="cursor-pointer opacity-70">Forwarded, {count(lines.length, "message", "messages")}</summary>
            {topLevel ? (
                <p class="text-xs opacity-70">Names are only what the forward claims. She only skims this, so she may not have reached the end.</p>
            ) : undefined}
            {lines.map((line, index) => (
                <div class="mt-1 break-words whitespace-pre-wrap" key={index}>
                    {line.by === undefined ? undefined : <b>{line.by} </b>}
                    {line.text}
                    {line.forwarded ? <Forward lines={line.forwarded} /> : undefined}
                </div>
            ))}
        </details>
    );
}

function Quote({ quoted }: { quoted: ConversationMessage["quoted"] }) {
    if (!quoted) return <QuoteBox>Replying to an earlier message</QuoteBox>;
    return (
        <QuoteBox>
            <b>{quoted.senderName}</b> {quoted.text}
        </QuoteBox>
    );
}

function bubbleClass(message: ConversationMessage): string {
    const classes = ["chat-bubble max-w-[75ch]"];
    if (message.isSelf) classes.push("chat-bubble-primary");
    if (message.isShadow) classes.push("border border-dashed border-warning");
    else if (message.addressed) classes.push("border-l-4 border-primary");
    return classes.join(" ");
}

function Message({ message, onRecall }: { message: ConversationMessage; onRecall: (message: ConversationMessage) => void }) {
    return (
        <article class={`chat ${message.isSelf ? "chat-end" : "chat-start"}`}>
            <div class="chat-header flex-wrap items-baseline gap-x-2">
                {message.isSelf || message.isEvent ? (
                    <b>{message.senderName}</b>
                ) : (
                    <NameButton onClick={() => showPerson(message.senderKey)}>{message.senderName}</NameButton>
                )}
                <span class="opacity-60">
                    <Time at={message.sentAt} />
                </span>
                {message.isShadow ? <Pill tone="warn">Shadow, not sent</Pill> : undefined}
                {message.isShadow ? undefined : <SmallButton onClick={() => showDecisions(message.messageId)}>Why?</SmallButton>}
                {message.isSelf && !message.isShadow && !message.isEvent ? (
                    <SmallButton title="Take it back in the chat, and out of what she can see" onClick={() => onRecall(message)}>
                        Recall
                    </SmallButton>
                ) : undefined}
            </div>
            <div class={bubbleClass(message)}>
                {message.isReply ? <Quote quoted={message.quoted} /> : undefined}
                {message.spoken ? <Spoken parts={message.spoken} /> : <p class="break-words whitespace-pre-wrap">{message.text}</p>}
                {message.forwarded ? <Forward lines={message.forwarded} topLevel /> : undefined}
            </div>
            {message.reactions.length > 0 ? (
                <div class="chat-footer mt-1 flex flex-wrap gap-1">
                    {message.reactions.map((reaction) => (
                        <Pill key={`${reaction.emoji} ${reaction.by}`}>{`${reaction.emoji} ${reaction.by}`}</Pill>
                    ))}
                </div>
            ) : undefined}
        </article>
    );
}

/** Follows new messages while scrolled to the bottom, and stays put while the operator reads further up. Keyed by conversation, so it starts at the bottom. */
function Transcript({ conversation, onRecall }: { conversation: ConversationDetail; onRecall: (message: ConversationMessage) => void }) {
    const log = useRef<HTMLDivElement>(null);
    const stuck = useRef(true);
    useLayoutEffect(() => {
        if (log.current && stuck.current) log.current.scrollTop = log.current.scrollHeight;
    });
    const onScroll = () => {
        const element = log.current;
        if (element) stuck.current = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX;
    };
    return (
        <div class="scroll" ref={log} onScroll={onScroll}>
            {conversation.messages.length === 0 ? (
                <div class="empty">Nothing here yet.</div>
            ) : (
                <div class="flex flex-col p-4">
                    {conversation.messages.flatMap((message, index) => [
                        ...(index === conversation.firstNewIndex
                            ? [
                                  <div class="divider divider-primary my-1 text-xs font-semibold text-primary" key="unread">
                                      Unread
                                  </div>,
                              ]
                            : []),
                        <Message key={message.messageId} message={message} onRecall={onRecall} />,
                    ])}
                </div>
            )}
        </div>
    );
}

/** What can be done to a conversation. Shown beside its name on a wide screen, and behind a menu on a phone. */
function Actions({
    conversation,
    muteFor,
    setMuteFor,
    post,
    digest,
    clear,
}: {
    conversation: ConversationDetail;
    muteFor: string;
    setMuteFor: (value: string) => void;
    post: (action: string, done: string, body?: unknown) => Promise<boolean>;
    digest: () => void;
    clear: () => void;
}) {
    return (
        <>
            {conversation.mutedUntil ? (
                <button type="button" class="btn btn-sm" onClick={() => post("unmute", "Unmuted")}>
                    Unmute
                </button>
            ) : (
                <div class="join">
                    <Select label="Mute for" value={muteFor} onChange={setMuteFor} options={MUTE_CHOICES} join />
                    <button type="button" class="btn btn-sm join-item" onClick={() => post("mute", "Muted", { minutes: Number(muteFor) })}>
                        Mute
                    </button>
                </div>
            )}
            <button
                type="button"
                class="btn btn-sm"
                disabled={conversation.unread === 0}
                title="She won't answer or remember these"
                onClick={() => post("read", "Marked as read")}
            >
                {conversation.unread > 0 ? `Let go of ${conversation.unread} unread` : "Nothing unread"}
            </button>
            <button
                type="button"
                class="btn btn-sm"
                disabled={conversation.undigested === 0}
                title="Turn what she has read into memories now"
                onClick={digest}
            >
                {conversation.undigested > 0 ? `Save ${conversation.undigested} to memory` : "All saved"}
            </button>
            <button type="button" class="btn btn-sm btn-error" title="She forgets everything said here so far" onClick={clear}>
                Clear context
            </button>
        </>
    );
}

function ConversationPane({ state, detail }: { state: ConversationsState; detail: Opened }) {
    const [muteFor, setMuteFor] = useState("60");
    const conversation = state.conversation;
    if (!conversation) return <div class="empty">{state.conversations === undefined ? <Loading /> : "Pick a conversation."}</div>;
    const path = `/conversations/${encodeURIComponent(conversation.key)}`;
    const post = (action: string, done: string, body?: unknown) =>
        act(async () => {
            await api(`${path}/${action}`, { method: "POST", body });
            await state.load();
        }, done);
    const digest = () =>
        act(async () => {
            const { undigested } = await api<{ undigested: number }>(`${path}/digest`, { method: "POST" });
            await state.load();
            toast(undigested === 0 ? "Saved to memory" : "Couldn't finish, so those messages stay queued. Check the alerts.");
        });
    const recall = async (message: ConversationMessage) => {
        const agreed = await confirm({
            title: "Recall her message?",
            message:
                "It's taken back in the chat and leaves her log and what she can see. QQ only allows this for a couple of minutes after sending, unless she's an admin, and Telegram for two days.",
            action: "Recall",
            danger: true,
        });
        if (!agreed) return;
        act(async () => {
            await api(`${path}/messages/${encodeURIComponent(message.messageId)}/recall`, { method: "POST" });
            await state.load();
        }, "Recalled");
    };
    const clear = async () => {
        const agreed = await confirm({
            title: "Clear her context here?",
            message:
                "She stops seeing everything said here so far, and lets go of anything unread. The log stays, and what she already read still becomes memories.",
            action: "Clear",
            danger: true,
        });
        if (agreed) post("clear", "Context cleared");
    };
    const actions = { conversation, muteFor, setMuteFor, post, digest, clear };
    return (
        <>
            <div class="toolbar max-md:flex-nowrap">
                <BackButton to="conversations" onClick={detail.close} />
                <h2 class="min-w-0">{conversationTitle(conversation)}</h2>
                <span class="hidden md:contents">
                    <Actions {...actions} />
                </span>
                <Menu label="Conversation actions" class="md:hidden">
                    <Actions {...actions} />
                </Menu>
            </div>
            <Transcript key={conversation.key} conversation={conversation} onRecall={recall} />
        </>
    );
}

function View() {
    const state = useConversations();
    const detail = useOpened();
    const open = (key: string) => {
        state.select(key);
        detail.open();
    };
    return (
        <main class={`split ${detail.opened ? "opened" : ""}`}>
            <section class="pane" aria-label="Conversations">
                <div class="scroll">
                    <ConversationList state={state} onOpen={open} />
                </div>
            </section>
            <section class="pane" aria-label="Conversation">
                <ConversationPane state={state} detail={detail} />
            </section>
        </main>
    );
}

export const conversationsTab: Tab = { label: "Conversations", view: View };
