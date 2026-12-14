import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ManualClock } from "../src/lib/clock.ts";
import { DecisionTrace } from "../src/lib/trace.ts";
import { checkIn, checkInServer } from "../src/llm/check-in.ts";
import { Catalog } from "../src/skills/catalog.ts";
import { Conversations } from "../src/skills/conversations.ts";
import { researchTopic, serveLearning } from "../src/skills/practice.ts";
import { type LiveJob, origin, publicSession } from "../src/skills/sessions.ts";
import { reportFixture } from "./fixtures.ts";

it("keeps focus per account and chat across reopen, invalidating withdrawn, expired or superseded references", async () => {
    const dir = mkdtempSync(join(tmpdir(), "focus-"));
    const path = join(dir, "skills.db");
    const clock = new ManualClock();
    const ref = origin("group", "cli:admin", "status");
    let catalog = new Catalog(path, clock);
    try {
        const s = catalog.sessions.create(origin("group", "cli:admin", "original"), "public_lookup", "artwork search", "Findings");
        catalog.sessions.focus(ref, s);
        catalog.close();
        catalog = new Catalog(path, clock);
        const store = catalog.sessions;
        expect(store.focused(ref)?.id).toBe(s.id);
        expect(store.focused(origin("other", "cli:admin", "status"))).toBeUndefined();
        expect(store.focused(origin("group", "cli:other", "status"))).toBeUndefined();
        store.forget(ref.source);
        expect(store.focused(ref)).toBeUndefined();
        expect(store.get(s.id)).toBeDefined();
        store.focus(ref, s);
        await clock.advance(30 * 60_000);
        expect(store.focused(ref)).toBeUndefined();
        store.focus(ref, s);
        store.add(s, "resume", "");
        expect(store.focused(ref)).toBeUndefined();
    } finally {
        catalog.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

it("carries remembered findings into a later job only in the original scope", () => {
    const clock = new ManualClock();
    const catalog = new Catalog(":memory:", clock);
    const coordinator = new Conversations({ operators: ["cli:admin"], catalog, review: { install: true } }, new DecisionTrace(clock), () => {});
    const s = catalog.sessions.create(origin("group", "cli:admin", "original"), "public_lookup", "artwork search", "Known technique");
    expect(coordinator.control(s, "remember", "")).toBeTruthy();
    const fresh = catalog.sessions.create(origin("group", "cli:admin", "later"), s.skill, s.topic);
    expect(catalog.sessions.connect(fresh).context).toContain("Known technique");
    const elsewhere = catalog.sessions.create(origin("other", "cli:admin", "later"), s.skill, s.topic);
    expect(catalog.sessions.connect(elsewhere).context).not.toContain("Known technique");
    catalog.forgetResearchSource("group", "original");
    expect(catalog.sessions.get(fresh.id)).toBeUndefined();
    catalog.close();
});

it("routes a late correction to a continuation before publishing the result", async () => {
    const clock = new ManualClock();
    const catalog = new Catalog(":memory:", clock);
    const scope = origin("room", "cli:admin", "m1");
    const inputs: string[] = [];
    const coordinator = new Conversations(
        {
            operators: ["cli:admin"],
            catalog,
            review: {
                install: true,
                research: async (_, __, ___, key) => {
                    if (!key) throw Error("Missing key");
                    const live = catalog.sessions.connect(key);
                    inputs.push(live.context);
                    if (key.run === 1) {
                        live.event("testing");
                        catalog.sessions.add(key, "guide", "Check duplicate tags");
                    }
                    return { ...reportFixture, evidence: `Pass ${key.run}` };
                },
            },
        },
        new DecisionTrace(clock),
        () => {},
    );
    await coordinator.start("public_lookup", "artwork search", scope, "operator", new AbortController().signal, () => true);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("Check duplicate tags");
    expect(inputs[1]).toContain("Pass 1");
    expect(catalog.researchReports()[0]?.evidence).toBe("Pass 2");
    expect(catalog.sessions.list()[0]).toMatchObject({ run: 2, state: "completed" });
    catalog.close();
});

it("binds prior reports to verified references only, without sharing the draft across operators or rooms", () => {
    const catalog = new Catalog(":memory:", new ManualClock());
    const scope = origin("room", "cli:admin", "m1");
    catalog.stageResearch("artwork search", reportFixture, "room", "m1", "cli:admin");
    catalog.importResearchSessions((owner, source) => (owner === scope.owner && source === scope.source ? scope.room : undefined));
    catalog.importResearchSessions();
    expect(catalog.sessions.list(scope)).toHaveLength(1);
    expect(catalog.sessions.list(origin("room", "cli:other", "other"))).toHaveLength(0);
    const first = catalog.sessions.list(scope)[0];
    if (!first) throw Error();
    const run = catalog.sessions.add(first, "resume", "New method");
    if (!run) throw Error();
    expect(catalog.sessions.connect(run).context).toContain(reportFixture.mockTests);
    const next = catalog.sessions.create(origin("room", "cli:second", "m2"), "public_lookup", "artwork search");
    expect(catalog.sessions.connect(next).context).not.toContain(reportFixture.evidence);
    catalog.close();
});

it("shares live guidance and typed progress across processes and resumes from durable findings", async () => {
    const root = mkdtempSync(join(tmpdir(), "akane-guidance-"));
    const socket = join(root, "worker.sock");
    const clock = new ManualClock(100);
    const path = join(root, "test.db");
    let bot = new Catalog(path, clock);
    const worker = new Catalog(path, clock);
    const started = Promise.withResolvers<LiveJob>();
    const finish = Promise.withResolvers<void>();
    const server = serveLearning(
        socket,
        worker,
        clock,
        async () => {
            throw Error();
        },
        undefined,
        async (_clock, _signal, _brief, live) => {
            if (!live) throw Error();
            live.event("search");
            started.resolve(live);
            await finish.promise;
            return reportFixture;
        },
    );
    await once(server, "listening");
    try {
        const scope = origin("qq:group", "qq:op", "first");
        const s = bot.sessions.create(scope, "public_lookup", "artwork search");
        const control = new AbortController();
        const work = researchTopic(s.topic, control.signal, socket, "operator", s);
        const live = await started.promise;
        expect(bot.sessions.get(s.id)?.state).toBe("running");
        bot.sessions.add(s, "remember", "Try a browser");
        const [update] = live.pending();
        expect(update?.text).toBe("Try a browser");
        live.accepted(update?.id ?? 0);
        expect(live.pending()).toEqual([]);
        finish.resolve();
        await work;
        bot.sessions.finish(s, "completed", "Previous result");
        bot.close();
        bot = new Catalog(path, clock);
        const resumed = bot.sessions.add(s, "resume", "Try another method");
        expect(resumed?.run).toBe(2);
        if (!resumed) throw Error();
        expect(bot.sessions.add(s, "guide", "Stale")).toBeUndefined();
        expect(() => worker.sessions.connect(s)).toThrow();
        const next = worker.sessions.connect(resumed);
        expect(next.context).toContain("Previous result");
        expect(next.context).toContain("Try a browser");
        expect(next.pending()[0]?.text).toBe("Try another method");
        const view = publicSession(resumed);
        expect(JSON.stringify(view)).not.toContain(scope.owner);
        expect(bot.sessions.list(origin("qq:elsewhere", "qq:op", "a"))).toEqual([]);
        bot.sessions.recover();
        expect(bot.sessions.get(s.id)?.state).toBe("interrupted");
        const fresh = bot.sessions.create(scope, s.skill, s.topic);
        expect(fresh.entries.map((e) => e.text)).toContain("Try a browser");
        bot.forgetResearchAccount("qq:op");
        expect(bot.sessions.list()).toEqual([]);
    } finally {
        finish.resolve();
        server.close();
        server.closeAllConnections();
        bot.close();
        worker.close();
        rmSync(root, { recursive: true });
    }
});

it.each(["guidance", "timeout"])("limits worker check-ins and releases a pending question on %s", async (cause) => {
    const dir = mkdtempSync(join(tmpdir(), "check-in-"));
    const path = join(dir, "socket");
    const clock = new ManualClock();
    const events: string[] = [];
    const asked = Promise.withResolvers<void>();
    const server = await checkInServer(
        clock,
        (stage, detail) => {
            events.push(detail);
            if (stage === "need_scope") asked.resolve();
        },
        path,
    );
    try {
        expect(await checkIn("method_found", "token=never-share", path)).toContain("public factual");
        await checkIn("method_found", "搜索接口返回了三条记录", path);
        await checkIn("prototype_ready", "prototype", path);
        const response = checkIn("need_scope", "Only titles are indexed", path);
        await asked.promise;
        await checkIn("need_example", "example", path);
        if (cause === "timeout") await clock.advance(90000);
        else server.guided();
        expect(await response).toContain(cause === "timeout" ? "No new guidance" : "guidance was accepted");
        expect(events).toEqual(["搜索接口返回了三条记录", "Only titles are indexed"]);
    } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
