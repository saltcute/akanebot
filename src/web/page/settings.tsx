import { useEffect, useState } from "preact/hooks";
import type { ConfigView, Persona } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { api, Loading, Pill } from "./ui.tsx";

function Section({ title, value }: { title: string; value: unknown }) {
    return (
        <div class="event border-t border-base-300 py-2 text-sm">
            <b>{title}</b>
            <pre>{JSON.stringify(value, null, 2)}</pre>
        </div>
    );
}

function PersonaPane({ persona }: { persona: Persona }) {
    const { prose, ...rest } = persona;
    return (
        <div class="detail">
            <h2 class="text-lg font-bold break-words">{rest.name}</h2>
            <p class="meta">Read-only. Edit the persona file and it reloads by itself.</p>
            <h3 class="font-semibold">How she is written</h3>
            <p class="break-words whitespace-pre-wrap">{prose}</p>
            <h3 class="font-semibold">Settings</h3>
            {Object.entries(rest).map(([name, value]) => (
                <Section key={name} title={name} value={value} />
            ))}
        </div>
    );
}

function Disk({ disk }: { disk: ConfigView["disk"] }) {
    if (disk.state === "matches") return <Pill tone="ok">Matches the file</Pill>;
    if (disk.state === "unreadable") return <Pill tone="danger">File can't be read</Pill>;
    return <Pill tone="warn">{`Restart needed: ${disk.sections.join(", ")}`}</Pill>;
}

function ConfigPane({ view }: { view: ConfigView | null }) {
    if (!view) return <div class="empty">This run has no config to show.</div>;
    return (
        <div class="detail">
            <h2 class="text-lg font-bold">Config</h2>
            <div class="meta">
                <Disk disk={view.disk} />
                <span>{view.path}</span>
            </div>
            <p class="meta">Read-only, and credentials are never shown. Changes need a restart.</p>
            {view.overrides.length > 0 ? <p class="meta">This run replaces: {view.overrides.join(", ")}.</p> : undefined}
            {Object.entries(view.config)
                .filter(([, value]) => value !== undefined)
                .map(([name, value]) => (
                    <Section key={name} title={name} value={value} />
                ))}
        </div>
    );
}

function View() {
    const [persona, setPersona] = useState<Persona | undefined>(undefined);
    const [config, setConfig] = useState<ConfigView | null | undefined>(undefined);
    useEffect(() => {
        api<Persona>("/persona").then(setPersona, () => {});
        api<ConfigView>("/config").then(setConfig, () => setConfig(null));
    }, []);
    return (
        <main class="split wide-list together">
            <section class="pane" aria-label="Persona">
                <div class="scroll">
                    {persona ? (
                        <PersonaPane persona={persona} />
                    ) : (
                        <div class="empty">
                            <Loading />
                        </div>
                    )}
                </div>
            </section>
            <section class="pane" aria-label="Config">
                <div class="scroll">
                    {config === undefined ? (
                        <div class="empty">
                            <Loading />
                        </div>
                    ) : (
                        <ConfigPane view={config} />
                    )}
                </div>
            </section>
        </main>
    );
}

export const settingsTab: Tab = { label: "Settings", view: View };
