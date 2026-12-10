import type { PersonImpact, TraceEvent } from "../api-types.ts";
import { act, api, confirm, count, Events, forgotten, ModalTitle, showModal, toast } from "./ui.tsx";

export function showDecisions(messageId: string): Promise<boolean> {
    return act(async () => {
        const { decisions } = await api<{ decisions: TraceEvent[] }>(`/messages/${encodeURIComponent(messageId)}/decisions`);
        showModal(() => (
            <>
                <ModalTitle>Why she did what she did</ModalTitle>
                {decisions.length === 0 ? <p>Nothing recorded for this message since the bot last started.</p> : <Events events={decisions} />}
            </>
        ));
    });
}

export function showPerson(key: string): Promise<boolean> {
    return act(async () => {
        const path = `/people/${encodeURIComponent(key)}`;
        const person = await api<PersonImpact>(path);
        const forget = async (close: () => void) => {
            const agreed = await confirm({
                title: `Forget ${person.displayName}?`,
                message: "Everything about them is deleted for good. This can't be undone.",
                action: "Forget for good",
            });
            if (!agreed) return;
            await act(async () => {
                const { forgotten: memories } = await api<{ forgotten: number }>(path, { method: "DELETE" });
                close();
                forgotten.set((times) => times + 1);
                toast(`Forgot ${count(memories, "memory", "memories")}`);
            });
        };
        showModal((close) => (
            <>
                <ModalTitle>{person.displayName}</ModalTitle>
                <p class="meta">{person.key}</p>
                <p>
                    She has {count(person.memories, "memory", "memories")}, {count(person.messages, "logged message", "logged messages")} and{" "}
                    {count(person.images, "saved picture", "saved pictures")} tied to this person. Forgetting deletes all of them, along with how she
                    feels about them.
                </p>
                <p class="meta">She can still learn about them from new messages. To stop that, opt them out on the People tab.</p>
                <div>
                    <button type="button" class="btn btn-error btn-sm" onClick={() => forget(close)}>
                        Forget this person
                    </button>
                </div>
            </>
        ));
    });
}
