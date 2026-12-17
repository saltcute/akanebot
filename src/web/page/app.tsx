// Everything shown here can come from strangers in a chat, so text only ever enters the page as text nodes.

import { type FunctionComponent, render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { RuntimeStatus, StatusResponse, TraceEvent } from "../api-types.ts";
import { activityTab } from "./activity.tsx";
import { conversationsTab } from "./conversations.tsx";
import { historyTab } from "./history.tsx";
import { imagesTab } from "./images.tsx";
import { learningTab } from "./learning.tsx";
import { memoriesTab } from "./memories.tsx";
import { peopleTab } from "./people.tsx";
import { settingsTab } from "./settings.tsx";
import { statusTab } from "./status.tsx";
import {
    act,
    api,
    BODY_STATES,
    confirm,
    createStore,
    Events,
    errorMessage,
    Facts,
    hooks,
    Menu,
    Modals,
    ModalTitle,
    minutesLeft,
    Pill,
    session,
    showModal,
    tick,
    useStore,
} from "./ui.tsx";

const POLL_MS = 3000;
const TAB_KEY = "akanebot.tab";

export type Tab = { label: string; view: FunctionComponent };

const TABS = {
    conversations: conversationsTab,
    history: historyTab,
    memories: memoriesTab,
    images: imagesTab,
    learning: learningTab,
    people: peopleTab,
    status: statusTab,
    activity: activityTab,
    settings: settingsTab,
} satisfies Record<string, Tab>;

type TabId = keyof typeof TABS;

/** What the bot last said about itself. Without a status, the sign-in form shows. */
const shell = createStore<{ status: StatusResponse | undefined; error: string | undefined }>({ status: undefined, error: undefined });

function signOut(error?: string): void {
    session.clear();
    shell.set({ status: undefined, error });
}

hooks.onUnauthorized = () => signOut();

async function signIn(token: string): Promise<void> {
    session.token = token;
    try {
        const response = await fetch("/api/status", { headers: { authorization: `Bearer ${token}` } });
        if (!response.ok) throw new Error(response.status === 401 ? "That token isn't right." : "The server didn't respond properly.");
        session.remember(token);
        shell.set({ status: (await response.json()) as StatusResponse, error: undefined });
    } catch (error) {
        signOut(errorMessage(error));
    }
}

async function refreshStatus(): Promise<void> {
    const status = await api<StatusResponse>("/status");
    shell.set((current) => ({ ...current, status }));
}

function Login({ error }: { error: string | undefined }) {
    const input = useRef<HTMLInputElement>(null);
    const [visible, setVisible] = useState(false);
    const toggleLabel = visible ? "Hide access token" : "Show access token";
    useEffect(() => input.current?.focus(), []);
    const submit = (event: Event) => {
        event.preventDefault();
        signIn(input.current?.value.trim() ?? "");
    };
    return (
        <div class="grid h-full place-items-center p-4">
            <form class="card card-border w-full max-w-sm bg-base-100" onSubmit={submit}>
                <div class="card-body gap-3">
                    <h1 class="card-title">Akanebot Console</h1>
                    <p class="text-sm text-base-content/60">Paste the token printed when the bot started, or your AKANEBOT_WEB_TOKEN.</p>
                    <div class="input w-full pr-1">
                        <input
                            ref={input}
                            type={visible ? "text" : "password"}
                            autocomplete="current-password"
                            required
                            aria-label="Access token"
                            placeholder="Access token"
                        />
                        <button
                            type="button"
                            class="btn btn-ghost btn-circle btn-sm"
                            aria-label={toggleLabel}
                            title={toggleLabel}
                            onClick={() => setVisible(!visible)}
                        >
                            <svg
                                viewBox="0 0 24 24"
                                class="size-5"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                aria-hidden="true"
                            >
                                <path d="M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12Z" />
                                <circle cx="12" cy="12" r="3" />
                                {visible && <path d="M3 3L21 21" />}
                            </svg>
                        </button>
                    </div>
                    {error ? (
                        <div role="alert" class="alert alert-error py-2 text-sm">
                            {error}
                        </div>
                    ) : undefined}
                    <button class="btn btn-primary" type="submit">
                        Sign in
                    </button>
                </div>
            </form>
        </div>
    );
}

/** The countdown only says when she's back if the routine is all that keeps her away. */
function awayDetail(status: RuntimeStatus): string {
    if (status.nextPhoneCheckInMs !== undefined && status.awayReasons.length === 1) return `${minutesLeft(status.nextPhoneCheckInMs)} min`;
    return status.awayReasons.join(", ");
}

function SendingMode({ status: { shadowChannels, channels } }: { status: RuntimeStatus }) {
    if (shadowChannels === 0) return <Pill tone="ok">Live</Pill>;
    if (shadowChannels === channels) return <Pill tone="warn">Shadow, sends nothing</Pill>;
    return <Pill tone="warn">{`Shadow in ${shadowChannels} of ${channels} groups`}</Pill>;
}

function control(action: "kill" | "resume", done: string): Promise<boolean> {
    return act(async () => {
        await api(`/control/${action}`, { method: "POST" });
        await refreshStatus();
    }, done);
}

async function stopEverywhere(): Promise<void> {
    const agreed = await confirm({
        title: "Stop everywhere?",
        message: "She stops reading and replying in every channel. The bot stays connected, and Resume undoes this.",
        action: "Stop everywhere",
    });
    if (agreed) control("kill", "Stopped everywhere");
}

function showAlerts(alerts: readonly TraceEvent[]): void {
    showModal(() => (
        <>
            <ModalTitle>Recent alerts</ModalTitle>
            <Events events={[...alerts].reverse()} />
        </>
    ));
}

function Stat({ label, value }: { label: string; value: string }) {
    return (
        <span>
            {label} <b class="font-semibold text-base-content">{value}</b>
        </span>
    );
}

function Vitals({ status }: { status: StatusResponse }) {
    const { spentTodayUsd, dailyBudgetUsd } = status.cost;
    const body = BODY_STATES[status.body] ?? status.body;
    const detail = awayDetail(status);
    const now = detail ? `${body} (${detail})` : body;
    const today = `$${spentTodayUsd.toFixed(2)} / $${dailyBudgetUsd.toFixed(2)}`;
    const battery = `${Math.round(status.battery * 100)}%`;
    return (
        <div class="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-sm text-base-content/60 max-md:ml-auto lg:ml-auto">
            <span class="hidden md:contents">
                <Stat label="Now" value={now} />
                <Stat label="Battery" value={battery} />
                <Stat label="Today" value={today} />
            </span>
            <SendingMode status={status} />
            {status.alerts.length > 0 ? (
                <button type="button" class="btn btn-sm btn-warning" onClick={() => showAlerts(status.alerts)}>
                    Alerts ({status.alerts.length})
                </button>
            ) : undefined}
            {status.killed ? (
                <button type="button" class="btn btn-sm btn-primary" onClick={() => control("resume", "Running again")}>
                    Resume
                </button>
            ) : (
                <button type="button" class="btn btn-sm btn-error" title="Stop everywhere" onClick={stopEverywhere}>
                    Stop<span class="hidden md:inline">everywhere</span>
                </button>
            )}
            <button type="button" class="btn btn-sm btn-ghost hidden md:inline-flex" onClick={() => signOut()}>
                Sign out
            </button>
            {/* A phone has no room for the rest beside the tabs, so it waits behind a button. */}
            <Menu label="More" class="md:hidden">
                <Facts
                    rows={[
                        ["Now", now],
                        ["Battery", battery],
                        ["Today", today],
                    ]}
                />
                <button type="button" class="btn btn-sm" onClick={() => signOut()}>
                    Sign out
                </button>
            </Menu>
        </div>
    );
}

/** One row on a phone that scrolls sideways, kept scrolled to the tab that's open. */
function Tabs({ tab, choose }: { tab: TabId; choose: (id: TabId) => void }) {
    const nav = useRef<HTMLElement>(null);
    useEffect(() => {
        nav.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [tab]);
    return (
        <nav ref={nav} aria-label="Tabs" class="max-md:order-last max-md:w-full max-md:overflow-x-auto max-md:[scrollbar-width:none]">
            <div class="tabs tabs-box tabs-sm max-md:w-max max-md:flex-nowrap" role="tablist">
                {(Object.entries(TABS) as [TabId, Tab][]).map(([id, { label }]) => (
                    <button
                        type="button"
                        key={id}
                        role="tab"
                        class={`tab whitespace-nowrap ${tab === id ? "tab-active" : ""}`}
                        aria-selected={tab === id}
                        onClick={() => choose(id)}
                    >
                        {label}
                    </button>
                ))}
            </div>
        </nav>
    );
}

function savedTab(): TabId {
    const saved = sessionStorage.getItem(TAB_KEY);
    return saved !== null && Object.hasOwn(TABS, saved) ? (saved as TabId) : "conversations";
}

function Console({ status }: { status: StatusResponse }) {
    const [tab, setTab] = useState(savedTab);
    const choose = (id: TabId) => {
        sessionStorage.setItem(TAB_KEY, id);
        setTab(id);
    };
    const View = TABS[tab].view;
    return (
        <div class="flex h-full flex-col">
            <header class="navbar min-h-0 flex-wrap gap-x-4 gap-y-2 border-b border-base-300 bg-base-100 px-4 py-2">
                <div class="text-lg font-bold">{status.personaName}</div>
                <Tabs tab={tab} choose={choose} />
                <Vitals status={status} />
            </header>
            {status.killed ? (
                <div role="alert" class="alert alert-error rounded-none font-semibold">
                    Stopped everywhere. It isn't reading or replying until you resume.
                </div>
            ) : undefined}
            <View key={tab} />
        </div>
    );
}

function App() {
    const { status, error } = useStore(shell);
    return (
        <>
            {status ? <Console status={status} /> : <Login error={error} />}
            <Modals />
        </>
    );
}

async function poll(): Promise<void> {
    if (!session.token || document.hidden || !shell.get().status) return;
    try {
        await refreshStatus();
        tick.set((value) => value + 1);
    } catch {
        // The next poll tries again. A dropped connection shouldn't throw up an error every few seconds.
    }
}

function start(): void {
    const root = document.getElementById("root");
    if (root) render(<App />, root);
    const fromLink = new URLSearchParams(location.hash.slice(1)).get("token");
    if (fromLink) {
        // Kept out of the address bar and browser history once it has been read.
        history.replaceState(null, "", location.pathname);
        signIn(fromLink);
    } else if (session.token) {
        signIn(session.token);
    }
    setInterval(poll, POLL_MS);
}

start();
