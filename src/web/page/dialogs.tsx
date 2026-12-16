import { useEffect, useState } from "preact/hooks";
import type { PersonImpact, TraceEvent } from "../api-types.ts";
import { act, api, confirm, count, Events, forgotten, ModalTitle, showModal, tick, toast, useStore } from "./ui.tsx";

const reasons = new Map<string, string>([
    ["stale_session", "The quoted run has ended or is unavailable to this account. Reply to the latest update."],
    ["inapplicable_control", "Akane identified the task but could not apply the instruction."],
    ["no_session", "No research task is available to this operator in this chat."],
    ["ambiguous_session", "Name the research task, or choose a conversation on the Learning tab."],
    ["lookup_unavailable", "No approved lookup matched this request, or this message was ineligible."],
    ["invalid_identifier", "The supplied public identifier does not fit this lookup."],
    ["public_lookup_failed", "The approved lookup failed."],
    ["not_recognized", "The model did not recognize a supported learning request."],
    ["unsupported", "The requested skill falls outside the supported tasks."],
    ["not_direct", "The request was not clearly addressed to Akane."],
    ["not_discussed", "The line didn't address Akane and the finished task it matched wasn't being discussed, so it wasn't reopened."],
    ["not_interested", "Akane chose not to pursue this implicit request."],
    ["low_battery", "Akane lacked the energy to pursue this implicit request."],
    ["low_interest", "The conversation did not interest Akane enough to start research."],
    ["unsafe_subject", "The generated subject or task failed the privacy or format checks."],
    ["invalid_guidance", "The generated guidance was empty, longer than 500 characters, or held control characters."],
    ["known", "A matching recipe, provider or research report already exists."],
    ["limit", "The self-initiated run was used today. You can still ask Akane directly to learn this."],
    ["disabled", "The required learning feature is disabled."],
    ["explicit", "Learning was skipped for an explicit conversation."],
    ["superseded", "Another request took priority in the same batch."],
    ["other_target", "The line mentions or replies to another member."],
    ["excluded_content", "The line contains an edit, forward or card."],
    ["unsafe_input", "The line contains a link, identifier or excluded content."],
    ["too_long", "The line exceeds the reading limit."],
    ["not_admin", "This account lacks admin rights."],
    ["shadow", "The chat is in shadow mode."],
    ["muted", "This chat is muted."],
    ["budget", "The model spending limit was reached."],
    ["gate_failed", "The gate could not assess this message."],
    ["learning_intent_failed", "The model could not classify this request."],
    ["learning_failed", "The worker request or candidate validation failed."],
    ["discovery_failed", "Provider discovery failed."],
    ["scene_lookup_failed", "The image search failed."],
    ["no_provider", "No provider has upload permission. Review the Learning tab."],
    ["no_recipe", "There is no active scene recipe. Review the Learning tab."],
    ["uploads_disabled", "Uploads are disabled."],
    ["missing_key", "The provider needs a credential."],
    ["search_limit", "The daily search limit was reached."],
    ["ineligible_picture", "This request did not qualify for an image lookup."],
]);

export function learningSummary(event: TraceEvent) {
    const reason = event.detail?.reason;
    if (typeof reason === "string") return reasons.get(reason) ?? reason;
    switch (event.kind) {
        case "learning.check_in":
            return event.detail?.outcome === "sent"
                ? "Akane replied to this request with a research update."
                : "The research update could not be sent.";
        case "learning.control":
            if (event.detail?.resumed) return "Akane started another research run with the previous findings.";
            return "The operator's research instruction was accepted.";
        case "learning.considered":
            return "Waiting for Akane to read the message.";
        case "learning.checking":
            return "Checking whether this is a learning request.";
        case "learning.requested":
        case "learning.discovering":
            return "A job was requested. Check the worker for progress.";
        case "learning.cancelled":
            return "The learning request was cancelled.";
        case "learning.proposed":
        case "learning.provider_proposed":
            return "The job finished. See the Learning tab for the result.";
        case "learning.used":
            return `Akane ran learned skill #${event.detail?.skill} for this message.`;
        case "learning.chose":
            return `Akane chose learned skill #${event.detail?.skill} for this request.`;
        case "learning.posted":
            return "Akane posted a picture one of her skills brought back.";
        case "learning.scene":
        case "learning.source":
            return event.detail?.matched ? "Lookup returned a result." : "Lookup found no reliable match.";
        default:
            return event.kind;
    }
}

function Decisions({ messageId }: { messageId: string }) {
    const [events, setEvents] = useState<TraceEvent[]>();
    const [failed, setFailed] = useState(false);
    const poll = useStore(tick);
    useEffect(() => {
        let live = true;
        api<{ decisions: TraceEvent[] }>(`/messages/${encodeURIComponent(messageId)}/decisions`).then(
            (data) => {
                if (live) {
                    setEvents(data.decisions);
                    setFailed(false);
                }
            },
            () => {
                if (live) setFailed(true);
            },
        );
        return () => {
            live = false;
        };
    }, [messageId, poll]);
    const learning = events?.findLast((event) => event.kind.startsWith("learning."));
    return (
        <>
            <ModalTitle>Why she did what she did</ModalTitle>
            {failed && <p>Couldn't refresh decisions. Retrying…</p>}
            {learning && (
                <section class="bg-base-200 rounded-box p-3 mb-3 text-sm">
                    <b>{learning.kind}</b>
                    <p>{learningSummary(learning)}</p>
                </section>
            )}
            {events === undefined ? (
                !failed && <p>Loading decisions…</p>
            ) : events.length === 0 ? (
                <p>No decisions are available for this message in the current session.</p>
            ) : (
                <Events events={events} />
            )}
        </>
    );
}

export function showDecisions(messageId: string) {
    return showModal(() => <Decisions messageId={messageId} />);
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
