import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ActivityEvent, LearningAction, LearningReview, LearningWorker } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { learningSummary, showDecisions } from "./dialogs.tsx";
import { ResearchConversations } from "./research.tsx";
import { act, api, confirm, Facts, Loading, Pill, Time, tick, toast, useStore } from "./ui.tsx";

type Review = NonNullable<LearningReview>;
type Provider = Review["providers"][number];
type Decide = (id: number, action: LearningAction, label: string, message: string) => void;
type JobKind = NonNullable<Extract<LearningWorker, { state: "online" }>["status"]["current"]>["kind"];

function Service({ item, review, decide }: { item: Provider; review: Review; decide: Decide }) {
    const { adapter, id, state } = item;
    const destination = adapter?.endpoint ?? (item.native ? "https://api.trace.moe/search" : "");
    const active = state === "active";
    const grant = review.providers.some((provider) => provider.state === "active");
    return (
        <article class="card card-border bg-base-100">
            <div class="card-body gap-3">
                <div class="flex items-center gap-2 flex-wrap">
                    <h3 class="card-title break-all">
                        <bdi>{item.service}</bdi>
                    </h3>
                    <span class={active ? "badge badge-success" : "badge badge-outline"}>{state}</span>
                    <span class="text-xs text-base-content/60">{item.native ? "Built in" : `Codex proposal #${id}`}</span>
                </div>
                {destination && <code class="break-all rounded bg-base-200 p-2 text-xs">POST {destination}</code>}
                <p class="break-words">
                    <bdi>{item.terms}</bdi>
                </p>
                <Facts
                    rows={[
                        ["Documentation", <bdi class="break-all">{item.documentation}</bdi>],
                        !!adapter && ["Image field", adapter.fileField],
                        !!adapter && ["Extra fields", adapter.fields.map((f) => `${f.name} = ${f.value}`).join(", ") || "None"],
                        !!adapter && ["Result fields", `${adapter.results || "Root array"} → ${adapter.label}, ${adapter.score} (${adapter.scale})`],
                        !!destination && [
                            "Authentication",
                            item.credential ? `${adapter?.auth} · ${item.ready ? "Configured" : "Missing key"}` : "No key",
                        ],
                    ]}
                />
                {item.credential && !item.ready && (
                    <p>
                        Set <code class="break-all">{item.credential}</code> in the bot's .env and restart. Keep the value out of chat.
                    </p>
                )}
                {adapter && (
                    <details>
                        <summary class="cursor-pointer text-sm">Synthetic response test passed</summary>
                        <pre class="whitespace-pre-wrap break-all text-xs mt-2">{adapter.example}</pre>
                    </details>
                )}
                {item.native && active && !review.recipes.some((r) => r.active) && (
                    <p>Approve a scene recipe below. Use pnpm learn train to create one.</p>
                )}
                <div class="card-actions">
                    {state === "pending" && (
                        <>
                            <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                disabled={!review.install}
                                onClick={() =>
                                    decide(
                                        id,
                                        "install",
                                        "Install tool",
                                        `Save the reviewed mappings for ${destination}. Uploads need separate permission.`,
                                    )
                                }
                            >
                                Install tool
                            </button>
                            <button
                                type="button"
                                class="btn btn-sm btn-ghost"
                                onClick={() => decide(id, "dismiss", "Dismiss proposal", "Keep this proposal inactive.")}
                            >
                                Dismiss
                            </button>
                        </>
                    )}
                    {state === "installed" && (
                        <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={!review.uploads || grant || !item.ready}
                            onClick={() =>
                                decide(
                                    id,
                                    "allow",
                                    "Allow uploads",
                                    `Every configured learning operator may send one resized still to ${destination} per explicit private source request. This remains allowed until revoked. A sent image cannot be recalled.`,
                                )
                            }
                        >
                            Allow uploads
                        </button>
                    )}
                    {active && (
                        <button
                            type="button"
                            class="btn btn-sm btn-error btn-outline"
                            onClick={() =>
                                decide(id, "revoke", "Revoke uploads", "Stop pending source lookups and block future uploads to this service.")
                            }
                        >
                            Revoke uploads
                        </button>
                    )}
                </div>
            </div>
        </article>
    );
}

