import { useEffect, useRef, useState } from "preact/hooks";
import type { ResearchSession } from "../api-types.ts";
import { act, api, confirm, Pill, Time, tick, useStore } from "./ui.tsx";

type Entry = ResearchSession["entries"][number];
type Action = "guide" | "remember" | "resume" | "stop";
const KEY_NAME = /^[A-Z][A-Z0-9_]{0,40}_(?:KEY|TOKEN|SECRET)$/;
const MAX_KEYS = 4;

/**
 * The keys a program's work asked for, and any the operator added. A value goes to the server once and is never sent back, so
 * the inputs only ever hold what the operator is typing.
 */
function Keys({ session, changed }: { session: ResearchSession; changed: () => void }) {
    const [values, setValues] = useState<Record<string, string>>({});
    const [name, setName] = useState("");
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        setValues({});
        setName("");
    }, [session.id]);
    async function save(key: string, value: string | null) {
        setBusy(true);
        const ok = await act(
            () => api("/learning/sessions/keys", { method: "PUT", body: { id: session.id, name: key, value } }),
            value === null ? "Key removed" : "Key saved. Resume research to use it.",
        );
        setBusy(false);
        if (ok) {
            setValues((current) => ({ ...current, [key]: "" }));
            if (key === name) setName("");
            changed();
        }
    }
    const typed = name.trim();
    const adding = KEY_NAME.test(typed) && !session.keys.some((k) => k.name === typed);
    return (
        <section aria-label="Keys" class="space-y-2">
            <h3 class="font-medium">Keys</h3>
            <p class="text-xs text-base-content/70">
                API keys or tokens the program needs. Only this task's sandbox runs get them, as environment variables, and they're never shown here
                again.
            </p>
            {session.keys.map((key) => (
                <div key={key.name} class="rounded-box bg-base-200 p-2 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                        <code class="text-sm break-all">{key.name}</code>
                        <Pill tone={key.set ? "ok" : "warn"}>{key.set ? "Set" : "Needed"}</Pill>
                    </div>
                    {key.purpose && (
                        <p class="text-sm break-words">
                            <bdi>{key.purpose}</bdi>
                        </p>
                    )}
                    <div class="flex gap-2 flex-wrap">
                        <input
                            type="password"
                            class="input input-sm grow min-w-0"
                            aria-label={`Value for ${key.name}`}
                            autocomplete="off"
                            placeholder={key.set ? "Enter a new value to replace it" : "Paste the key"}
                            value={values[key.name] ?? ""}
                            disabled={busy}
                            onInput={(event) => setValues((current) => ({ ...current, [key.name]: event.currentTarget.value }))}
                        />
                        <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={busy || !values[key.name]?.trim()}
                            onClick={() => save(key.name, values[key.name]?.trim() ?? "")}
                        >
                            Save
                        </button>
                        {key.set && (
                            <button type="button" class="btn btn-sm btn-outline btn-error" disabled={busy} onClick={() => save(key.name, null)}>
                                Remove
                            </button>
                        )}
                    </div>
                </div>
            ))}
            {session.keys.length < MAX_KEYS && (
                <div class="flex gap-2 flex-wrap">
                    <input
                        class="input input-sm min-w-0"
                        aria-label="New key name"
                        autocomplete="off"
                        placeholder="PIXIV_API_KEY"
                        value={name}
                        disabled={busy}
                        onInput={(event) => setName(event.currentTarget.value.toUpperCase())}
                    />
                    <input
                        type="password"
                        class="input input-sm grow min-w-0"
                        aria-label="New key value"
                        autocomplete="off"
                        placeholder="Value"
                        value={values[typed] ?? ""}
                        disabled={busy || !adding}
                        onInput={(event) => setValues((current) => ({ ...current, [typed]: event.currentTarget.value }))}
                    />
                    <button
                        type="button"
                        class="btn btn-sm"
                        disabled={busy || !adding || !values[typed]?.trim()}
                        onClick={() => save(typed, values[typed]?.trim() ?? "")}
                    >
                        Add key
                    </button>
                </div>
            )}
        </section>
    );
}

function describe(event: Entry) {
    switch (event.kind) {
        case "method_found":
            return "Found a viable method";
        case "prototype_ready":
            return "First implementation ready";
        case "need_example":
            return "Input requested · Give a public example";
        case "need_scope":
            return "Input requested · Which part should Akane prioritize?";
        case "need_approach":
            return "Input requested · Suggest another approach";
        case "guide":
            return "Operator guidance";
        case "remember":
            return "Saved for this skill";
        case "resume":
            return "Continue research";
        case "queued":
            return "Queued";
        case "running":
            return "Starting a clean workspace";
        case "thinking":
            return "Codex started the turn";
        case "search":
            return "Searching public documentation";
        case "searched":
            return "Web search finished";
        case "shell":
            return "Running a shell command in the workspace";
        case "ran":
            return "Shell command finished";
        case "tool_failed":
            return "A tool call failed";
        case "testing":
            return "Running the examples again in a fresh workspace";
        case "completed":
            return "Finished · see Learned skills below";
        case "stopped":
            return "Stopped";
        case "interrupted":
            return "Interrupted by a restart";
        case "failed":
            return "Research failed. Check the worker and resume to try again.";
        case "used":
            return `Used in chat · ${event.outcome ?? "unknown"}`;
        default:
            return event.kind;
    }
}

