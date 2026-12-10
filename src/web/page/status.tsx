import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { BodySnapshot } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { act, api, BODY_STATES, count, Facts, formatTime, Loading, minutesLeft, Pill, tick, useStore } from "./ui.tsx";

const ACTIVITIES: Record<string, string> = { asleep: "Asleep", busy: "Busy with her day", free: "Free" };

function Card({ title, children }: { title: string; children: ComponentChildren }) {
    return (
        <section class="card card-border bg-base-100">
            <div class="card-body gap-3 p-5">
                <h3 class="card-title text-base">{title}</h3>
                {children}
            </div>
        </section>
    );
}

function percent(value: number): string {
    return `${Math.round(value * 100)}%`;
}

function moodWord(mood: number): string {
    if (mood > 0.5) return "Good";
    if (mood < -0.5) return "Bad";
    return "Ordinary";
}

function phoneCheckWait(ms: number): string {
    const minutes = minutesLeft(ms);
    return minutes <= 1 ? "Within a minute" : `In about ${minutes} minutes`;
}

function Now({ body }: { body: BodySnapshot }) {
    return (
        <Card title="Right now">
            <Facts
                rows={[
                    ["Body", BODY_STATES[body.state] ?? body.state],
                    ["Attending", body.attending?.name ?? "Nothing"],
                    ["Away because", body.awayReasons.length > 0 ? body.awayReasons.join(", ") : "Not away"],
                    ["Schedule", ACTIVITIES[body.activity] ?? body.activity],
                    body.present !== undefined && ["Looking at chat", body.present ? "Yes" : "No"],
                    body.nextPhoneCheckInMs !== undefined && ["Next phone check", phoneCheckWait(body.nextPhoneCheckInMs)],
                ]}
            />
        </Card>
    );
}

/** Holds what the operator is choosing, so a poll arriving mid-drag can't snap the slider back. */
function Day({ body, onChanged }: { body: BodySnapshot; onChanged: () => Promise<void> }) {
    const [mood, setMood] = useState<number | undefined>(undefined);
    const shown = mood ?? body.day.mood;
    const change = (work: () => Promise<unknown>) =>
        act(async () => {
            await work();
            await onChanged();
            setMood(undefined);
        }, "Saved");
    return (
        <Card title="Today">
            <Facts
                rows={[
                    ["Mood", `${moodWord(body.day.mood)} (${body.day.mood.toFixed(2)})${body.day.moodSet ? ", set by you" : ""}`],
                    ["Likelihood to join", `× ${body.day.joinFactor.toFixed(2)}`],
                    ["Searches", `${body.searchesToday} of ${body.searchCap}`],
                ]}
            />
            {body.day.notes.length > 0 ? (
                <ul class="list-disc pl-5 text-sm">
                    {body.day.notes.map((note) => (
                        <li key={note}>{note}</li>
                    ))}
                </ul>
            ) : undefined}
            <div class="flex items-center gap-3">
                <input
                    type="range"
                    class="range range-sm range-primary flex-1"
                    min="-1"
                    max="1"
                    step="0.01"
                    aria-label="Mood"
                    value={shown}
                    onInput={(event) => setMood(Number(event.currentTarget.value))}
                />
                <output class="w-[16ch] flex-none text-right text-sm tabular-nums">{`${moodWord(shown)} (${shown.toFixed(2)})`}</output>
            </div>
            <div class="flex flex-wrap gap-2">
                <button type="button" class="btn btn-sm" onClick={() => change(() => api("/body/mood", { method: "PUT", body: { mood: shown } }))}>
                    Set mood
                </button>
                {body.day.moodSet ? (
                    <button type="button" class="btn btn-sm btn-ghost" onClick={() => change(() => api("/body/mood", { method: "DELETE" }))}>
                        Back to today's roll
                    </button>
                ) : undefined}
            </div>
            <p class="meta">Lasts until midnight, when she rolls a new one.</p>
        </Card>
    );
}

