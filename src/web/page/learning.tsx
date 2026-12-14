import { useEffect, useState } from "preact/hooks";
import type { ActivityEvent, LearningAction, LearningReview, LearningWorker } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { learningSummary, showDecisions } from "./dialogs.tsx";
import { ResearchConversations } from "./research.tsx";
import { act, api, confirm, Facts, Loading, Pill, Time, tick, useStore } from "./ui.tsx";

type Review = NonNullable<LearningReview>;
type Provider = Review["providers"][number];
type Decide = (id: number, action: LearningAction, label: string, message: string) => void;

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
    const jobName = (kind: "discovery" | "training" | "research" | "program") =>
        ({ discovery: "Provider discovery", training: "Scene training", research: "Capability research", program: "Sandboxed program" })[kind];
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
                            ["Queued jobs", status.queued],
                            ["Self-initiated run", status.available ? "Available today" : "Used today · resets at 00:00 UTC"],
                        ]}
                    />
                ) : worker && worker !== "error" && worker.state === "offline" ? (
                    <p>The worker did not respond. Check the service logs. Approved lookups can still run.</p>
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
        </section>
    );
}

function LookupReview({ report, allowed, refresh }: { report: Review["reports"][number]; allowed: boolean; refresh: () => Promise<void> }) {
    const { lookup, program, validation, state, toolId, revision, id } = report;
    const active = state === "active";
    const [busy, setBusy] = useState(false);
    if (report.decision !== "candidate") return null;
    if (state === "rejected") return <p>This version was rejected. A new research request can propose a replacement.</p>;
    const spec = program ?? lookup;
    if (!spec || !validation)
        return (
            <p>
                {program ? "The program did not pass its clean workspace test." : "No supported tool passed validation."} Retry research to request a
                new version.
            </p>
        );
    const noun = program ? "program" : "lookup";
    const decide = async (action: "approve" | "reject" | "revoke") => {
        const title = { approve: `Approve ${noun}`, reject: "Reject draft", revoke: `Revoke ${noun}` }[action];
        const message = {
            approve: lookup
                ? `Allow all configured learning operators to send one public ${lookup.input} identifier to ${lookup.endpoint} on request in any live chat. Results may appear in that chat. Approval covers this version only.`
                : "Allow all configured learning operators to run this exact program in a fresh container. It can install packages, contact public sites and send them its input. Its output may appear in chat. Review the entire script first.",
            reject: "This version will remain inactive. No network request will be made.",
            revoke: "Stop pending requests and remove permission for future lookups. Data already sent cannot be recalled.",
        }[action];
        if (!(await confirm({ title: `${title}?`, action: title, message, danger: action !== "approve" || !!program }))) return;
        setBusy(true);
        await act(() => api("/learning/lookups", { method: "POST", body: { id, revision, action } }), "Tool updated");
        await act(refresh);
        setBusy(false);
    };
    return (
        <section class="rounded-box bg-base-200 p-4 grid gap-3">
            <div class="flex flex-wrap gap-2 items-center">
                <h4 class="font-semibold">{program ? "Sandboxed program" : "Public lookup"}</h4>
                <Pill tone={active ? "ok" : ""}>{state}</Pill>
            </div>
            {program && (
                <>
                    <p>Passed one example in a fresh workspace. Check the full script and its network use before approval.</p>
                    <Facts
                        rows={[
                            ["Example input", program.exampleInput],
                            ["Verified output", program.exampleOutput],
                            ["Access", "Bash, temporary files, packages and public HTTP(S)"],
                        ]}
                    />
                    <pre class="overflow-auto max-h-96 min-w-0 bg-base-100 rounded p-3 text-xs">{program.script}</pre>
                </>
            )}
            {lookup && (
                <>
                    <code class="text-xs break-all">GET {lookup.endpoint}</code>
                    <Facts
                        rows={[
                            ["Input", lookup.input],
                            ["Example request", <code class="text-xs break-all">{validation.exampleUrl}</code>],
                            [
                                "Response fields",
                                <div>
                                    {lookup.fields.map((field) => (
                                        <div key={field.path}>
                                            <code>{field.path}</code> → {field.label} = {field.expected}
                                        </div>
                                    ))}
                                </div>,
                            ],
                            [
                                "Authentication",
                                validation.credential ? (
                                    validation.ready ? (
                                        "Bearer key configured"
                                    ) : (
                                        <span>
                                            Set <code class="break-all">{validation.credential}</code> in .env and restart.
                                        </span>
                                    )
                                ) : (
                                    "No key"
                                ),
                            ],
                        ]}
                    />
                    <details>
                        <summary class="cursor-pointer">Synthetic response test passed</summary>
                        <pre class="text-xs whitespace-pre-wrap break-all">{lookup.exampleJson}</pre>
                    </details>
                </>
            )}
            {active && (
                <p>
                    Ask Akane about <code>{`\`${spec.exampleInput}\``}</code> or use{" "}
                    <code>
                        /akanebot do lookup {toolId} {spec.exampleInput}
                    </code>
                    . Replace the example with public input.
                </p>
            )}
            {!allowed && <p>Tool execution is disabled in configuration.</p>}
            <div class="flex flex-wrap gap-2">
                {active ? (
                    <button type="button" class="btn btn-error btn-outline btn-sm" disabled={busy} onClick={() => decide("revoke")}>
                        Revoke {noun}
                    </button>
                ) : (
                    <>
                        <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={busy || !allowed || !validation.ready}
                            onClick={() => decide("approve")}
                        >
                            Approve {noun}
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={() => decide("reject")}>
                            Reject draft
                        </button>
                    </>
                )}
            </div>
        </section>
    );
}