function Worker({ refreshId }: { refreshId: number }) {
    const poll = useStore(tick);
    const [worker, setWorker] = useState<LearningWorker | "error">();
    useEffect(() => {
        let live = true;
        api<LearningWorker>("/learning/worker").then(
            (value) => {
                if (live) setWorker(value);
            },
            () => {
                if (live) setWorker("error");
            },
        );
        return () => {
            live = false;
        };
    }, [poll, refreshId]);

    const status = worker && worker !== "error" && worker.state === "online" ? worker.status : null;
    const jobName = (kind: JobKind) =>
        ({
            discovery: "Provider discovery",
            training: "Scene training",
            research: "Learning a skill",
            skill: "Running a skill",
            change: "Writing a change to herself",
            verification: "Checking a change before it's deployed",
        })[kind];
    return (
        <section class="card card-border bg-base-100" aria-label="Learning worker">
            <div class="card-body gap-3">
                <div class="flex flex-wrap items-center gap-2">
                    <h2 class="card-title">Learning worker</h2>
                    <span role="status">
                        {status ? (
                            <Pill tone={status.current ? "accent" : "ok"}>{status.current ? "Running job" : "Online · Idle"}</Pill>
                        ) : !worker ? (
                            <Pill>Checking…</Pill>
                        ) : worker === "error" ? (
                            <Pill tone="warn">Check failed</Pill>
                        ) : worker.state === "offline" ? (
                            <Pill tone="danger">Unreachable</Pill>
                        ) : (
                            <Pill>Unavailable</Pill>
                        )}
                    </span>
                </div>
                {status ? (
                    <Facts
                        rows={[
                            ["Online since", <Time at={status.startedAt} />],
                            status.current !== null && [
                                "Current job",
                                <>
                                    {jobName(status.current.kind)} started <Time at={status.current.startedAt} />
                                </>,
                            ],
                            [
                                "Last job",
                                status.last ? (
                                    <>
                                        {jobName(status.last.kind)} · {status.last.result} · <Time at={status.last.finishedAt} />
                                    </>
                                ) : (
                                    "None since startup"
                                ),
                            ],
                            ["Operator requests", "No daily cap"],
                            [
                                "Skill runs",
                                `${status.skills.running} running · ${status.skills.queued} waiting · ${status.skills.warm ? "a fresh pair is ready" : "no pair warmed yet"}`,
                            ],
                            ["Queued jobs", status.queued],
                            ["Self-initiated run", status.available ? "Available today" : "Used today · resets at 00:00 UTC"],
                        ]}
                    />
                ) : worker && worker !== "error" && worker.state === "offline" ? (
                    <p>The worker did not respond. Check the service logs. Learned skills can't run until it's back.</p>
                ) : null}
            </div>
        </section>
    );
}

function RecentLearning({ refreshId }: { refreshId: number }) {
    const poll = useStore(tick);
    const [events, setEvents] = useState<ActivityEvent[]>();
    useEffect(() => {
        let live = true;
        api<{ events: ActivityEvent[] }>("/learning/events").then(
            (data) => {
                if (live) setEvents(data.events);
            },
            () => {},
        );
        return () => {
            live = false;
        };
    }, [poll, refreshId]);
    if (!events) return null;
    return (
        <section class="card card-border bg-base-100" aria-label="Recent learning decisions">
            <div class="card-body">
                <h2 class="card-title">Recent learning decisions</h2>
                {events.length === 0 && <p>No learning decisions recorded since startup.</p>}
                <div class="max-h-80 overflow-auto min-w-0">
                    {events.map((event) => (
                        <div key={event.seq} class="flex items-center gap-3 border-t border-base-300 py-2">
                            <div class="flex-1 min-w-0 break-words">
                                <div class="text-xs text-base-content/70">
                                    <Time at={event.at} /> · {event.channelName ?? event.channel} · {event.kind}
                                </div>
                                <p>{learningSummary(event)}</p>
                            </div>
                            <button type="button" class="btn btn-sm" onClick={() => event.messageId && showDecisions(event.messageId)}>
                                Why?
                            </button>
                        </div>
                    ))}
                </div>
            </div>
        </section>
    );
}

/**
 * One item of a list at a time, newest first, with arrows and a picker to move through the rest, so a long history doesn't
 * stretch the tab. The choice follows the item's ID, so a refresh that adds a newer one doesn't move what the operator is reading.
 */