/** Holds what the operator is choosing, so a poll arriving mid-drag can't snap the slider back. */
function Energy({ body, onChanged }: { body: BodySnapshot; onChanged: () => Promise<void> }) {
    const [level, setLevel] = useState<number | undefined>(undefined);
    const shown = level ?? body.battery;
    const save = () =>
        act(async () => {
            await api("/body/battery", { method: "PUT", body: { level: shown } });
            await onChanged();
            setLevel(undefined);
        }, "Saved");
    return (
        <Card title="Social battery">
            <div class="flex items-center gap-3">
                <input
                    type="range"
                    class="range range-sm range-primary flex-1"
                    min="0"
                    max="1"
                    step="0.01"
                    aria-label="Social battery"
                    value={shown}
                    onInput={(event) => setLevel(Number(event.currentTarget.value))}
                />
                <output class="w-[5ch] flex-none text-right text-sm tabular-nums">{percent(shown)}</output>
            </div>
            <div class="flex flex-wrap gap-2">
                <button type="button" class="btn btn-sm" onClick={save}>
                    Set battery
                </button>
            </div>
            <p class="meta">Refills by itself when her day rolls over.</p>
        </Card>
    );
}

function Guard({ body: { guard } }: { body: BodySnapshot }) {
    return (
        <Card title="Send limits">
            <Facts
                rows={[
                    ["Rate tokens", `${guard.tokens} of ${guard.capacity}`],
                    ["Most she may talk", percent(guard.maxShare)],
                ]}
            />
            {guard.channels.map((channel) => (
                <div class="source" key={channel.channel}>
                    <b>{channel.name}</b> {channel.share > guard.maxShare ? <Pill tone="warn">Over the limit</Pill> : undefined}
                    <p>{`${percent(channel.share)} of the last ${count(channel.sample, "message", "messages")}`}</p>
                </div>
            ))}
        </Card>
    );
}

function Spend({ body: { cost } }: { body: BodySnapshot }) {
    return (
        <Card title="Spend">
            <Facts
                rows={[
                    ["Today", `$${cost.spentTodayUsd.toFixed(2)} of $${cost.dailyBudgetUsd.toFixed(2)}`],
                    ["Since the bot last started", `$${cost.spentTotalUsd.toFixed(2)}`],
                    cost.unpricedModels.length > 0 && ["No price set for", cost.unpricedModels.join(", ")],
                ]}
            />
        </Card>
    );
}

function Memory({ body: { memory, lastNight } }: { body: BodySnapshot }) {
    return (
        <Card title="Memory">
            <Facts
                rows={[
                    ["Active", String(memory.active)],
                    ["Archived", String(memory.archived)],
                    ["Replaced", String(memory.replaced)],
                    memory.unindexed > 0 && ["Not indexed", String(memory.unindexed)],
                    ["Logged messages", String(memory.messages)],
                    ["Last nightly run", lastNight.date ?? "Not yet"],
                    lastNight.finishedAt !== undefined && ["Finished", formatTime(lastNight.finishedAt)],
                    lastNight.report !== undefined && [
                        "Result",
                        Object.entries(lastNight.report)
                            .map(([name, total]) => `${name} ${String(total)}`)
                            .join(", "),
                    ],
                ]}
            />
        </Card>
    );
}

function View() {
    const polls = useStore(tick);
    const [body, setBody] = useState<BodySnapshot | undefined>(undefined);
    const load = async () => setBody(await api<BodySnapshot>("/body"));
    // A new poll is the reason to fetch again.
    useEffect(() => {
        load().catch(() => {});
    }, [polls]);
    if (!body)
        return (
            <main class="single empty">
                <Loading />
            </main>
        );
    return (
        <main class="single">
            <div class="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] items-start gap-3 p-4">
                <Now body={body} />
                <Day body={body} onChanged={load} />
                <Energy body={body} onChanged={load} />
                <Guard body={body} />
                <Spend body={body} />
                <Memory body={body} />
            </div>
        </main>
    );
}

export const statusTab: Tab = { label: "Status", view: View };
