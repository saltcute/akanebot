// Everything shown here can come from strangers in a chat. JSX only ever makes text nodes from it, and nothing in the page
// may hand Preact a string to parse as markup.

import { type ComponentChildren, Fragment } from "preact";
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "preact/hooks";
import type { PersonSummary, TraceEvent } from "../api-types.ts";

const TOKEN_KEY = "akanebot.token";
const TOAST_MS = 3500;
export const BODY_STATES: Record<string, string> = { idle: "Idle", reading: "Reading", composing: "Writing", sending: "Typing", away: "Away" };
export const PAGE_SIZE = 50;
export const SEARCH_DELAY_MS = 250;
/** How far below the bottom of a list the next page starts loading. */
const PRELOAD_MARGIN = "600px";

export const session = {
    token: sessionStorage.getItem(TOKEN_KEY) ?? "",
    remember(token: string): void {
        session.token = token;
        sessionStorage.setItem(TOKEN_KEY, token);
    },
    clear(): void {
        session.token = "";
        sessionStorage.removeItem(TOKEN_KEY);
    },
};

/** Set by the page shell, so a view can ask for things only the shell knows how to do. */
export const hooks = {
    onUnauthorized: (): void => {},
};

export type Store<T> = {
    get(): T;
    set(next: T | ((current: T) => T)): void;
    subscribe(listener: () => void): () => void;
};

