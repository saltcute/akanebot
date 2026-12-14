import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ManualClock } from "../src/lib/clock.ts";
import { Catalog } from "../src/skills/catalog.ts";
import { researchTopic, serveLearning } from "../src/skills/practice.ts";
import { type LiveJob, origin, publicSession } from "../src/skills/sessions.ts";
import { reportFixture } from "./fixtures.ts";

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
