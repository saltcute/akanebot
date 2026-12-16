import type { TraceEvent } from "../lib/trace.ts";

const PLAIN_KINDS = new Set([
    "alert",
    "routine.change",
    "body.skimmed",
    "reply.abandoned",
    "control.not_allowed",
    "control.opted_out",
    "gate.silent",
    "reply.silent",
    "reply.skill_fallback",
    "reply.chose_silence",
    "reply.code_too_long",
    "reply.held",
    "audit.failed",
    "budget.exceeded",
    "send.blocked",
    "send.failed",
    "body.attend_failed",
]);

/** One readable console line for the decisions worth watching live. */
export function printTraceEvent(event: TraceEvent): void {
    const detail = event.detail ?? {};
    if (event.kind === "memory.recall") {
        const recalled = detail.recalled as { gist: string; score: number; detailed: boolean }[];
        for (const item of recalled) console.log(`  [recall ${item.score.toFixed(2)}${item.detailed ? "" : " gist only"}] ${item.gist}`);
    } else if (event.kind === "memory.extracted") {
        console.log(`  [memory] wrote ${detail.written} from ${detail.messages} messages`);
    } else if (event.kind === "search.done") {
        console.log(`  [looked up "${detail.query}"] ${detail.note || "(found nothing)"}`);
    } else if (event.kind === "link.read") {
        console.log(`  [opened a link] ${detail.site} via ${detail.layer}`);
    } else if (event.kind === "link.skipped") {
        console.log(`  [didn't open a link] ${detail.reason}${detail.site ? ` (${detail.site})` : ""}`);
    } else if (event.kind === "send.shadow") {
        console.log(`  [would say] ${detail.text}`);
    } else if (event.kind === "reply.mood" || event.kind === "reply.thought") {
        // Traces from before the rename call it a thought.
        console.log(`  [mood] ${detail.mood ?? detail.thought}`);
    } else if (event.kind === "gate.decision") {
        const features = detail.features as { topic: string; interest: number; difficulty: number; domain: string };
        const chance = `${Math.round((detail.probability as number) * 100)}%`;
        console.log(
            `  [gate ${event.messageId}] ${detail.speak ? "SPEAK" : "stay quiet"} (chance ${chance}, ${detail.addressed ? "addressed" : "not addressed"}) ` +
                `topic="${features.topic}" interest=${features.interest} mode=${detail.mode}${detail.slip ? "+slip" : ""} ` +
                `${features.domain}/${features.difficulty}`,
        );
    } else if (PLAIN_KINDS.has(event.kind)) {
        console.log(`  [${event.kind}] ${JSON.stringify(detail)}`);
    }
}
