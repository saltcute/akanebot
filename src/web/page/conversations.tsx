import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ConversationDetail, ConversationMessage, ConversationSummary } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showDecisions, showPerson } from "./dialogs.tsx";
import { act, api, confirm, count, formatTime, type Option, Pill, Select, Time, tick, toast, useStore } from "./ui.tsx";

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

function ConversationList({ state }: { state: ConversationsState }) {
    if (state.conversations === undefined) return <div class="empty">Loading…</div>;
    if (state.conversations.length === 0) return <div class="empty">No channels are allowed yet. Add one under control.groups in the config.</div>;
    return (
        <ul class="rows">
            {state.conversations.map((conversation) => (
                <li key={conversation.key}>
                    <button
                        type="button"
                        class="row"
                        aria-current={conversation.key === state.selected}
                        onClick={() => state.select(conversation.key)}
                    >
                        <div class="row-head">
                            <span class="row-title">{conversationTitle(conversation)}</span>
                            <span class="row-time">{formatTime(conversation.lastMessage?.sentAt)}</span>
                        </div>
                        <div class="preview">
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
        <details class="forward">
            <summary>Forwarded, {count(lines.length, "message", "messages")}</summary>
            {topLevel ? (
                <p class="meta">Names are only what the forward claims. She only skims this, so she may not have reached the end.</p>
            ) : undefined}
            {lines.map((line, index) => (
                <div class="forward-line" key={index}>
                    {line.by === undefined ? undefined : <b>{line.by} </b>}
                    {line.text}
                    {line.forwarded ? <Forward lines={line.forwarded} /> : undefined}
                </div>
            ))}
        </details>
    );
}

function Quote({ quoted }: { quoted: ConversationMessage["quoted"] }) {
    if (!quoted) return <div class="message-quote">Replying to an earlier message</div>;
    return (
        <div class="message-quote">
            <b>{quoted.senderName}</b> {quoted.text}
        </div>
    );
}

function Message({ message, onRecall }: { message: ConversationMessage; onRecall: (message: ConversationMessage) => void }) {
    const classes = ["message", message.isSelf && "self", message.isShadow && "shadow", message.addressed && "addressed"].filter(Boolean).join(" ");
    return (
        <article class={classes}>
            <div class="message-head">
                {message.isSelf || message.isEvent ? (
                    <b>{message.senderName}</b>
                ) : (
                    <button type="button" class="link" onClick={() => showPerson(message.senderKey)}>
                        {message.senderName}
                    </button>
                )}
                <Time at={message.sentAt} />
                {message.isShadow ? <Pill tone="warn">Shadow, not sent</Pill> : undefined}
                {message.isShadow ? undefined : (
                    <button type="button" class="why" onClick={() => showDecisions(message.messageId)}>
                        Why?
                    </button>
                )}
                {message.isSelf && !message.isShadow && !message.isEvent ? (
                    <button type="button" class="why" title="Take it back in the chat, and out of what she can see" onClick={() => onRecall(message)}>
                        Recall
                    </button>
                ) : undefined}
            </div>
            {message.isReply ? <Quote quoted={message.quoted} /> : undefined}
            <p class="message-text">{message.text}</p>
            {message.forwarded ? <Forward lines={message.forwarded} topLevel /> : undefined}
            {message.reactions.length > 0 ? (
                <div class="reactions">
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
                <div class="transcript">
                    {conversation.messages.flatMap((message, index) => [
                        ...(index === conversation.firstNewIndex
                            ? [
                                  <div class="divider" key="unread">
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

function ConversationPane({ state }: { state: ConversationsState }) {
    const [muteFor, setMuteFor] = useState("60");
    const conversation = state.conversation;
    if (!conversation) return <div class="empty">{state.conversations === undefined ? "Loading…" : "Pick a conversation."}</div>;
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
                "It's taken back in the chat and leaves her log and what she can see. QQ only allows this for a couple of minutes after sending, unless she's an admin.",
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
    return (
        <>
            <div class="toolbar">
                <h2>{conversationTitle(conversation)}</h2>
                {conversation.mutedUntil ? (
                    <button type="button" onClick={() => post("unmute", "Unmuted")}>
                        Unmute
                    </button>
                ) : (
                    <>
                        <Select label="Mute for" value={muteFor} onChange={setMuteFor} options={MUTE_CHOICES} />
                        <button type="button" onClick={() => post("mute", "Muted", { minutes: Number(muteFor) })}>
                            Mute
                        </button>
                    </>
                )}
                <button
                    type="button"
                    disabled={conversation.unread === 0}
                    title="She won't answer or remember these"
                    onClick={() => post("read", "Marked as read")}
                >
                    {conversation.unread > 0 ? `Let go of ${conversation.unread} unread` : "Nothing unread"}
                </button>
                <button type="button" disabled={conversation.undigested === 0} title="Turn what she has read into memories now" onClick={digest}>
                    {conversation.undigested > 0 ? `Save ${conversation.undigested} to memory` : "All saved"}
                </button>
                <button type="button" title="She forgets everything said here so far" onClick={clear}>
                    Clear context
                </button>
            </div>
            <Transcript key={conversation.key} conversation={conversation} onRecall={recall} />
        </>
    );
}

function View() {
    const state = useConversations();
    return (
        <main class="split">
            <section class="pane" aria-label="Conversations">
                <div class="scroll">
                    <ConversationList state={state} />
                </div>
            </section>
            <section class="pane" aria-label="Conversation">
                <ConversationPane state={state} />
            </section>
        </main>
    );
}

export const conversationsTab: Tab = { label: "Conversations", view: View };
