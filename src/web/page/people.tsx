import { useEffect, useState } from "preact/hooks";
import type { PersonImpact, PersonSummary } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showPerson } from "./dialogs.tsx";
import { act, api, confirm, count, Facts, forgotten, formatTime, Pill, Search, toast, useStore } from "./ui.tsx";

type Standing = NonNullable<PersonSummary["standing"]>;

function matches(person: PersonSummary, search: string): boolean {
    const wanted = search.toLowerCase();
    return (
        wanted === "" ||
        [person.name, ...person.accounts, ...person.aliases, ...person.groupNames.map(({ name }) => name)].some((text) =>
            text.toLowerCase().includes(wanted),
        )
    );
}

function Badges({ person }: { person: PersonSummary }) {
    return (
        <>
            {person.optedOut ? <Pill tone="danger">Opted out</Pill> : undefined}
            {person.note === undefined ? undefined : <Pill tone="accent">Known</Pill>}
            <span>{count(person.messages, "message", "messages")}</span>
            {person.lastSeen === undefined ? undefined : <span>{formatTime(person.lastSeen)}</span>}
        </>
    );
}

function score(value: number | undefined): string {
    return value === undefined ? "None yet" : value.toFixed(2);
}

function Slider({ label, value, min, onChange }: { label: string; value: number; min: number; onChange: (value: number) => void }) {
    return (
        <label class="field">
            {label}
            <div class="range">
                <input
                    type="range"
                    min={min}
                    max="1"
                    step="0.01"
                    aria-label={label}
                    value={value}
                    onInput={(event) => onChange(Number(event.currentTarget.value))}
                />
                <output>{value.toFixed(2)}</output>
            </div>
        </label>
    );
}

/** Only what was moved gets sent, so saving one value can't round off the other. Keyed by person, so it starts over for each. */
function StandingEditor({ person, standing, onChanged }: { person: PersonSummary; standing: Standing; onChanged: () => Promise<void> }) {
    const [familiarity, setFamiliarity] = useState<number | undefined>(undefined);
    const [affinity, setAffinity] = useState<number | undefined>(undefined);
    const path = `/people/${encodeURIComponent(person.key)}/relationship`;
    const save = () =>
        act(async () => {
            if (familiarity === undefined && affinity === undefined) throw new Error("Move a slider first");
            await api(path, {
                method: "PATCH",
                body: { ...(familiarity === undefined ? {} : { familiarity }), ...(affinity === undefined ? {} : { affinity }) },
            });
            setFamiliarity(undefined);
            setAffinity(undefined);
            await onChanged();
        }, "Saved");
    const reset = async () => {
        const agreed = await confirm({
            title: `Make ${person.name} a stranger again?`,
            message: "How she feels about them starts over. Her memories of them stay.",
            action: "Reset relationship",
        });
        if (!agreed) return;
        act(async () => {
            await api(path, { method: "DELETE" });
            await onChanged();
        }, "Reset");
    };
    return (
        <>
            <Slider label="Familiarity" value={familiarity ?? standing.familiarity} min={0} onChange={setFamiliarity} />
            <Slider label="Affinity" value={affinity ?? standing.affinity} min={-1} onChange={setAffinity} />
            <div class="actions">
                <button type="button" class="primary" onClick={save}>
                    Save
                </button>
                <button type="button" onClick={reset}>
                    Reset relationship
                </button>
            </div>
        </>
    );
}

