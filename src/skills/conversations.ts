import type { DecisionTrace } from "../lib/trace.ts";
import { finding } from "./checkpoints.ts";
import type { JobOrigin } from "./practice.ts";
import type { Report } from "./research.ts";
import type { SourceLearning } from "./scene.ts";
import {
    activePhase,
    type Control,
    guidanceSchema,
    type Origin,
    origin,
    progressSchema,
    reference,
    rememberApproach,
    type Session,
    type SessionKey,
    type SkillKind,
} from "./sessions.ts";
import { type Updates, watchUpdates } from "./updates.ts";

const titleFor = (skill: SkillKind) =>
    skill === "image_source" ? "illustration source search" : skill === "anime_scene" ? "anime scene matching" : "public lookup";
const resultSummary = (report: Report) =>
    [
        finding(report.service),
        report.decision,
        report.programTest && `Fresh sandbox example ${report.programTest}`,
        finding(report.evidence, 900),
        finding(report.unresolved, 500),
        finding(report.requiredAccess, 180),
    ]
        .filter(Boolean)
        .join(" · ")
        .slice(0, 1800);
type Running = { controller: AbortController; session: Session };
type Trigger = { channel: string; account: string; id: string };

export class Conversations {
    #learning: SourceLearning;
    #background: (promise: Promise<void>) => void;
    #running = new Map<number, Running>();
    #trace: DecisionTrace;
    #updates: Updates | undefined;

    constructor(learning: SourceLearning, trace: DecisionTrace, background: (promise: Promise<void>) => void, updates?: Updates) {
        this.#updates = updates;
        this.#learning = learning;
        this.#background = background;
        this.#trace = trace;
        learning.catalog.sessions.recover();
    }

