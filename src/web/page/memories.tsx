import { useEffect, useRef, useState } from "preact/hooks";
import type { MemoryDetail as Detail, MemoriesPage, MemoryItem } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showPerson } from "./dialogs.tsx";
import {
    act,
    api,
    BackBar,
    confirm,
    count,
    Facts,
    Field,
    forgotten,
    formatTime,
    LoadMore,
    NameButton,
    type Option,
    PAGE_SIZE,
    Pill,
    Search,
    Select,
    Slider,
    Tally,
    useDebounced,
    useInfiniteList,
    useOpened,
    useStore,
} from "./ui.tsx";

const MEMORY_STATES: Record<string, string> = { active: "Active", archived: "Archived", replaced: "Replaced" };
const MEMORY_KINDS: Record<string, string> = { episode: "Episode", fact: "Fact", claim: "Claim", event: "Event" };
const MEMORY_REACHES: Record<string, string> = { group: "This group only", shared: "Shared" };

type Filters = { scope: string; kind: string; reach: string; state: string };

const keyOf = (memory: MemoryItem) => memory.id;

function memoryState(memory: MemoryItem): string {
    if (memory.supersededBy !== null) return "replaced";
    return memory.status;
}

/** Whether a memory still belongs in a list with these filters. Text search is left to the server. */
function fitsFilters(memory: MemoryItem, filters: Filters): boolean {
    return (
        (!filters.state || memoryState(memory) === filters.state) &&
        (!filters.kind || memory.kind === filters.kind) &&
        (!filters.reach || memory.reach === filters.reach) &&
        (!filters.scope || memory.scope === filters.scope)
    );
}

function MemoryRow({ memory, current, onOpen }: { memory: MemoryItem; current: boolean; onOpen: (id: number) => void }) {
    const state = memoryState(memory);
    return (
        <li>
            <button type="button" class="row" aria-current={current} onClick={() => onOpen(memory.id)}>
                <p class="mb-1 break-words">{memory.gist}</p>
                <div class="meta">
                    <Pill tone="accent">{MEMORY_KINDS[memory.kind] ?? memory.kind}</Pill>
                    {memory.reach === "shared" ? <Pill tone="ok">{MEMORY_REACHES.shared}</Pill> : undefined}
                    {state === "active" ? undefined : <Pill tone="warn">{MEMORY_STATES[state]}</Pill>}
                    <span>{memory.scopeName}</span>
                    <span>{formatTime(memory.createdAt)}</span>
                </div>
            </button>
        </li>
    );
}

function Person({ personKey, name }: { personKey: string | null; name: string | null }) {
    if (personKey?.includes(":") && !personKey.startsWith("name:") && !personKey.endsWith(":self"))
        return <NameButton onClick={() => showPerson(personKey)}>{name}</NameButton>;
    return <>{name}</>;
}

/** Keyed by memory, so what's typed here starts over when another one is picked and survives anything else. */
function MemoryDetail({
    memory,
    onChanged,
    onDeleted,
}: {
    memory: Detail;
    onChanged: (id: number) => Promise<void>;
    onDeleted: (id: number) => void;
}) {
    const [gist, setGist] = useState(memory.gist);
    const [detail, setDetail] = useState(memory.detail);
    const [importance, setImportance] = useState(memory.importance);
    const path = `/memories/${memory.id}`;
    const state = memoryState(memory);
    const otherReach = memory.reach === "shared" ? "group" : "shared";

    const save = () =>
        act(async () => {
            await api(path, { method: "PATCH", body: { gist, detail, importance } });
            await onChanged(memory.id);
        }, "Saved");
    const change = (action: string, done: string, body?: unknown) =>
        act(async () => {
            await api(`${path}/${action}`, { method: "POST", body });
            await onChanged(memory.id);
        }, done);
    const remove = async () => {
        const agreed = await confirm({ title: "Delete this memory for good?", message: "Archive is the option you can undo.", action: "Delete" });
        if (!agreed) return;
        act(async () => {
            await api(path, { method: "DELETE" });
            onDeleted(memory.id);
        }, "Deleted");
    };

    return (
        <div class="detail">
            <div class="meta">
                <Pill tone="accent">{MEMORY_KINDS[memory.kind] ?? memory.kind}</Pill>
                <Pill tone={state === "active" ? "ok" : "warn"}>{MEMORY_STATES[state]}</Pill>
                <Pill tone={memory.reach === "shared" ? "ok" : ""}>{MEMORY_REACHES[memory.reach] ?? memory.reach}</Pill>
                <span>{`#${memory.id} in ${memory.scopeName}`}</span>
            </div>
            <Field label="What she remembers">
                <textarea
                    class="textarea w-full"
                    rows={3}
                    required
                    maxLength={4000}
                    value={gist}
                    onInput={(event) => setGist(event.currentTarget.value)}
                />
            </Field>
            <Field label="Details">
                <textarea
                    class="textarea w-full"
                    rows={5}
                    maxLength={20000}
                    value={detail}
                    onInput={(event) => setDetail(event.currentTarget.value)}
                />
            </Field>
            <Slider label="Importance" value={importance} min={0} step="0.05" onChange={setImportance} />
            <div class="flex flex-wrap gap-2">
                <button type="button" class="btn btn-sm btn-primary" onClick={save}>
                    Save
                </button>
                {memory.shareable || memory.reach === "shared" ? (
                    <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => change("reach", MEMORY_REACHES[otherReach] ?? otherReach, { reach: otherReach })}
                    >
                        {memory.reach === "shared" ? "Keep in this group" : "Share with other groups"}
                    </button>
                ) : undefined}
                {state === "active" ? (
                    <button type="button" class="btn btn-sm" onClick={() => change("archive", "Archived")}>
                        Archive
                    </button>
                ) : (
                    <button type="button" class="btn btn-sm" onClick={() => change("restore", "Restored")}>
                        Restore
                    </button>
                )}
                <button type="button" class="btn btn-sm btn-error ml-auto" onClick={remove}>
                    Delete
                </button>
            </div>
            <Facts
                rows={[
                    ["About", <Person personKey={memory.subject} name={memory.subjectName ?? "Nobody in particular"} />],
                    memory.attributedTo !== null && ["Said by", <Person personKey={memory.attributedTo} name={memory.attributedToName} />],
                    ["Created", formatTime(memory.createdAt)],
                    [
                        "Recalled",
                        `${count(memory.recallCount, "time", "times")}${memory.lastRecalledAt ? `, last ${formatTime(memory.lastRecalledAt)}` : ""}`,
                    ],
                    ["Confidence", memory.confidence.toFixed(2)],
                    ["Strength", memory.strength.toFixed(2)],
                    ["Emotion", memory.salience.toFixed(2)],
                    ["Search index", memory.indexed ? "Up to date" : "Not indexed, so only keyword matches find it"],
                    memory.supersededBy !== null && ["Replaced by", `#${memory.supersededBy}`],
                ]}
            />
            <h3 class="font-semibold">Came from ({memory.sources.length})</h3>
            {memory.sources.length === 0 ? (
                <div class="meta">No source messages recorded.</div>
            ) : (
                memory.sources.map((source) => (
                    <div class="source" key={source.messageId}>
                        <Person personKey={source.speaker} name={source.displayName} />
                        {source.sentAt === null ? undefined : <span class="text-base-content/60"> {formatTime(source.sentAt)}</span>}
                        <p>{source.text ?? "(the original message has expired)"}</p>
                    </div>
                ))
            )}
        </div>
    );
}

