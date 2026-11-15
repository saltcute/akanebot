import { useEffect, useState } from "preact/hooks";
import type { HistoryMessage, HistoryPage } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showDecisions, showPerson } from "./dialogs.tsx";
import {
    act,
    api,
    confirm,
    forgotten,
    LoadMore,
    PAGE_SIZE,
    Pill,
    Search,
    Select,
    Tally,
    Time,
    useDebounced,
    useInfiniteList,
    useRoster,
    useStore,
} from "./ui.tsx";

const keyOf = (message: HistoryMessage) => `${message.channel}/${message.messageId}`;

function MessageLine({ message, onDelete }: { message: HistoryMessage; onDelete: (message: HistoryMessage) => void }) {
    return (
        <article class={`message${message.isSelf ? " self" : ""}`}>
            <div class="message-head">
                {message.isSelf || message.senderKey.endsWith(":event") ? (
                    <b>{message.senderName}</b>
                ) : (
                    <button type="button" class="link" onClick={() => showPerson(message.senderKey)}>
                        {message.senderName}
                    </button>
                )}
                <Time at={message.sentAt} />
                <span class="row-time">{message.channelName}</span>
                {message.attended ? undefined : <Pill>Not read</Pill>}
                {message.digested ? <Pill tone="ok">Digested</Pill> : undefined}
                <button type="button" class="why" onClick={() => showDecisions(message.messageId)}>
                    Why?
                </button>
                <button type="button" class="why" onClick={() => onDelete(message)}>
                    Delete
                </button>
            </div>
            {message.quoted ? (
                <div class="message-quote">
                    <b>{message.quoted.senderName}</b> {message.quoted.text}
                </div>
            ) : undefined}
            <p class="message-text">{message.text}</p>
        </article>
    );
}

function View() {
    const [search, setSearch] = useState("");
    const [channel, setChannel] = useState("");
    const [user, setUser] = useState("");
    const people = useRoster();
    const q = useDebounced(search.trim());
    const filters = { q, channel, user };
    const list = useInfiniteList<HistoryMessage, Pick<HistoryPage, "channels">>({
        keyOf,
        query: JSON.stringify(filters),
        fetchPage: async ({ offset }) => {
            const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
            for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value);
            const { messages, total, channels } = await api<HistoryPage>(`/history?${query}`);
            return { items: messages, total, extra: { channels } };
        },
    });

    const timesForgotten = useStore(forgotten);
    // Someone being forgotten takes their messages out of the log.
    useEffect(() => {
        if (timesForgotten > 0) list.reload();
    }, [timesForgotten]);

    const remove = async (message: HistoryMessage) => {
        const agreed = await confirm({
            title: "Delete this message?",
            message: "It leaves her log and what she can see. Memories already made from it stay, and the copy on Discord or QQ isn't touched.",
            action: "Delete",
        });
        if (!agreed) return;
        act(async () => {
            await api(`/history/${encodeURIComponent(message.channel)}/${encodeURIComponent(message.messageId)}`, { method: "DELETE" });
            list.remove(keyOf(message));
        }, "Deleted");
    };

    return (
        <main class="split one-pane">
            <section class="pane" aria-label="History">
                <div class="toolbar">
                    <Search label="Search messages" value={search} onInput={setSearch} />
                    <Select
                        label="Conversation"
                        value={channel}
                        onChange={setChannel}
                        options={[
                            ["", "All conversations"],
                            ...(list.extra.channels ?? []).map((option): [string, string] => [option.key, option.name]),
                        ]}
                    />
                    <Select
                        label="Person"
                        value={user}
                        onChange={setUser}
                        options={[["", "Everyone"], ...people.map((person): [string, string] => [person.key, person.name])]}
                    />
                    <Tally list={list} noun={["message", "messages"]} />
                </div>
                <div class="scroll" key={list.generation}>
                    <div class="transcript">
                        {list.items.map((message) => (
                            <MessageLine key={keyOf(message)} message={message} onDelete={remove} />
                        ))}
                    </div>
                    <LoadMore list={list} empty="No messages match." />
                </div>
            </section>
        </main>
    );
}

export const historyTab: Tab = { label: "History", view: View };
