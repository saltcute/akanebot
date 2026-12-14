import type { LinkOpener } from "../links/open.ts";
import { NoSearch, type SearchBackend } from "../llm/search.ts";
import { checkpoints } from "../skills/checkpoints.ts";
import type { WorkerStatus } from "../skills/practice.ts";
import type { SourceLearning } from "../skills/scene.ts";
import { activePhase, lastUse, RECENT_USE_MS, type Session, type UseOutcome } from "../skills/sessions.ts";

type Access = {
    search: SearchBackend | undefined;
    searchesLeft: boolean;
    links: LinkOpener | undefined;
    canReadLinks: boolean;
    learning: SourceLearning | undefined;
    operator: boolean;
    privateChat: boolean;
    workerStatus: (() => Promise<WorkerStatus | null>) | undefined;
    /** Work on new abilities the operator started in this chat, newest first. */
    sessions?: readonly Session[];
    /** Whoever she's answering can have her use what she learned. True for operators, and for anyone when skills are open to all. */
    usesSkills?: boolean;
    now?: number;
};

/** How her last use of a program went, in fixed words. Its reason and output are untrusted and stay with the evidence. */
const USED: Record<UseOutcome, string> = {
    found: "it found what was asked",
    empty: "it found nothing",
    invalid: "it couldn't use what it was given",
    unavailable: "the site it reads refused or wasn't answering",
    error: "it broke",
    crashed: "it never reported back",
    timeout: "it ran out of time",
};

/** What a link shows her, for the reply and for deciding whether something is a new ability. */
export function linkAbility(links: LinkOpener | undefined): string | undefined {
    if (links?.access === "sites")
        return "When someone posts a YouTube, Bilibili, X or GitHub link, you read its title, author and short description, but not its pictures or anything else on the page.";
    if (links?.access === "pages")
        return "When someone posts a link, you read the page's title and short description, but not its pictures or anything else on it.";
    return undefined;
}

function sessionLine(s: Session, learning: SourceLearning, now: number | undefined) {
    const use = now === undefined ? undefined : lastUse(s, now - RECENT_USE_MS);
    const used =
        use?.outcome && now !== undefined ? `. When you last used it, ${Math.floor((now - use.at) / 60_000)} min ago, ${USED[use.outcome]}` : "";
    return `${workLine(s, learning)}${used}`;
}

function workLine(s: Session, learning: SourceLearning) {
    if (activePhase(s.state)) {
        const step = s.entries.findLast((e) => e.run === s.run && (e.kind === "testing" || checkpoints.some((c) => c === e.kind)));
        return `${s.topic}: ${s.state === "queued" ? "waiting for the sandbox" : "in progress"}${step ? `, latest step ${step.kind}` : ", nothing to report yet"}`;
    }
    if (s.state === "completed" && s.skill === "change") {
        const change = learning.catalog.latestChange(s.id);
        const outcome = !change
            ? "finished"
            : change.state === "pending"
              ? "a change to how you work, written and checked, waiting for the operator's review. It does nothing until they apply it and restart you"
              : change.state === "committed"
                ? "a change the operator committed for themselves to merge. It works once they merge it and restart you"
                : change.state === "deployed"
                  ? "a change to how you work that the operator deployed. You run with it now"
                  : change.state === "rejected"
                    ? "a change the operator turned down"
                    : change.decision === "blocked"
                      ? "a change that's blocked and needs the operator's help"
                      : "a change that didn't pass its checks";
        return `${s.topic}: ${outcome}`;
    }
    if (s.state !== "completed" || s.skill !== "program") return `${s.topic}: ${s.state}`;
    const skill = learning.catalog.latestSkill(s.id);
    // A newer attempt that didn't pass leaves the version in use working.
    const inUse = learning.catalog.activeSkillFor(s.id, skill?.skill?.name);
    if (inUse && skill && inUse.id !== skill.id) return `${s.topic}: learned and in use, though a newer attempt to improve it didn't pass its test`;
    const outcome = !skill
        ? "finished"
        : skill.state === "active"
          ? "learned and in use"
          : skill.state === "pending"
            ? "works, waiting for the operator's approval"
            : skill.decision === "blocked" && skill.keys.some((key) => !learning.catalog.sessions.keyNames(s.id).includes(key.name))
              ? "blocked until the operator adds a key it needs under Keys on its research conversation in the web console's Learning tab"
              : skill.decision === "blocked"
                ? "blocked, needs the operator's help"
                : skill.state === "superseded"
                  ? "replaced by a newer version"
                  : "didn't pass its test";
    return `${s.topic}: ${outcome}`;
}