function View() {
    const [search, setSearch] = useState("");
    const [filters, setFilters] = useState<Filters>({ scope: "", kind: "", reach: "", state: "active" });
    const [memory, setMemory] = useState<Detail | undefined>(undefined);
    const detail = useOpened();
    const shown = useRef(memory);
    shown.current = memory;
    const q = useDebounced(search.trim());
    const all = { ...filters, q };
    const list = useInfiniteList<MemoryItem, Pick<MemoriesPage, "scopes">>({
        keyOf,
        query: JSON.stringify(all),
        fetchPage: async ({ offset }) => {
            const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
            for (const [name, value] of Object.entries(all)) if (value) query.set(name, value);
            const { memories, total, scopes } = await api<MemoriesPage>(`/memories?${query}`);
            return { items: memories, total, extra: { scopes } };
        },
    });
    const filter = (name: keyof Filters) => (value: string) => setFilters((current) => ({ ...current, [name]: value }));

    const open = (id: number) =>
        act(async () => {
            setMemory(await api<Detail>(`/memories/${id}`));
            detail.open();
        });
    /** Shows the change in place. One that no longer fits the filters stays in view, marked, until the filters change. */
    const changed = async (id: number) => {
        const fresh = await api<Detail>(`/memories/${id}`);
        setMemory(fresh);
        list.replace(id, fresh, { stillMatches: fitsFilters(fresh, filters) });
    };
    const deleted = (id: number) => {
        list.remove(id);
        setMemory(undefined);
        detail.close();
    };

    const timesForgotten = useStore(forgotten);
    // Someone being forgotten deletes every memory about them, which may include the one that's open.
    useEffect(() => {
        if (timesForgotten === 0) return;
        list.reload();
        if (shown.current) api<Detail>(`/memories/${shown.current.id}`).then(setMemory, () => setMemory(undefined));
    }, [timesForgotten]);

    const options = (labels: Record<string, string>): Option[] => Object.entries(labels);
    return (
        <main class={`split wide-list ${detail.opened ? "opened" : ""}`}>
            <section class="pane" aria-label="Memories">
                <div class="toolbar">
                    <Search label="Search memories" value={search} onInput={setSearch} />
                    <div class="sideways">
                        <Select
                            label="State"
                            value={filters.state}
                            onChange={filter("state")}
                            options={[...options(MEMORY_STATES), ["", "Any state"]]}
                        />
                        <Select label="Kind" value={filters.kind} onChange={filter("kind")} options={[["", "Any kind"], ...options(MEMORY_KINDS)]} />
                        <Select
                            label="Reach"
                            value={filters.reach}
                            onChange={filter("reach")}
                            options={[["", "Any reach"], ...options(MEMORY_REACHES)]}
                        />
                        <Select
                            label="Conversation"
                            value={filters.scope}
                            onChange={filter("scope")}
                            options={[["", "All conversations"], ...(list.extra.scopes ?? []).map((scope): Option => [scope.key, scope.name])]}
                        />
                        <Tally list={list} noun={["memory", "memories"]} />
                    </div>
                </div>
                <div class="scroll" key={list.generation}>
                    <ul>
                        {list.items.map((item) => (
                            <MemoryRow key={item.id} memory={item} current={item.id === memory?.id} onOpen={open} />
                        ))}
                    </ul>
                    <LoadMore list={list} empty="No memories match." />
                </div>
            </section>
            <section class="pane" aria-label="Memory">
                <BackBar to="Memories" onClick={detail.close} />
                <div class="scroll">
                    {memory ? (
                        <MemoryDetail key={memory.id} memory={memory} onChanged={changed} onDeleted={deleted} />
                    ) : (
                        <div class="empty">Pick a memory to read or change it.</div>
                    )}
                </div>
            </section>
        </main>
    );
}

export const memoriesTab: Tab = { label: "Memories", view: View };