function View() {
    const [review, setReview] = useState<LearningReview | undefined>(undefined);
    const [refreshId, setRefreshId] = useState(0);
    const [retryId, setRetryId] = useState<number | null>(null);
    const refresh = async () => setReview((await api<{ review: LearningReview }>("/learning")).review);
    useEffect(() => {
        void act(refresh);
    }, []);
    const decide: Decide = async (id, action, label, message) => {
        if (!(await confirm({ title: `${label}?`, action: label, message, danger: action === "allow" || action === "revoke" }))) return;
        await act(() => api("/learning", { method: "POST", body: { id, action } }), "Learning updated");
        await act(refresh);
    };
    const retry = async (report: Review["reports"][number]) => {
        if (
            !(await confirm({
                title: "Retry research?",
                message: `Send the saved public topic “${report.topic}” to Codex again using your ChatGPT subscription. This replaces the draft when a result comes back. Nothing will be installed.`,
                action: "Retry research",
                danger: false,
            }))
        )
            return;
        setRetryId(report.id);
        await act(
            () => api("/learning/research/retry", { method: "POST", body: { id: report.id, created: report.created } }),
            "Research report updated",
        );
        await act(refresh);
        setRetryId(null);
        setRefreshId((value) => value + 1);
    };
    return (
        <main class="scroll bg-base-200">
            <div class="mx-auto max-w-4xl p-4 sm:p-6 grid gap-4">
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
                <Worker refreshId={refreshId} />
                {review && <ResearchConversations refreshId={refreshId} onResult={refresh} />}
                <RecentLearning refreshId={refreshId} />
                {review === undefined ? (
                    <Loading />
                ) : review === null ? (
                    <p>Set learning.enabled and learning.operators in config.yaml to review providers here. Restart the bot after changing config.</p>
                ) : (
                    <>
                        <h2 class="text-lg font-semibold">Capability research</h2>
                        {review.reports.length === 0 && (
                            <p>No research drafts yet. Ask Akane to learn a public lookup, then refresh after the job finishes.</p>
                        )}
                        {review.reports.map((report) => (
                            <article key={report.id} class="card card-border bg-base-100">
                                <div class="card-body gap-3">
                                    <h3 class="card-title break-words">
                                        {report.topic} <Pill>{report.decision}</Pill>
                                    </h3>
                                    <p>
                                        <Time at={report.created} /> ·{" "}
                                        {report.decision === "unresolved"
                                            ? "No verified integration to approve."
                                            : report.decision === "manual"
                                              ? "Manual workflow only. No installation available."
                                              : "Check the proposed tool and its access before approving."}
                                    </p>
                                    <p class="whitespace-pre-wrap break-words">
                                        <bdi>{report.evidence}</bdi>
                                    </p>
                                    <Facts
                                        rows={[
                                            ["Service", report.service],
                                            ["Access", report.requiredAccess],
                                            ["Data sent", report.dataSent],
                                            ["Cost and retention", report.costAndRetention],
                                            ["Unresolved", report.unresolved],
                                            [
                                                "Sources",
                                                <div class="break-all">
                                                    {report.sources.map((source) => (
                                                        <div key={source}>{source}</div>
                                                    ))}
                                                </div>,
                                            ],
                                        ]}
                                    />
                                    {(report.connector || report.mockTests) && (
                                        <details>
                                            <summary class="cursor-pointer">Review untrusted connector and mock tests</summary>
                                            <pre class="max-h-96 overflow-auto bg-base-200 p-3 text-xs">
                                                {report.connector}
                                                {"\n\n"}
                                                {report.mockTests}
                                            </pre>
                                        </details>
                                    )}
                                    <LookupReview report={report} allowed={review.canApproveLookup} refresh={refresh} />
                                    {(report.decision === "unresolved" ||
                                        (report.decision === "candidate" && !report.validation && report.state !== "rejected")) && (
                                        <div class="card-actions items-center">
                                            <button
                                                class="btn btn-sm btn-primary"
                                                type="button"
                                                disabled={!review.canRetry || retryId !== null || report.retrying}
                                                onClick={() => retry(report)}
                                            >
                                                {retryId === report.id || report.retrying ? "Researching…" : "Retry research"}
                                            </button>
                                            {!review.canRetry && <span>Enable research and resume Akane to retry.</span>}
                                        </div>
                                    )}
                                </div>
                            </article>
                        ))}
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
                        {review.recipes.map((r) => (
                            <article key={r.id} class="card card-border bg-base-100">
                                <div class="card-body gap-2">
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
                        ))}
                    </>
                )}
            </div>
        </main>
    );
}
export const learningTab: Tab = { label: "Learning", view: View };