function usePager<T extends { id: number }>(items: readonly T[], noun: string, describe: (item: T) => string): [T | undefined, ComponentChildren] {
    const [selected, setSelected] = useState<number>();
    const index = Math.max(
        0,
        items.findIndex((item) => item.id === selected),
    );
    const current = items[index];
    if (items.length < 2 || !current) return [current, null];
    const go = (next: number) => setSelected(items[next]?.id);
    const nav = (
        <nav class="join max-w-full" aria-label={`${noun} pages`}>
            <button type="button" class="btn btn-sm join-item" disabled={index === 0} aria-label={`Newer ${noun}`} onClick={() => go(index - 1)}>
                ‹
            </button>
            <select
                class="select select-sm join-item w-auto min-w-0"
                aria-label={`Choose ${noun}`}
                value={String(current.id)}
                onChange={(event) => setSelected(Number(event.currentTarget.value))}
            >
                {items.map((item, i) => (
                    <option key={item.id} value={String(item.id)}>
                        {i + 1} of {items.length} · {describe(item)}
                    </option>
                ))}
            </select>
            <button
                type="button"
                class="btn btn-sm join-item"
                disabled={index === items.length - 1}
                aria-label={`Older ${noun}`}
                onClick={() => go(index + 1)}
            >
                ›
            </button>
        </nav>
    );
    return [current, nav];
}

type Skill = Review["skills"][number];
type Change = Review["changes"][number];
type Deploying = NonNullable<Review["deploy"]>;

/** How often the tab asks how a deploy is going, and whether she's back after one. */
const DEPLOY_POLL_MS = 3000;
const DEPLOY_STAGES: Record<Exclude<Deploying["stage"], "failed">, string> = {
    preparing: "Putting it on top of the code she runs now.",
    testing: "Running pnpm check in the sandbox with it on top of the code she runs now. This takes a few minutes.",
    applying: "Moving the bot's checkout forward to it.",
    restarting: "Restarting her with it. This page picks up again when she's back, in about a minute.",
};

/** A diff shown as text, a line at a time, coloured by what it does. Nothing in it is ever treated as markup. */
function Diff({ diff }: { diff: string }) {
    const lines = diff.split("\n");
    return (
        <pre class="overflow-auto max-h-[32rem] min-w-0 bg-base-200 rounded p-3 text-xs leading-5">
            {lines.map((line, index) => {
                const tone = line.startsWith("diff --git")
                    ? "font-bold"
                    : line.startsWith("+") && !line.startsWith("+++")
                      ? "text-success"
                      : line.startsWith("-") && !line.startsWith("---")
                        ? "text-error"
                        : line.startsWith("@@")
                          ? "text-info"
                          : "";
                return (
                    <div key={index} class={tone}>
                        {line || " "}
                    </div>
                );
            })}
        </pre>
    );
}