/** A value several parts of the page watch. */
export function createStore<T>(initial: T): Store<T> {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
        get: () => value,
        set(next) {
            value = typeof next === "function" ? (next as (current: T) => T)(value) : next;
            for (const listener of listeners) listener();
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}

export function useStore<T>(store: Store<T>): T {
    const [, redraw] = useReducer((tick: number) => tick + 1, 0);
    useEffect(() => store.subscribe(() => redraw(undefined)), [store]);
    return store.get();
}

/** Bumped on every poll. Tabs that follow the bot fetch again when it changes. */
export const tick = createStore(0);

/** Bumped when someone is forgotten, so every view drops what it showed of them. */
export const forgotten = createStore(0);

export function count(amount: number, singular: string, plural: string): string {
    return `${amount} ${amount === 1 ? singular : plural}`;
}

export type Tone = "" | "accent" | "warn" | "danger" | "ok";

/** Solid, because silk's status colors are pastel and only read well as a fill behind their own content color. */
const TONES: Record<Tone, string> = {
    "": "badge-ghost",
    accent: "badge-info",
    warn: "badge-warning",
    danger: "badge-error",
    ok: "badge-success",
};

export function Pill({ tone = "", children }: { tone?: Tone; children?: ComponentChildren }) {
    return <span class={`badge badge-sm whitespace-nowrap ${TONES[tone]}`}>{children}</span>;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(message: string): void {
    const box = document.getElementById("toast");
    if (!box) return;
    box.textContent = message;
    box.classList.replace("opacity-0", "opacity-100");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.replace("opacity-100", "opacity-0"), TOAST_MS);
}

type RequestOptions = { method?: string; body?: unknown };

async function request(path: string, options: RequestOptions): Promise<Response> {
    const response = await fetch(`/api${path}`, {
        method: options.method ?? "GET",
        headers: {
            authorization: `Bearer ${session.token}`,
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    if (response.status === 401) {
        hooks.onUnauthorized();
        throw new Error("Signed out");
    }
    return response;
}

/** For binary responses. An <img src> can't send the auth header, so pictures come through here. */
export async function apiBlob(path: string): Promise<Blob> {
    const response = await request(path, {});
    if (!response.ok) throw new Error("That didn't work");
    return response.blob();
}

/** `T` is what the route answers with, from the same types the server's routes use. */
export async function api<T = { ok: true }>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await request(path, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "That didn't work");
    return data as T;
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Runs something the operator asked for, and reports any failure where they can see it. Resolves to whether it worked. */
export async function act(work: () => unknown, done?: string): Promise<boolean> {
    try {
        await work();
        if (done) toast(done);
        return true;
    } catch (error) {
        toast(errorMessage(error));
        return false;
    }
}

/** Rounds up, so a wait is never shown as zero. */
export function minutesLeft(ms: number): number {
    return Math.ceil(ms / 60_000);
}

export function formatTime(at: number | null | undefined): string {
    if (at === null || at === undefined) return "";
    const date = new Date(at);
    const sameDay = date.toDateString() === new Date().toDateString();
    return date.toLocaleString(
        undefined,
        sameDay ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
    );
}

export function Time({ at }: { at: number }) {
    return <time dateTime={new Date(at).toISOString()}>{formatTime(at)}</time>;
}

export type Fact = [label: string, value: ComponentChildren] | undefined | false;

export function Facts({ rows }: { rows: Fact[] }) {
    return (
        <dl class="facts">
            {rows.map((row) =>
                row ? (
                    <Fragment key={row[0]}>
                        <dt>{row[0]}</dt>
                        <dd>{row[1]}</dd>
                    </Fragment>
                ) : undefined,
            )}
        </dl>
    );
}

type Modal = { id: number; render: () => ComponentChildren; dismiss: () => void };

/** Modals are drawn by the shell, on top of whatever tab is showing, so opening one never redraws the page beneath it. */
const modals = createStore<Modal[]>([]);
let nextModal = 0;

/** Shows `render(close)` in a modal, and resolves with whatever is passed to `close`, or undefined if it was dismissed. */
export function openModal<T = undefined>(render: (close: (value?: T) => void) => ComponentChildren): Promise<T | undefined> {
    return new Promise((resolve) => {
        const id = nextModal++;
        const close = (value?: T) => {
            modals.set((open) => open.filter((modal) => modal.id !== id));
            resolve(value);
        };
        modals.set((open) => [...open, { id, render: () => render(close), dismiss: () => close() }]);
    });
}

/** Asks in the page instead of with the browser's confirm(). Resolves to true only if they agreed. */
export async function confirm(question: { title: string; message?: string; action: string; danger?: boolean }): Promise<boolean> {
    const agreed = await openModal<boolean>((close) => (
        <>
            <ModalTitle>{question.title}</ModalTitle>
            {question.message ? <p>{question.message}</p> : undefined}
            <div class="modal-action">
                <button type="button" class="btn btn-ghost" autofocus onClick={() => close(false)}>
                    Cancel
                </button>
                <button type="button" class={`btn ${question.danger === false ? "btn-primary" : "btn-error"}`} onClick={() => close(true)}>
                    {question.action}
                </button>
            </div>
        </>
    ));
    return agreed === true;
}

export function ModalTitle({ children }: { children: ComponentChildren }) {
    return <h2 class="mb-3 text-lg font-bold break-words">{children}</h2>;
}

/** A modal with a close button, for things to read rather than answer. */
export function showModal(render: (close: () => void) => ComponentChildren): Promise<undefined> {
    return openModal((close) => (
        <>
            {render(close)}
            <div class="modal-action">
                <button type="button" class="btn" onClick={() => close()}>
                    Close
                </button>
            </div>
        </>
    ));
}

function ModalDialog({ modal }: { modal: Modal }) {
    const ref = useRef<HTMLDialogElement>(null);
    useLayoutEffect(() => {
        if (ref.current && !ref.current.open) ref.current.showModal();
    }, []);
    // Escape closes a <dialog> by itself, so the stack is told to forget it.
    return (
        <dialog ref={ref} class="modal" onClose={modal.dismiss}>
            <div class="modal-box flex max-w-2xl flex-col gap-2">{modal.render()}</div>
        </dialog>
    );
}

export function Modals() {
    const open = useStore(modals);
    return (
        <>
            {open.map((modal) => (
                <ModalDialog key={modal.id} modal={modal} />
            ))}
        </>
    );
}

/** The people to filter by, fetched once when a tab opens. */
export function useRoster(): PersonSummary[] {
    const [people, setPeople] = useState<PersonSummary[]>([]);
    useEffect(() => {
        api<{ people: PersonSummary[] }>("/people")
            .then(({ people: roster }) => setPeople(roster))
            .catch(() => {});
    }, []);
    return people;
}

/** The value once it has stopped changing for a moment, so a search doesn't run on every key. */
export function useDebounced<T>(value: T, delay = SEARCH_DELAY_MS): T {
    const [settled, setSettled] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), delay);
        return () => clearTimeout(timer);
    }, [value, delay]);
    return settled;
}

export type Page<T, Extra> = { items: T[]; total?: number | undefined; done?: boolean | undefined; extra: Extra };