// Keep the trusted state to fixed descriptions. Names from the worker and the operator belong with the untrusted transcript.
export async function capabilities(access: Access) {
    const { search, searchesLeft, links, learning, operator, workerStatus } = access;
    const state = [
        !search || search instanceof NoSearch
            ? "Web search is disabled."
            : searchesLeft
              ? "You can search the public web."
              : "You have web search but today's search allowance is spent.",
    ];
    const reading = access.canReadLinks && linkAbility(links);
    if (reading) state.push(reading);
    const blocks: string[] = [];
    if (!operator && learning?.review?.build)
        state.push(
            access.usesSkills
                ? "Only the operator can have you learn something new. Anyone can have you use what you've already learned."
                : "Only the operator can have you learn something new or run the programs you learned. Don't offer to for anyone else.",
        );
    const worker =
        learning && (operator || access.usesSkills) && (learning.review?.build || learning.review?.run) && workerStatus
            ? await workerStatus().catch(() => null)
            : undefined;
    // What she learned, for anyone who can have her use it.
    const skills = learning && (operator || access.usesSkills) && learning.review?.run && worker !== null ? learning.catalog.activeSkills() : [];
    if (skills.length) {
        blocks.push(`<learned_abilities>\n${skills.map((s) => `- ${s.name}: ${s.summary}`).join("\n")}\n</learned_abilities>`);
        state.push(
            "<learned_abilities> lists programs you wrote and tested. It's current, and overrides any older memory of not being able to do these things. Code runs one when it fits and gives you the result in <lookup>. A picture from a program will be posted when selected in <sending>.",
        );
    }
    if (learning && operator) {
        const { review, catalog } = learning;
        if (review?.build) {
            state.push(
                "When the operator asks for something you can't do yet, you can write and test a program for it in your own sandbox, which runs code and makes public web requests but has no logins. It can use an API key or token for a service, which the operator adds privately under Keys on the work's research conversation in the web console's Learning tab. Never ask for a key in chat, and if someone offers to paste one here, point them to the console instead. It works in the background, and code tells you when there's news.",
            );
            if (worker === null) state.push("Your sandbox is offline right now. Don't promise to start anything.");
            else if (!worker) state.push("Whether your sandbox is up is unknown.");
            else if (worker.current || worker.queued) state.push("Your sandbox is busy with other work, so something new would wait its turn.");
            else state.push("Your sandbox is up.");
        }
        if (review?.propose)
            state.push(
                "For something only a change to how you yourself work would allow, you can write that change to your own code for the operator to review. It never takes effect until they apply it and restart you.",
            );
        const work = (access.sessions ?? []).slice(0, 4).map((s) => sessionLine(s, learning, access.now));
        if (work.length) {
            blocks.push(`<learning_now>\n${work.map((line) => `- ${line}`).join("\n")}\n</learning_now>`);
            state.push(
                "<learning_now> is the real state of abilities you're working on here. You can't see any more of that work than this. Never say you ran, sent or queued anything, or that it's nearly done, unless it says so. When a program failed, you know only that it did: don't guess why. Finding out means looking into it.",
            );
        }
        if (searchesLeft && access.privateChat) {
            const provider = review?.upload && catalog.selected();
            const scene = learning.match && (!review || provider?.native) && catalog.active();
            if (scene || (provider?.adapter && provider.ready))
                state.push(
                    `You can check ${scene ? "anime scenes" : "image sources"} only on an explicit private source command with an eligible picture.`,
                );
        }
    }
    return { state: state.join(" "), tools: blocks.length ? `${blocks.join("\n")}\n` : "" };
}