function ChangeCard({ item, review, refresh, nav }: { item: Change; review: Review; refresh: () => Promise<void>; nav?: ComponentChildren }) {
    const { id, revision, state } = item;
    const [busy, setBusy] = useState(false);
    const decide = async (action: "commit" | "reject") => {
        const title = action === "commit" ? "Commit to a branch" : "Reject change";
        const message =
            action === "commit"
                ? `Apply this diff to ${item.base.slice(0, 12)} and commit it to akane/change-${id} in the bot's repository. Your checkout stays as it is. Read the whole diff first: once merged and restarted, it runs with access to the bot's tokens, chat logs and memories.`
                : "This change stays unused.";
        if (!(await confirm({ title: `${title}?`, action: title, message, danger: action === "commit" }))) return;
        setBusy(true);
        await act(() => api("/learning/changes", { method: "POST", body: { id, revision, action } }), "Change updated");
        await act(refresh);
        setBusy(false);
    };
    const deploying = review.deploy?.id === id ? review.deploy : null;
    const deployBusy = !!review.deploy && review.deploy.stage !== "failed";
    const deploy = async () => {
        const message = `Commit this change on top of the code she runs now, check it again in the sandbox if that code has moved on since ${item.base.slice(0, 12)}, move the bot's checkout forward to it and restart her. She goes offline for about a minute. Read the whole diff first: once running, it has the bot's access to its tokens, chat logs and memories.`;
        if (!(await confirm({ title: "Deploy this change?", action: "Deploy", message, danger: true }))) return;
        setBusy(true);
        await act(() => api("/learning/changes/deploy", { method: "POST", body: { id, revision } }), "Deploying");
        await act(refresh);
        setBusy(false);
    };
    const tone = state === "committed" || state === "deployed" ? "ok" : state === "pending" ? "accent" : "";
    const check = item.verification;
    return (
        <article class="card card-border bg-base-100">
            <div class="card-body gap-3 min-w-0">
                {nav}
                <div class="flex flex-wrap items-center gap-2">
                    <h3 class="card-title break-words">
                        <bdi>{item.title || "Untitled change"}</bdi>
                    </h3>
                    <Pill tone={tone}>{state}</Pill>
                    <span class="text-xs text-base-content/60">
                        Change #{id} · research #{item.session} · <Time at={item.created} />
                    </span>
                </div>
                {item.decision === "blocked" && (
                    <p class="alert alert-warning break-words">
                        <bdi>{item.blocker || "Blocked without a reason."}</bdi>
                    </p>
                )}
                {item.refused && <p class="alert alert-error">This diff can't be applied: {item.refused.replaceAll("_", " ")}.</p>}
                <p class="whitespace-pre-wrap break-words">
                    <bdi>{item.summary}</bdi>
                </p>
                <Facts
                    rows={[
                        ["Written against", <code>{item.base.slice(0, 12)}</code>],
                        [
                            "Files",
                            item.files.length ? (
                                <div class="break-all">
                                    {item.files.map((file) => (
                                        <div key={file}>{file}</div>
                                    ))}
                                </div>
                            ) : (
                                "None"
                            ),
                        ],
                        ["Clean-copy check", check ? (check.passed ? "pnpm check passed" : "pnpm check failed") : "Not run"],
                        !!item.risks && ["Risks", <bdi class="whitespace-pre-wrap">{item.risks}</bdi>],
                        !!item.tests && ["Tests", <bdi>{item.tests}</bdi>],
                        !!item.branch && ["Branch", <code>{item.branch}</code>],
                        !!item.deployed && ["Deployed as", <code>{item.deployed.slice(0, 12)}</code>],
                    ]}
                />
                {item.flags.length > 0 && (
                    <div class="alert alert-warning grid gap-1">
                        <strong>Look closely: this touches</strong>
                        {item.flags.map((flag) => (
                            <div key={`${flag.file}-${flag.reason}`} class="break-all">
                                <code>{flag.file}</code> · {flag.reason}
                            </div>
                        ))}
                    </div>
                )}
                {check && (
                    <details>
                        <summary class="cursor-pointer text-sm">Output of the clean-copy check</summary>
                        <pre class="whitespace-pre-wrap break-words text-xs mt-2 max-h-72 overflow-auto">{check.output}</pre>
                    </details>
                )}
                {item.diff && (
                    <details open={state === "pending"}>
                        <summary class="cursor-pointer text-sm">Diff</summary>
                        <Diff diff={item.diff} />
                    </details>
                )}
                {item.branch && state === "committed" && (
                    <p class="text-sm">
                        {review.canDeploy ? "Deploy it, or review" : "Review"} and merge it yourself, for example with{" "}
                        <code>git merge {item.branch}</code>, then restart the bot.
                    </p>
                )}
                {item.installs && review.canDeploy && (state === "pending" || state === "committed") && (
                    <p class="text-sm">
                        It changes dependencies, so it can't be deployed from here. Commit it to a branch, merge it, run <code>pnpm install</code> and
                        restart the bot.
                    </p>
                )}
                {deploying && (
                    <div role="status" class={`alert ${deploying.stage === "failed" ? "alert-error" : "alert-info"}`}>
                        {deploying.stage !== "failed" && <span class="spinner" />}
                        <div class="grid min-w-0 gap-1">
                            {deploying.stage === "failed" ? (
                                <>
                                    <strong>Not deployed</strong>
                                    <span class="break-words">{deploying.problem}</span>
                                </>
                            ) : (
                                <span class="break-words">{DEPLOY_STAGES[deploying.stage]}</span>
                            )}
                            {deploying.output && (
                                <details>
                                    <summary class="cursor-pointer text-sm">Output of pnpm check</summary>
                                    <pre class="whitespace-pre-wrap break-words text-xs mt-2 max-h-72 overflow-auto">{deploying.output}</pre>
                                </details>
                            )}
                        </div>
                    </div>
                )}
                <div class="flex flex-wrap gap-2">
                    {review.canDeploy && (state === "pending" || state === "committed") && (
                        <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={busy || deployBusy || !item.verified || item.installs}
                            onClick={deploy}
                        >
                            Deploy
                        </button>
                    )}
                    {state === "pending" && (
                        <button
                            type="button"
                            class={`btn btn-sm ${review.canDeploy ? "" : "btn-primary"}`}
                            disabled={busy || deployBusy || !review.canCommit || !item.verified}
                            onClick={() => decide("commit")}
                        >
                            Commit to a branch
                        </button>
                    )}
                    {(state === "pending" || state === "draft") && (
                        <button type="button" class="btn btn-ghost btn-sm" disabled={busy || !!deploying} onClick={() => decide("reject")}>
                            Reject
                        </button>
                    )}
                </div>
            </div>
        </article>
    );
}

function SkillCard({ item, review, refresh, nav }: { item: Skill; review: Review; refresh: () => Promise<void>; nav?: ComponentChildren }) {
    const { id, revision, state, skill, checks } = item;
    const [busy, setBusy] = useState(false);
    const decide = async (action: "approve" | "reject" | "revoke") => {
        const title = { approve: "Approve skill", reject: "Reject version", revoke: "Revoke skill" }[action];
        const message = {
            approve:
                "Let Akane run this exact script in a fresh container when a configured operator asks for it in any live chat. It can install packages, contact public sites and send them its input. Its result may appear in that chat. Review the whole script first.",
            reject: "This version stays unused.",
            revoke: "Stop using this skill. A run already in flight has its result discarded. Data already sent cannot be recalled.",
        }[action];
        if (!(await confirm({ title: `${title}?`, action: title, message, danger: action !== "approve" }))) return;
        setBusy(true);
        await act(() => api("/learning/skills", { method: "POST", body: { id, revision, action } }), "Skill updated");
        await act(refresh);
        setBusy(false);
    };
    const tone = state === "active" ? "ok" : state === "pending" ? "accent" : "";
    return (
        <article class="card card-border bg-base-100">
            <div class="card-body gap-3 min-w-0">
                {nav}
                <div class="flex flex-wrap items-center gap-2">
                    <h3 class="card-title break-words">
                        <bdi>{skill?.name ?? "No skill"}</bdi>
                    </h3>
                    <Pill tone={tone}>{state}</Pill>
                    <span class="text-xs text-base-content/60">
                        Version #{id} · research #{item.session} · <Time at={item.created} />
                    </span>
                </div>
                {skill && (
                    <p class="break-words">
                        <bdi>{skill.summary}</bdi>
                    </p>
                )}
                {item.decision === "blocked" && (
                    <p class="alert alert-warning break-words">
                        <bdi>{item.blocker || "Blocked without a reason."}</bdi>
                    </p>
                )}
                <Facts
                    rows={[
                        !!skill && ["Use when", <bdi>{skill.whenToUse}</bdi>],
                        !!skill && [
                            "Input",
                            <span>
                                <bdi>{skill.input.description}</bdi> · <code class="break-all">{skill.input.pattern}</code>
                                {!!skill.input.adult && (
                                    <>
                                        {" "}
                                        · adult results only in explicit chat, with <code class="break-all">{skill.input.adult}</code>
                                    </>
                                )}
                            </span>,
                        ],
                        [
                            "Fresh workspace",
                            checks.length ? `${checks.filter((c) => c.passed).length} of ${checks.length} examples passed` : "Not run",
                        ],
                        ["Network", <bdi>{item.network || "None stated"}</bdi>],
                        ["Terms", <bdi>{item.terms || "None noted"}</bdi>],
                        [
                            "Sources",
                            <div class="break-all">
                                {item.sources.map((source) => (
                                    <div key={source}>{source}</div>
                                ))}
                            </div>,
                        ],
                    ]}
                />
                {checks.length > 0 && (
                    <details>
                        <summary class="cursor-pointer text-sm">Example runs</summary>
                        <div class="grid gap-2 mt-2">
                            {checks.map((check) => (
                                <div key={check.input} class="rounded bg-base-200 p-2">
                                    <div class="flex gap-2 items-center">
                                        <Pill tone={check.passed ? "ok" : "danger"}>{check.passed ? "passed" : "failed"}</Pill>
                                        <code class="break-all">{check.input}</code>
                                    </div>
                                    <pre class="whitespace-pre-wrap break-words text-xs mt-1">{check.detail}</pre>
                                </div>
                            ))}
                        </div>
                    </details>
                )}
                <details>
                    <summary class="cursor-pointer text-sm">What the worker found</summary>
                    <p class="whitespace-pre-wrap break-words mt-2">
                        <bdi>{item.evidence}</bdi>
                    </p>
                </details>
                {skill && (
                    <details>
                        <summary class="cursor-pointer text-sm">Script</summary>
                        <pre class="overflow-auto max-h-96 min-w-0 bg-base-200 rounded p-3 text-xs mt-2">{skill.script}</pre>
                    </details>
                )}
                <div class="flex flex-wrap gap-2">
                    {state === "active" && (
                        <button type="button" class="btn btn-error btn-outline btn-sm" disabled={busy} onClick={() => decide("revoke")}>
                            Revoke skill
                        </button>
                    )}
                    {(state === "pending" || state === "revoked") && (
                        <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={busy || !review.canApprove || !item.verified}
                            onClick={() => decide("approve")}
                        >
                            Approve skill
                        </button>
                    )}
                    {(state === "pending" || state === "draft") && (
                        <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={() => decide("reject")}>
                            Reject version
                        </button>
                    )}
                </div>
            </div>
        </article>
    );
}

/**
 * Versions of one skill, newest first. A version belongs with the others from its research, or with any that share its name,
 * since putting one in use replaces both.
 */
function skillGroups(skills: readonly Skill[]): Skill[][] {
    const groups: Skill[][] = [];
    for (const item of skills) {
        const name = item.skill?.name.toLowerCase();
        const group = groups.find((g) => g.some((other) => other.session === item.session || (!!name && other.skill?.name.toLowerCase() === name)));
        if (group) group.push(item);
        else groups.push([item]);
    }
    return groups;
}

function SkillVersions({ versions, review, refresh }: { versions: Skill[]; review: Review; refresh: () => Promise<void> }) {
    const [item, nav] = usePager(versions, "version", (v) => `#${v.id} · ${v.state}`);
    return item ? <SkillCard item={item} review={review} refresh={refresh} nav={nav} /> : null;
}

function Changes({ review, refresh }: { review: Review; refresh: () => Promise<void> }) {
    const [item, nav] = usePager(review.changes, "change", (c) => `#${c.id} · ${c.state} · ${c.title || "Untitled"}`);
    return item ? <ChangeCard item={item} review={review} refresh={refresh} nav={nav} /> : null;
}

type Recipe = Review["recipes"][number];

function Recipes({ recipes, decide }: { recipes: Recipe[]; decide: Decide }) {
    const [r, nav] = usePager(recipes, "recipe", (v) => `Version ${v.id}${v.active ? " · active" : ""}`);
    if (!r) return null;
    return (
        <article class="card card-border bg-base-100">
            <div class="card-body gap-2">
                {nav}
                <h3 class="font-semibold">
                    Version {r.id} {r.active && <span class="badge badge-success">Active</span>}
                </h3>
                <p>
                    Crop {r.recipe.crop.replaceAll("_", " ")} · Minimum {r.recipe.minimum}% · Lead {r.recipe.margin} points
                </p>
                <p class="break-words">{r.rationale}</p>
                <p class="text-sm">
                    Synthetic tests · {r.hits} of 2 matches · {r.falseCredits} false credits
                </p>
                {!r.active && (
                    <div>
                        <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() =>
                                decide(
                                    r.id,
                                    "approveRecipe",
                                    "Approve recipe",
                                    `Use version ${r.id} for anime scene lookups. Upload permissions stay unchanged.`,
                                )
                            }
                        >
                            Approve recipe
                        </button>
                    </div>
                )}
            </div>
        </article>
    );
}