    forChat(trigger: Trigger) {
        return this.#learning.catalog.sessions.list(origin(trigger.channel, trigger.account, trigger.id));
    }
    cancel(channel?: string, id?: string, account?: string) {
        for (const { controller, session } of this.#running.values()) {
            if (account && session.owner !== reference(account)) continue;
            if (channel && !id && session.room !== reference(channel)) continue;
            if (channel && id && session.source !== reference(channel, id) && this.#learning.catalog.sessions.get(session.id)) continue;
            controller.abort();
        }
    }
    prune() {
        for (const [id, job] of this.#running) if (!this.#learning.catalog.sessions.get(id)) job.controller.abort();
    }

    control(key: SessionKey, action: Control, text: string, trigger?: Trigger): string | undefined {
        const { catalog } = this.#learning;
        const s = catalog.sessions.get(key.id);
        if (!s || s.run !== key.run) return;
        const ref = trigger ? origin(trigger.channel, trigger.account, trigger.id) : undefined;
        if (ref && (ref.room !== s.room || ref.owner !== s.owner)) return;
        if (action === "status") {
            const recent = s.entries.findLast((e) => e.run === s.run && progressSchema.safeParse(e.kind).success);
            const count = s.entries.filter((e) => e.run === s.run && (e.kind === "ran" || e.kind === "searched")).length;
            return `The research is ${s.state}. ${count} tool operations have finished.${recent && activePhase(s.state) ? ` Latest activity: ${recent.kind}` : ""} Report only supported progress. Never claim installation.`;
        }
        if (action === "stop") {
            if (!activePhase(s.state)) return trigger ? "The research has already ended." : undefined;
            catalog.sessions.finish(s, "stopped");
            this.#running.get(s.id)?.controller.abort();
            return "You stopped working on this request.";
        }
        const guidance =
            text.trim() ||
            (action === "remember"
                ? (s.entries.findLast((e) => e.kind === "guide" || (e.kind === "resume" && e.text))?.text ??
                  (s.checkpoint || activePhase(s.state) ? rememberApproach : ""))
                : "");
        if ((guidance || action !== "resume") && !guidanceSchema.safeParse(guidance).success) return;
        if (activePhase(s.state)) {
            if (action === "resume" && !guidance) return trigger ? "You're already working on this." : undefined;
            if (!catalog.sessions.add(s, action === "resume" ? "guide" : action, guidance, ref?.source)) return;
            return action === "remember"
                ? "You saved the preference for this skill and passed it on."
                : "You passed this guidance to the ongoing research.";
        }
        if (action === "remember") {
            if (!catalog.sessions.add(s, action, guidance, ref?.source)) return;
            return "You saved that preference for future work on this skill.";
        }
        if ((!trigger && action === "guide") || !this.#enabled(s.skill) || this.#running.has(s.id)) return;
        const next = catalog.sessions.add(s, "resume", guidance, ref?.source);
        if (!next) return;
        this.#background(
            this.#run(next, "operator", ref)
                .then(() => {})
                .catch(() => this.#trace.record("alert", { detail: { reason: "learning_failed", session: s.id } })),
        );
        return "You resumed the research with the previous findings and guidance. The result isn't ready yet.";
    }
    #enabled(skill: SkillKind) {
        const { practice, review } = this.#learning;
        if (skill === "anime_scene") return !!practice;
        if (skill === "image_source") return !!review?.discover && review.install;
        return !!review?.research;
    }

    async start(skill: SkillKind, topic: string | undefined, ref: Origin, mode: JobOrigin, signal: AbortSignal, valid: () => boolean, initial = "") {
        const { sessions } = this.#learning.catalog;
        const s = sessions.create(ref, skill, skill === "public_lookup" && topic ? topic : titleFor(skill));
        if (initial) sessions.add(s, "guide", initial);
        if (mode === "operator") sessions.focus(ref, s);
        return this.#run(s, mode, ref, signal, valid);
    }

    async retry(
        id: number,
        draft: { source: string; topic: string; current: () => boolean; save: (report: Report) => boolean },
        signal: AbortSignal,
    ) {
        const { catalog } = this.#learning;
        catalog.importResearchSessions();
        const s = catalog.sessions.forSource(draft.source, draft.topic);
        if (!s || activePhase(s.state) || this.#running.has(s.id)) return false;
        const next = catalog.sessions.add(s, "resume", "");
        return (
            !!next &&
            (await this.#run(next, "operator", undefined, signal, draft.current, (report) => (draft.save(report) ? id : undefined))) !== undefined
        );
    }

    async #run(
        session: Session,
        mode: JobOrigin,
        target: Origin | undefined,
        outer?: AbortSignal,
        valid: () => boolean = () => true,
        saveDraft?: (report: Report) => number | undefined,
    ): Promise<number | undefined> {
        const { catalog, review, practice } = this.#learning;
        const { sessions } = catalog;
        const controller = new AbortController();
        const signal = outer ? AbortSignal.any([controller.signal, outer]) : controller.signal;
        this.#running.set(session.id, { controller, session });
        const current = () => !signal.aborted && valid() && !!sessions.queued(session);
        const updates = target && this.#updates ? watchUpdates(catalog, this.#updates, session, target) : undefined;
        const stop = () => {
            updates?.close();
            sessions.finish(session, "stopped");
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
            if (!current()) {
                if (!signal.aborted) stop();
                return;
            }
            let save: () => number | undefined;
            let summary: string;
            const key = { id: session.id, run: session.run };
            if (session.skill === "public_lookup" && review?.research) {
                const report = await review.research(session.topic, signal, mode, key);
                summary = resultSummary(report);
                save = () => (saveDraft ? saveDraft(report) : catalog.storeResearch(session.topic, report, session));
            } else if (session.skill === "image_source" && review?.discover && review.install) {
                const provider = await review.discover(signal, mode, key);
                summary = `${provider.service} · ${provider.terms}`;
                save = () => catalog.stageProvider(provider);
            } else if (session.skill === "anime_scene" && practice) {
                const proposal = await practice(signal, mode, key);
                summary = `${JSON.stringify(proposal.recipe)} · ${proposal.rationale}`;
                save = () => catalog.stage(proposal);
            } else throw new Error("Learning disabled");
            if (!current()) {
                if (!signal.aborted) stop();
                return;
            }
            const result = sessions.get(session.id);
            // A note submitted during validation or just after the final Codex message needs a follow-up turn.
            if (
                result?.state === "running" &&
                result.entries.some((e) => e.run === session.run && e.text && !e.delivered && ["guide", "resume", "remember"].includes(e.kind))
            ) {
                sessions.finish(session, "completed", summary);
                const next = sessions.add(session, "resume", "");
                if (next) return await this.#run(next, "operator", target, outer, valid, saveDraft);
                return;
            }
            const id = save();
            if (id === undefined) {
                stop();
                return;
            }
            sessions.finish(session, "completed", summary);
            updates?.finished(id);
            return id;
        } catch (error) {
            if (!current()) {
                if (!signal.aborted) stop();
                return;
            }
            sessions.finish(session, "failed");
            throw error;
        } finally {
            signal.removeEventListener("abort", stop);
            updates?.close();
            if (this.#running.get(session.id)?.controller === controller) this.#running.delete(session.id);
        }
    }
}