type Note = ResearchSession["notes"][number];

function RememberedNotes({ session, changed }: { session: ResearchSession; changed: () => void }) {
    const [editing, edit] = useState<Note>();
    const [draft, setDraft] = useState("");
    const [busy, setBusy] = useState(false);
    const { id, run, notes } = session;
    const text = draft.trim();
    async function save(note?: Note, value: string | null = text) {
        if (busy) return;
        if (value === null && !(await confirm({ title: "Delete remembered note?", message: note?.text ?? "", action: "Delete" }))) return;
        setBusy(true);
        const ok = await act(
            () =>
                note
                    ? api("/learning/sessions/notes", { method: "PUT", body: { id, run, seq: note.seq, previous: note.text, text: value } })
                    : api("/learning/sessions", { method: "POST", body: { id, run, action: "remember", text: value } }),
            value === null ? "Note deleted" : "Note saved",
        );
        setBusy(false);
        if (ok && value !== null) {
            edit(undefined);
            setDraft("");
        }
        changed();
    }
    return (
        <section aria-label="Remembered notes" class="space-y-2">
            <h3 class="font-semibold">Remembered notes ({notes.length})</h3>
            <p class="text-xs text-base-content/70">
                New notes also go to any running worker. Editing or deleting a note can't undo guidance already read. Future runs use the last 10
                notes. Keep keys out of notes.
            </p>
            <ul class="divide-y divide-base-300">
                {notes.map((note) => (
                    <li key={note.seq} class="flex items-center gap-2 py-2">
                        <bdi class="flex-1 min-w-0 wrap-anywhere">{note.text}</bdi>
                        <button
                            type="button"
                            class="btn btn-xs"
                            disabled={busy || !!editing || !!draft}
                            onClick={() => {
                                edit(note);
                                setDraft(note.text);
                            }}
                        >
                            Edit
                        </button>
                        <button type="button" class="btn btn-xs btn-ghost text-error" disabled={busy || !!editing} onClick={() => save(note, null)}>
                            Delete
                        </button>
                    </li>
                ))}
            </ul>
            <form
                class="flex gap-2 flex-wrap"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (text.length >= 2) void save(editing);
                }}
            >
                <input
                    class="input input-sm flex-1 min-w-40"
                    aria-label={editing ? "Edit remembered note" : "New remembered note"}
                    placeholder="Prefer keyword search"
                    disabled={busy}
                    maxLength={500}
                    value={draft}
                    onInput={(event) => setDraft(event.currentTarget.value)}
                />
                <button class="btn btn-sm" type="submit" disabled={busy || text.length < 2 || text === editing?.text}>
                    {editing ? "Save changes" : "Add note"}
                </button>
                {editing && (
                    <button
                        type="button"
                        class="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => {
                            edit(undefined);
                            setDraft("");
                        }}
                    >
                        Cancel
                    </button>
                )}
            </form>
        </section>
    );
}