function View() {
    const [review, setReview] = useState<LearningReview | undefined>(undefined);
    const [refreshId, setRefreshId] = useState(0);
    const refresh = async () => setReview((await api<{ review: LearningReview }>("/learning")).review);
    useEffect(() => {
        void act(refresh);
    }, []);
    // While a deploy goes on, follow it, and through the restart that ends it, until she answers again.
    const [away, setAway] = useState(false);
    const restarting = useRef(false);
    const deploying = !!review?.deploy && review.deploy.stage !== "failed";
    useEffect(() => {
        if (!deploying && !away) return;
        const timer = setInterval(async () => {
            try {
                const next = (await api<{ review: LearningReview }>("/learning")).review;
                if (next?.deploy?.stage === "restarting") restarting.current = true;
                else if (restarting.current && !next?.deploy) {
                    restarting.current = false;
                    toast("She's back, running the change");
                }
                setReview(next);
                setAway(false);
            } catch {
                restarting.current = true;
                setAway(true);
            }
        }, DEPLOY_POLL_MS);
        return () => clearInterval(timer);
    }, [deploying, away]);
    const decide: Decide = async (id, action, label, message) => {
        if (!(await confirm({ title: `${label}?`, action: label, message, danger: action === "allow" || action === "revoke" }))) return;
        await act(() => api("/learning", { method: "POST", body: { id, action } }), "Learning updated");
        await act(refresh);
    };
    return (
        <main class="scroll bg-base-200">
            <div class="mx-auto max-w-4xl p-4 sm:p-6 grid grid-cols-1 gap-4">
                <header class="flex items-center justify-between gap-2">
                    <h1 class="text-xl font-bold">Learning</h1>
                    <button
                        class="btn btn-sm"
                        type="button"
                        onClick={() => {
                            setRefreshId((v) => v + 1);
                            void act(refresh);
                        }}
                    >
                        Refresh
                    </button>
                </header>
                {away && (
                    <p role="status" class="alert alert-info">
                        <span class="spinner" />
                        <span class="min-w-0 break-words">Restarting. This page picks up again when she's back.</span>
                    </p>
                )}
                <Worker refreshId={refreshId} />
                {review && <ResearchConversations refreshId={refreshId} onResult={refresh} />}
                <RecentLearning refreshId={refreshId} />
                {review === undefined ? (
                    <Loading />
                ) : review === null ? (
                    <p>Set learning.enabled and learning.operators in config.yaml to review providers here. Restart the bot after changing config.</p>
                ) : (
                    <>
                        <h2 class="text-lg font-semibold">Learned skills</h2>
                        <p class="text-sm">
                            Programs Akane wrote when an operator asked for something she couldn't do. Every example runs again in a fresh workspace
                            before a version can be used.{" "}
                            {review.autoActivate
                                ? "A version that passes goes into use straight away, because installTools is automatic."
                                : "Approve a version that passes to put it in use."}
                        </p>
                        {review.skills.length === 0 && <p>No skills yet. Ask Akane in chat to do something she can't do yet.</p>}
                        {skillGroups(review.skills).map((versions) => (
                            <SkillVersions key={versions.at(-1)?.id} versions={versions} review={review} refresh={refresh} />
                        ))}
                        <h2 class="text-lg font-semibold">Proposed changes</h2>
                        <p class="text-sm">
                            Changes Akane wrote to her own code when an operator asked for something only that would allow. Each passed or failed{" "}
                            <code>pnpm check</code> on a clean copy.{" "}
                            {review.canDeploy
                                ? "Nothing is applied until you deploy it, or commit it to a branch and merge it yourself."
                                : "Nothing is applied until you commit it to a branch and merge it yourself."}
                        </p>
                        {review.changes.length === 0 && <p>No proposed changes yet.</p>}
                        <Changes review={review} refresh={refresh} />
                        <h2 class="text-lg font-semibold">Image source tools</h2>
                        <p>
                            Only one service can receive images. Revoke its access before switching. Review the destination and provider terms
                            independently.
                        </p>
                        {(!review.install || !review.uploads) && (
                            <p class="alert alert-warning">
                                Disabled in config —{" "}
                                {[!review.install ? "installation" : "", !review.uploads ? "uploads" : ""].filter(Boolean).join(" and ")}
                            </p>
                        )}
                        {!review.providers.some((p) => !p.native) && (
                            <p class="text-sm">
                                {review.automatic
                                    ? "With the worker running and no active service, the first eligible /akanebot do source request starts research. "
                                    : ""}
                                Run <code>pnpm learn discover</code> for a new proposal, then refresh.
                            </p>
                        )}
                        {review.providers.map((item) => (
                            <Service key={item.id} item={item} review={review} decide={decide} />
                        ))}
                        <h2 class="text-lg font-semibold">Anime scene recipes</h2>
                        {review.recipes.length === 0 && (
                            <p>
                                No recipes yet. Run <code>pnpm learn train</code> to propose one.
                            </p>
                        )}
                        <Recipes recipes={review.recipes} decide={decide} />
                    </>
                )}
            </div>
        </main>
    );
}
export const learningTab: Tab = { label: "Learning", view: View };