function Detail({ person, onChanged }: { person: PersonSummary | undefined; onChanged: () => Promise<void> }) {
    if (!person) return <div class="empty">Pick someone to see what she knows about them.</div>;
    const path = `/people/${encodeURIComponent(person.key)}`;
    const optOut = () =>
        act(async () => {
            const impact = await api<PersonImpact>(path);
            const agreed = await confirm({
                title: `Opt out ${person.name}?`,
                message: `She stops reading them on every account, and ${count(impact.memories, "memory", "memories")}, ${count(impact.messages, "logged message", "logged messages")} and ${count(impact.images, "saved picture", "saved pictures")} are deleted for good.`,
                action: "Opt out",
            });
            if (!agreed) return;
            const { forgotten: memories } = await api<{ forgotten: number }>(`${path}/opt-out`, { method: "POST" });
            await onChanged();
            forgotten.set((times) => times + 1);
            toast(`Opted out, and forgot ${count(memories, "memory", "memories")}`);
        });
    const optIn = async () => {
        const agreed = await confirm({
            title: `Opt ${person.name} back in?`,
            message: "If they opted out themselves, this overrides their choice. Nothing already forgotten comes back.",
            action: "Opt back in",
            danger: false,
        });
        if (!agreed) return;
        act(async () => {
            await api(`${path}/opt-in`, { method: "POST" });
            await onChanged();
        }, "Opted back in");
    };
    return (
        <div class="detail">
            <h2 class="detail-title">{person.name}</h2>
            <div class="meta">
                <Badges person={person} />
            </div>
            <Facts
                rows={[
                    ["Accounts", person.accounts.join(", ")],
                    person.aliases.length > 0 && ["Also called", person.aliases.join(", ")],
                    person.groupNames.length > 0 && [
                        "Goes by",
                        person.groupNames.map(({ name, groups }) => `${name} in ${groups.join(", ")}`).join("; "),
                    ],
                    person.note !== undefined && ["How she knows them", person.note],
                    person.timezone !== undefined && ["Time zone", person.timezone],
                    ["Familiarity", score(person.standing?.familiarity)],
                    ["Affinity", score(person.standing?.affinity)],
                ]}
            />
            {person.standing ? <StandingEditor key={person.key} person={person} standing={person.standing} onChanged={onChanged} /> : undefined}
            <h3>Groups ({person.groups.length})</h3>
            {person.groups.length === 0 ? (
                <div class="meta">She hasn't formed an opinion in any group.</div>
            ) : (
                person.groups.map((group) => (
                    <div class="source" key={group.channel}>
                        <b>{group.name}</b>
                        <span class="row-time"> {formatTime(group.updatedAt)}</span>
                        <p>{`Familiarity ${group.familiarity.toFixed(2)}, affinity ${group.affinity.toFixed(2)}`}</p>
                    </div>
                ))
            )}
            <div class="actions">
                {person.optedOut ? (
                    <button type="button" onClick={optIn}>
                        Opt back in
                    </button>
                ) : (
                    <button type="button" class="danger" onClick={optOut}>
                        Opt out…
                    </button>
                )}
                <button type="button" class="danger push" onClick={() => showPerson(person.key)}>
                    Forget…
                </button>
            </div>
        </div>
    );
}

function View() {
    const [people, setPeople] = useState<PersonSummary[] | undefined>(undefined);
    const [selected, setSelected] = useState<string | undefined>(undefined);
    const [search, setSearch] = useState("");
    const load = async () => {
        const { people: roster } = await api<{ people: PersonSummary[] }>("/people");
        setPeople(roster);
    };
    const timesForgotten = useStore(forgotten);
    // Forgetting someone changes what she knows of them, so the roster is fetched again then too.
    useEffect(() => {
        act(load);
    }, [timesForgotten]);

    const shown = people?.filter((person) => matches(person, search.trim())) ?? [];
    let rows = <div class="empty">Loading…</div>;
    if (people && shown.length === 0) rows = <div class="empty">Nobody matches.</div>;
    else if (people)
        rows = (
            <ul class="rows">
                {shown.map((person) => (
                    <li key={person.key}>
                        <button type="button" class="row" aria-current={person.key === selected} onClick={() => setSelected(person.key)}>
                            <div class="row-head">
                                <span class="row-title">{person.name}</span>
                            </div>
                            <div class="meta">
                                <Badges person={person} />
                            </div>
                        </button>
                    </li>
                ))}
            </ul>
        );
    return (
        <main class="split">
            <section class="pane" aria-label="People">
                <div class="toolbar">
                    <Search label="Search people" value={search} onInput={setSearch} />
                </div>
                <div class="scroll">{rows}</div>
            </section>
            <section class="pane" aria-label="Person">
                <div class="scroll">
                    <Detail person={people?.find((person) => person.key === selected)} onChanged={load} />
                </div>
            </section>
        </main>
    );
}

export const peopleTab: Tab = { label: "People", view: View };