type ListState<T, Extra> = {
    items: T[];
    total: number | undefined;
    extra: Partial<Extra>;
    loading: boolean;
    done: boolean;
    failed: boolean;
    /** Changes whenever the list starts over, so the pane can go back to the top. */
    generation: number;
};

export type InfiniteList<T, Extra> = ListState<T, Extra> & {
    loadMore(): void;
    reload(): void;
    /** Takes out one that's gone for good. */
    remove(key: string | number): void;
    /** Redraws one in place. `stillMatches: false` is for one that no longer fits the filters but stays in view until they change. */
    replace(key: string | number, item: T, options?: { stillMatches?: boolean }): void;
};

/**
 * A list that fetches more as it's scrolled. Changes the operator makes are applied to what's already shown, so the list never
 * jumps back to the top after one. `offset` counts what the server would still match, which is why taking one out moves it back.
 */
export function useInfiniteList<T, Extra = Record<string, never>>(options: {
    fetchPage: (position: { offset: number; last: T | undefined }) => Promise<Page<T, Extra>>;
    keyOf: (item: T) => string | number;
    /** Every filter as one string, so a change in any of them starts over. */
    query: string;
    pageSize?: number;
}): InfiniteList<T, Extra> {
    const { keyOf, query, pageSize = PAGE_SIZE } = options;
    const [state, setState] = useState<ListState<T, Extra>>({
        items: [],
        total: undefined,
        extra: {},
        loading: true,
        done: false,
        failed: false,
        generation: 0,
    });
    const generation = useRef(0);
    const offset = useRef(0);
    const busy = useRef(false);
    const fetchPage = useRef(options.fetchPage);
    fetchPage.current = options.fetchPage;
    const items = useRef(state.items);
    items.current = state.items;

    const load = useCallback(
        async (fresh: boolean) => {
            if (busy.current && !fresh) return;
            const mine = fresh ? ++generation.current : generation.current;
            busy.current = true;
            if (fresh) {
                offset.current = 0;
                setState((current) => ({ ...current, items: [], total: undefined, loading: true, done: false, failed: false, generation: mine }));
            } else {
                setState((current) => ({ ...current, loading: true, failed: false }));
            }
            try {
                const page = await fetchPage.current({ offset: offset.current, last: fresh ? undefined : items.current.at(-1) });
                if (mine !== generation.current) return;
                offset.current += page.items.length;
                const done = page.done ?? (page.items.length < pageSize || (page.total !== undefined && offset.current >= page.total));
                setState((current) => {
                    const seen = new Set(current.items.map(keyOf));
                    const merged = [...current.items, ...page.items.filter((item) => !seen.has(keyOf(item)))];
                    return { ...current, items: merged, total: page.total, extra: page.extra, loading: false, done };
                });
            } catch (error) {
                if (mine !== generation.current) return;
                toast(errorMessage(error));
                setState((current) => ({ ...current, loading: false, failed: true }));
            } finally {
                if (mine === generation.current) busy.current = false;
            }
        },
        [keyOf, pageSize],
    );

    // A new query is the reason to start over.
    useEffect(() => {
        load(true);
    }, [query, load]);

    return {
        ...state,
        loadMore: () => load(false),
        reload: () => load(true),
        remove(key) {
            if (!items.current.some((item) => keyOf(item) === key)) return;
            offset.current = Math.max(0, offset.current - 1);
            setState((current) => ({
                ...current,
                items: current.items.filter((item) => keyOf(item) !== key),
                total: current.total === undefined ? undefined : current.total - 1,
            }));
        },
        replace(key, item, { stillMatches = true } = {}) {
            if (!stillMatches) offset.current = Math.max(0, offset.current - 1);
            setState((current) => ({ ...current, items: current.items.map((existing) => (keyOf(existing) === key ? item : existing)) }));
        },
    };
}

/** Sits under a list and asks for more whenever it comes near the bottom of the scrolling pane. */
export function LoadMore<T, Extra>({ list, empty }: { list: InfiniteList<T, Extra>; empty: string }) {
    const ref = useRef<HTMLDivElement>(null);
    const [near, setNear] = useState(false);
    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        const observer = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting ?? false), {
            root: element.closest(".scroll"),
            rootMargin: `0px 0px ${PRELOAD_MARGIN} 0px`,
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    // Checked after every page too, because a short page leaves the sentinel in view without it ever crossing back in.
    useEffect(() => {
        if (near && !list.loading && !list.done && !list.failed) list.loadMore();
    });
    let note: ComponentChildren;
    if (list.failed)
        note = (
            <button type="button" class="btn btn-sm" onClick={list.loadMore}>
                Try again
            </button>
        );
    else if (list.loading) note = <Loading />;
    else if (list.items.length === 0) note = empty;
    else if (list.done && list.items.length > PAGE_SIZE) note = "That's everything.";
    return (
        <div ref={ref} class={list.items.length === 0 && !list.loading ? "empty" : "list-end"}>
            {note}
        </div>
    );
}

