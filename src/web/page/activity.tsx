import { useState } from "preact/hooks";
import type { ActivityEvent, ActivityPage } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showDecisions } from "./dialogs.tsx";
import { api, LoadMore, type Option, Pill, Select, SmallButton, Time, useInfiniteList } from "./ui.tsx";

const EVENTS_PER_PAGE = 100;

const keyOf = (event: ActivityEvent) => event.seq;

function EventLine({ event }: { event: ActivityEvent }) {
    const hasDetail = event.detail !== undefined && Object.keys(event.detail).length > 0;
    return (
        <div class="event border-t border-base-300 py-2 text-sm">
            <div class="flex flex-wrap items-center gap-2">
                <Pill tone={event.kind === "alert" ? "danger" : "accent"}>{event.kind}</Pill>
                <span class="text-base-content/60">
                    <Time at={event.at} />
                </span>
                {event.channelName ? <span class="text-base-content/60">{event.channelName}</span> : undefined}
                {event.messageId ? (
                    <span class="ml-auto">
                        <SmallButton onClick={() => event.messageId && showDecisions(event.messageId)}>Why?</SmallButton>
                    </span>
                ) : undefined}
            </div>
            {hasDetail ? <pre>{JSON.stringify(event.detail, null, 2)}</pre> : undefined}
        </div>
    );
}

function View() {
    const [kind, setKind] = useState("");
    const [channel, setChannel] = useState("");
    const filters = { kind, channel };
    const list = useInfiniteList<ActivityEvent, Pick<ActivityPage, "kinds" | "channels">>({
        keyOf,
        pageSize: EVENTS_PER_PAGE,
        query: JSON.stringify(filters),
        // Newer events keep arriving at the top, so each page carries on below the last one shown rather than from a count.
        fetchPage: async ({ last }) => {
            const query = new URLSearchParams({ limit: String(EVENTS_PER_PAGE) });
            if (last) query.set("before", String(last.seq));
            for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value);
            const { events, done, kinds, channels } = await api<ActivityPage>(`/trace?${query}`);
            return { items: events, done, extra: { kinds, channels } };
        },
    });
    return (
        <main class="split one-pane">
            <section class="pane" aria-label="Activity">
                <div class="toolbar">
                    <div class="sideways">
                        <Select
                            label="Kind"
                            value={kind}
                            onChange={setKind}
                            options={[["", "Every kind"], ...(list.extra.kinds ?? []).map((option): Option => [option, option])]}
                        />
                        <Select
                            label="Conversation"
                            value={channel}
                            onChange={setChannel}
                            options={[["", "All conversations"], ...(list.extra.channels ?? []).map((option): Option => [option.key, option.name])]}
                        />
                        <button type="button" class="btn btn-sm" onClick={list.reload}>
                            Show newest
                        </button>
                    </div>
                    <span class="meta">Since the bot last started. Open Why? for the full record of a message.</span>
                </div>
                <div class="scroll" key={list.generation}>
                    <div class="px-4 pb-4">
                        {list.items.map((event) => (
                            <EventLine key={event.seq} event={event} />
                        ))}
                    </div>
                    <LoadMore list={list} empty="Nothing recorded yet." />
                </div>
            </section>
        </main>
    );
}

export const activityTab: Tab = { label: "Activity", view: View };
