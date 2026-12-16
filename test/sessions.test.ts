import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { People } from "../src/control/people.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { DecisionTrace } from "../src/lib/trace.ts";
import { checkIn, checkInServer } from "../src/llm/check-in.ts";
import { Catalog } from "../src/skills/catalog.ts";
import { Conversations } from "../src/skills/conversations.ts";
import { learnSkill, serveLearning } from "../src/skills/practice.ts";
import { type LiveJob, origin, publicSession, sessionScope, sessionTask } from "../src/skills/sessions.ts";
import { reportFixture } from "./fixtures.ts";

const task = { task: "Search public artworks by keyword." };

it("keeps focus per account and chat across reopen, invalidating withdrawn, expired or superseded references", async () => {
    const dir = mkdtempSync(join(tmpdir(), "focus-"));
    const path = join(dir, "skills.db");
    const clock = new ManualClock();
    const ref = origin("group", "cli:admin", "status");
    let catalog = new Catalog(path, clock);
    try {
        const s = catalog.sessions.create(origin("group", "cli:admin", "original"), "program", "artwork search", task);
        catalog.sessions.finish(s, "completed", "Findings");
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
    const s = catalog.sessions.create(origin("group", "cli:admin", "original"), "program", "artwork search", task);
    catalog.sessions.finish(s, "completed", "Known technique");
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
                build: async (_, __, ___, key) => {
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
    await coordinator.start("program", "artwork search", scope, "operator", new AbortController().signal, () => true, "", task);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("Check duplicate tags");
    expect(inputs[1]).toContain("Pass 1");
    expect(catalog.skills().map((skill) => skill.evidence)).toEqual(["Pass 2"]);
    expect(catalog.sessions.list()[0]).toMatchObject({ run: 2, state: "completed" });
    catalog.close();
});

it("feeds a new run only its own session's last version, never another operator's or room's", () => {
    const catalog = new Catalog(":memory:", new ManualClock());
    const scope = origin("room", "cli:admin", "m1");
    const first = catalog.sessions.create(scope, "program", "artwork search", task);
    catalog.storeSkill(first, { ...reportFixture, evidence: "Draft from the first run" });
    catalog.sessions.finish(first, "completed", "Findings");
    const run = catalog.sessions.add(first, "resume", "New method");
    if (!run) throw Error();
    const context = catalog.sessions.connect(run).context;
    expect(context).toContain("Draft from the first run");
    expect(catalog.sessions.get(run.id)?.task).toBe(task.task);
    const next = catalog.sessions.create(origin("room", "cli:second", "m2"), "program", "artwork search", task);
    catalog.sessions.finish(next, "completed", "Other findings");
    const other = catalog.sessions.add(next, "resume", "");
    if (!other) throw Error();
    expect(catalog.sessions.connect(other).context).not.toContain("Draft from the first run");
    catalog.close();
});

it("focuses QQ work after a linked Telegram skill use only while the accounts are linked", () => {
    const catalog = new Catalog(":memory:", new ManualClock());
    const people = new People([{ name: "operator", ids: ["discord:one", "qq:two", "telegram:three"] }]);
    const account = "telegram:three";
    const channel = "telegram:private:three";
    const s = catalog.sessions.create(origin("qq:room", "qq:two", "first"), "program", "artwork search", task);
    const skill = catalog.storeSkill(s, reportFixture);
    catalog.sessions.finish(s, "completed", "Works");
    const scope = sessionScope(channel, account, people);
    expect(catalog.sessions.list(scope).map((entry) => entry.id)).toEqual([s.id]);
    expect(catalog.sessions.list(sessionScope("telegram:room", account, people))).toEqual([]);
    expect(catalog.sessions.list(sessionScope(channel, "discord:one", people))).toEqual([]);
    catalog.noteUse(skill, { channel, account, messageId: "use", input: "landscape", outcome: "found" }, people);
    expect(catalog.sessions.get(s.id)?.entries.at(-1)?.kind).toBe("used");
    expect(catalog.sessions.focused(scope)?.id).toBe(s.id);
    const unlinked = sessionScope(channel, account);
    expect(catalog.sessions.focused(unlinked)).toBeUndefined();
    expect(catalog.sessions.list(unlinked)).toEqual([]);
    catalog.forgetResearchSource(channel, "use");
    expect(catalog.sessions.focused(scope)).toBeUndefined();
    catalog.close();
});

it("tells the next run how the operator's uses of the program went, each kept only as long as its line", () => {
    const clock = new ManualClock();
    const catalog = new Catalog(":memory:", clock);
    const scope = origin("room", "cli:admin", "m1");
    const s = catalog.sessions.create(scope, "program", "artwork search", task);
    const skill = catalog.storeSkill(s, reportFixture);
    catalog.sessions.finish(s, "completed", "Findings");
    const use = (id: string, input: string, account = "cli:admin", channel = "room") =>
        catalog.noteUse(skill, { channel, messageId: id, account, input, outcome: "crashed" });
    for (let i = 0; i < 6; i++) use(`u${i}`, `tag ${i}`);
    use("guest", "guest tag", "cli:guest");
    catalog.noteUse(skill, { channel: "room", messageId: "u6", account: "cli:admin", input: "白裤袜", outcome: "error", reason: "HTTP 403" });
    // Only the last few uses, and only the operator's own.
    const uses = catalog.sessions.get(s.id)?.entries.filter((e) => e.kind === "used") ?? [];
    expect(uses.map((e) => e.outcome)).toEqual(["crashed", "crashed", "crashed", "crashed", "error"]);
    expect(JSON.stringify(uses)).not.toMatch(/tag 0|tag 1|guest tag/);
    // Asking about "it" now means this work.
    expect(catalog.sessions.focused(origin("room", "cli:admin", "later"))?.id).toBe(s.id);
    // A deleted line takes its use with it, and nothing else.
    catalog.forgetResearchSource("room", "u2");
    expect(JSON.stringify(catalog.sessions.get(s.id)?.entries)).not.toContain("tag 2");
    expect(catalog.skillRecord(skill)).toBeDefined();
    const run = catalog.sessions.add(s, "resume", "Check why it fails");
    if (!run) throw Error();
    const { recentUses } = JSON.parse(catalog.sessions.connect(run).context);
    expect(recentUses).toHaveLength(4);
    expect(recentUses.at(-1)).toBe(
        'Input "白裤袜": broke: the script exited with a code that isn\'t one of its statuses.\nIts last line of stderr: HTTP 403',
    );
    expect(recentUses[0]).toBe('Input "tag 3": never reported back: the sandbox couldn\'t run it.');
    catalog.close();
});

it("reads a session from before skills were programs as a program session", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-"));
    const path = join(dir, "skills.db");
    try {
        let catalog = new Catalog(path, new ManualClock());
        const s = catalog.sessions.create(origin("room", "cli:admin", "m1"), "program", "artwork search", task);
        catalog.close();
        const db = new DatabaseSync(path);
        db.prepare("UPDATE learningSessions SET body=json_remove(json_set(body,'$.skill','public_lookup'),'$.task') WHERE id=?").run(s.id);
        db.close();
        catalog = new Catalog(path, new ManualClock());
        const legacy = catalog.sessions.get(s.id);
        expect(legacy?.skill).toBe("program");
        // Without a stored task it's rebuilt from the label, the same way on both sides of the socket.
        expect(legacy && sessionTask(legacy)).toEqual({ task: "Build a reusable ability for: artwork search." });
        catalog.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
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
        const s = bot.sessions.create(scope, "program", "artwork search", task);
        const control = new AbortController();
        const work = learnSkill(task, control.signal, socket, "operator", s);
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
        const fresh = bot.sessions.create(scope, s.skill, s.topic, task);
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
