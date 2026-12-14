// biome-ignore-all lint/style/useNamingConvention: keys match the persisted worker events
import type { Clock } from "../lib/clock.ts";
import type { Catalog } from "./catalog.ts";
import { type Checkpoint, checkpoints } from "./checkpoints.ts";
import type { Origin, Session, SessionKey } from "./sessions.ts";

type Result = "recipe" | "provider" | "program" | "lookup" | "manual" | "alternative" | "key" | "retry" | "activate";
type Stage = Checkpoint | "testing" | Result;
export type ResearchUpdate = SessionKey & { target: Origin; stage: Stage; valid: () => boolean; ttl: number };
export type CheckIn = Pick<ResearchUpdate, "id" | "run" | "stage">;
export type Updates = { clock: Clock; offer: (update: ResearchUpdate) => void };

// A progress report describes a stage. Nothing written by the worker is posted in chat.
const lines: Record<Stage, [string, string]> = {
    method_found: ["找到个可行的办法了，我再验证一下", "found a way that might work, checking it now"],
    prototype_ready: ["第一版写出来了，我再试试", "wrote a first version, still checking it"],
    testing: ["写好了，换个干净的环境再跑一遍", "got a first version, testing it from scratch now"],
    need_scope: ["你最想让我先做好哪一部分？", "which part do you want me to focus on first?"],
    need_example: ["能给我个公开的例子吗？我想拿来试一下", "got a public example i can test this with?"],
    need_approach: ["这条路有点卡住了，你想让我换个什么办法试试？", "i'm stuck on this approach. what should i try instead?"],
    recipe: ["样例跑过了，你去 Learning 那页看看这个方案行不行？", "i have a recipe ready. can you review the recipe in Learning?"],
    provider: ["找到个搜图工具，你去 Learning 那页确认下能不能用？", "found an image search tool. can you check it in Learning?"],
    program: [
        "写好啦，在新环境里也跑通了。你去 Learning 那页检查下再决定要不要开？",
        "it passed the example in a fresh sandbox. can you review the program in Learning?",
    ],
    lookup: ["查到接口了，样例也对得上。你去 Learning 那页看看要不要开？", "the API example checks out. can you review the lookup in Learning?"],
    manual: ["目前只找到手动的办法，步骤放在 Learning 那页了", "only found a manual way so far. i left the details in Learning"],
    alternative: ["暂时没找到能确认的做法，要不要换个思路？", "couldn't verify a way to do this yet. should i try a different approach?"],
    key: [
        "还差一步配置，你私下看一下 Learning 那页吧，别在聊天里发密钥",
        "there's a setup step left. check Learning privately and keep keys out of chat",
    ],
    retry: ["这个版本还没通过验证，要换个办法再试吗？", "this version didn't pass validation. want me to try another approach?"],
    activate: ["这个工具已经装好了，还得你在 Learning 那页确认能不能传图", "the tool is installed. can you check its upload permission in Learning?"],
};

export function updateLine(stage: Stage, request: string) {
    const words = request.replace(/@\S+/gu, "").trim() || request;
    return lines[stage][/\p{Script=Han}/u.test(words) ? 0 : 1];
}

function finalNotice(catalog: Catalog, session: Session, id: number): { stage: Result; revision?: string } | undefined {
    if (session.skill === "anime_scene") return catalog.list().some((item) => item.id === id && !item.active) ? { stage: "recipe" } : undefined;
    if (session.skill === "image_source") {
        const item = catalog.providers().find((item) => item.id === id);
        if (!item || item.state === "active" || item.state === "dismissed") return;
        if (!item.ready) return { stage: "key" };
        if (item.state === "installed") return { stage: "activate" };
        return { stage: item.state === "pending" ? "provider" : "alternative" };
    }
    const report = catalog.researchReports().find((item) => item.id === id);
    if (report?.state !== "pending") return;
    const result = (stage: Result) => ({ stage, revision: report.revision });
    if (report.decision === "manual") return result("manual");
    if (report.decision === "unresolved") return result("alternative");
    if (!report.validation) return result("retry");
    if (!report.validation.ready) return result("key");
    return result(report.program ? "program" : "lookup");
}

// Codex runs in another process. Observe only this run's typed events while the chat request is alive.
export function watchUpdates(catalog: Catalog, updates: Updates, session: Session, target: Origin) {
    const { id, run } = session;
    let milestone = false;
    let asked = false;
    let after = 0;
    const poll = () => {
        const current = catalog.sessions.queued(session);
        if (!current) return;
        for (const entry of current.entries) {
            if (entry.run !== run || entry.seq <= after) continue;
            after = entry.seq;
            const stage = entry.kind === "testing" ? "testing" : checkpoints.find((value) => value === entry.kind);
            if (!stage) continue;
            const question = stage.startsWith("need_");
            if (asked || (!question && milestone)) continue;
            if (question) asked = true;
            else milestone = true;
            const valid = () => {
                const live = catalog.sessions.queued(session);
                return (
                    !!live &&
                    !live.entries.some(
                        (e) => e.run === run && e.seq > entry.seq && (e.kind === "guide" || e.kind === "remember" || e.kind.startsWith("need_")),
                    )
                );
            };
            if (valid()) updates.offer({ id, run, target, stage, valid, ttl: question ? 85_000 : 45_000 });
        }
        cancel = updates.clock.setTimer(1000, poll);
    };
    let cancel = updates.clock.setTimer(1000, poll);
    return {
        close: () => cancel(),
        finished: (result: number) => {
            const notice = finalNotice(catalog, session, result);
            if (!notice) return;
            const { stage, revision } = notice;
            const valid = () => {
                const s = catalog.sessions.get(id);
                if (s?.run !== run || s.state !== "completed") return false;
                const current = finalNotice(catalog, session, result);
                return current?.stage === stage && current.revision === revision;
            };
            updates.offer({ id, run, target, stage, valid, ttl: 180_000 });
        },
    };
}