/** How many are showing, out of how many match. */
export function Tally<T, Extra>({ list, noun }: { list: InfiniteList<T, Extra>; noun: [singular: string, plural: string] }) {
    if (list.total === undefined) return null;
    return <span class="meta">{list.items.length < list.total ? `${list.items.length} of ${list.total}` : count(list.total, ...noun)}</span>;
}

/** A person's name that opens what she knows of them. */
export function NameButton({ onClick, children }: { onClick: () => void; children: ComponentChildren }) {
    return (
        <button type="button" class="link link-hover font-semibold" onClick={onClick}>
            {children}
        </button>
    );
}

/** A quiet button that sits beside a message, like Why? or Delete. */
export function SmallButton({ onClick, title, children }: { onClick: () => void; title?: string; children: ComponentChildren }) {
    return (
        <button type="button" class="btn btn-ghost btn-xs" title={title} onClick={onClick}>
            {children}
        </button>
    );
}

export function QuoteBox({ children }: { children: ComponentChildren }) {
    return <div class="mb-1 line-clamp-3 border-l-2 border-current/30 pl-2 text-sm break-words whitespace-pre-wrap opacity-70">{children}</div>;
}

/** A labelled input. The label wraps it, so clicking the words focuses the input. */
export function Field({ label, children }: { label: string; children: ComponentChildren }) {
    return (
        // biome-ignore lint/a11y/noLabelWithoutControl: every caller passes the input it labels as a child.
        <label class="flex flex-col gap-1">
            <span class="text-sm text-base-content/60">{label}</span>
            {children}
        </label>
    );
}

/** A slider with its value beside it, at a fixed width so the slider doesn't resize as the readout changes. */
export function Slider({
    label,
    value,
    min,
    step = "0.01",
    onChange,
}: {
    label: string;
    value: number;
    min: number;
    step?: string;
    onChange: (value: number) => void;
}) {
    return (
        <Field label={label}>
            <div class="flex items-center gap-3">
                <input
                    type="range"
                    class="range range-sm range-primary flex-1"
                    min={min}
                    max="1"
                    step={step}
                    aria-label={label}
                    value={value}
                    onInput={(event) => onChange(Number(event.currentTarget.value))}
                />
                <output class="w-[5ch] flex-none text-right text-sm tabular-nums">{value.toFixed(2)}</output>
            </div>
        </Field>
    );
}

export function Loading() {
    return <span class="loading loading-dots loading-sm" role="status" aria-label="Loading" />;
}

export function Search({ value, onInput, label }: { value: string; onInput: (value: string) => void; label: string }) {
    return (
        <input
            type="search"
            class="input input-sm min-w-0 flex-[1_1_160px]"
            placeholder={label}
            aria-label={label}
            value={value}
            onInput={(event) => onInput(event.currentTarget.value)}
        />
    );
}

export type Option = [value: string, text: string];

export function Select({
    value,
    onChange,
    label,
    options,
    join = false,
}: {
    value: string;
    onChange: (value: string) => void;
    label: string;
    options: Option[];
    join?: boolean;
}) {
    return (
        <select
            class={`select select-sm w-auto ${join ? "join-item" : ""}`}
            aria-label={label}
            value={value}
            onChange={(event) => onChange(event.currentTarget.value)}
        >
            {options.map(([option, text]) => (
                <option key={option} value={option}>
                    {text}
                </option>
            ))}
        </select>
    );
}

export function Events({ events }: { events: readonly TraceEvent[] }) {
    return (
        <>
            {events.map((event, index) => (
                <div class="event border-t border-base-300 py-2 text-sm" key={index}>
                    <b>{event.kind}</b> <span class="text-base-content/60">· {formatTime(event.at)}</span>
                    {event.detail ? <pre>{JSON.stringify(event.detail, null, 2)}</pre> : undefined}
                </div>
            ))}
        </>
    );
}