export function ResearchConversations({ refreshId, onResult }: { refreshId: number; onResult: () => Promise<void> }) {
    const poll = useStore(tick);
    const [sessions, setSessions] = useState<ResearchSession[]>([]);
    const [selected, select] = useState(0);
    const [busy, setBusy] = useState(false);
    const [drafts, setDrafts] = useState<Record<number, string>>({});
    const [reload, bump] = useState(0);
    const [error, setError] = useState(false);
    const results = useRef<string>();
    const log = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    useEffect(() => {
        let live = true;
        api<{ sessions: ResearchSession[] }>("/learning/sessions").then(
            (data) => {
                if (!live) return;
                setError(false);
                const ids = data.sessions
                    .filter((s) => s.state === "completed")
                    .map((s) => `${s.id}.${s.run}`)
                    .sort()
                    .join(",");
                if (results.current !== undefined && ids !== results.current) void act(onResult);
                results.current = ids;
                setSessions(data.sessions);
                select((current) => (data.sessions.some((s) => s.id === current) ? current : (data.sessions[0]?.id ?? 0)));
            },
            () => {
                if (live) setError(true);
            },
        );
        return () => {
            live = false;
        };
    }, [poll, refreshId, reload]);
    const session = sessions.find((s) => s.id === selected) ?? sessions[0];
    useEffect(() => {
        follow.current = true;
    }, [session?.id]);
    useEffect(() => {
        if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
    }, [session?.id, session?.updated, session?.entries.length]);
    if (error) return <p class="alert alert-warning">Could not load research conversations. Retrying…</p>;
    if (!session) return <p class="text-sm">Ask Akane to learn something to start a research conversation.</p>;
    const active = session.state === "running" || session.state === "queued";
    const text = drafts[session.id] ?? "";
    const update = (value: string) => setDrafts((current) => ({ ...current, [session.id]: value }));
    async function submit(action: Action) {
        if (!session || busy) return;
        const message = action === "stop" ? "" : text.trim();
        if (
            action === "resume" &&
            !(await confirm({
                title: "Resume research?",
                message:
                    "Start a fresh Codex run with the previous findings and your guidance. This uses subscription quota. A new report can replace an approved version.",
                action: "Resume",
                danger: false,
            }))
        )
            return;
        setBusy(true);
        const ok = await act(() => api("/learning/sessions", { method: "POST", body: { id: session.id, run: session.run, action, text: message } }));
        setBusy(false);
        if (ok && action !== "stop") update("");
        follow.current = true;
        bump((value) => value + 1);
    }
    return (
        <section class="card card-border bg-base-100 min-w-0" aria-label="Research conversation">
            <div class="card-body gap-3 min-w-0">
                <header class="flex items-center flex-wrap gap-2">
                    <h2 class="card-title">Research conversation</h2>
                    <Pill tone={active ? "accent" : session.state === "completed" ? "ok" : ""}>{session.state}</Pill>
                    <span class="text-xs text-base-content/60">Run {session.run}</span>
                </header>
                <select
                    class="select w-full"
                    aria-label="Choose research"
                    value={session.id}
                    disabled={busy}
                    onChange={(event) => select(Number(event.currentTarget.value))}
                >
                    {sessions.map((s) => (
                        <option key={s.id} value={s.id}>
                            #{s.id} · {s.topic} · {s.state}
                        </option>
                    ))}
                </select>
                <div
                    role="log"
                    ref={log}
                    aria-label="Session timeline"
                    class="rounded-box bg-base-200 min-w-0 max-h-72 overflow-auto p-3 space-y-2"
                    onScroll={(e) => {
                        const element = e.currentTarget;
                        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
                    }}
                >
                    {session.entries.map((e) => {
                        const operator = e.kind === "guide" || e.kind === "remember" || e.kind === "resume";
                        return (
                            <div key={e.seq} class={operator ? "ml-auto w-fit max-w-[92%] rounded-box bg-primary/10 px-3 py-2" : "break-words"}>
                                <div class="flex items-center gap-2 flex-wrap">
                                    <span class="text-xs text-base-content/60">
                                        <Time at={e.at} />
                                    </span>
                                    <span class="text-sm font-medium">{describe(e)}</span>
                                    {operator && e.text && (
                                        <Pill>{e.delivered ? "Delivered" : e.run === session.run && active ? "Pending" : "Saved"}</Pill>
                                    )}
                                </div>
                                {e.text && (
                                    <p class="mt-1 whitespace-pre-wrap break-all">
                                        <bdi>{e.text}</bdi>
                                    </p>
                                )}
                            </div>
                        );
                    })}
                </div>
                <RememberedNotes key={`${session.id}.${session.run}`} session={session} changed={() => bump((value) => value + 1)} />
                {session.skill === "program" && <Keys session={session} changed={() => bump((value) => value + 1)} />}
                <textarea
                    class="textarea w-full"
                    aria-label="Research guidance"
                    maxLength={500}
                    placeholder="Try Playwright and focus on keyword search."
                    value={text}
                    disabled={busy}
                    onInput={(event) => update(event.currentTarget.value)}
                />
                <p class="text-xs text-base-content/70">
                    Your instruction goes to the worker as written and overrides its own choices. Put keys under Keys, never here. Remember saves a
                    preference for this skill.
                </p>
                <div class="flex gap-2 flex-wrap">
                    <button
                        type="button"
                        class="btn btn-sm btn-primary"
                        disabled={busy || (active && !text.trim())}
                        onClick={() => submit(active ? "guide" : "resume")}
                    >
                        {active ? "Send guidance" : "Resume research"}
                    </button>
                    <button type="button" class="btn btn-sm" disabled={busy || !text.trim()} onClick={() => submit("remember")}>
                        Remember
                    </button>
                    {active && (
                        <button type="button" class="btn btn-sm btn-outline btn-error ml-auto" disabled={busy} onClick={() => submit("stop")}>
                            Stop
                        </button>
                    )}
                </div>
            </div>
        </section>
    );
}
