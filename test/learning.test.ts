import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { RequestOptions, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { appConfigSchema } from "../src/config.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { readableByJobs, testSkill, testWithKeys, workerArgs, workerSources, workspaceArgs } from "../src/llm/learning.ts";
import { publicDestination } from "../src/llm/workspace.ts";
import { Catalog, evaluate } from "../src/skills/catalog.ts";
import { discover, learnSkill, MISSING_KEY, practice, runSkill, serveLearning, workerStatus } from "../src/skills/practice.ts";
import { createUpload, credentialName, possibleTitle, validateDiscovery } from "../src/skills/provider.ts";
import { improvementPrompt, type Proposal } from "../src/skills/recipe.ts";
import {
    acceptsInput,
    adultInput,
    inputPattern,
    keyName,
    meetsExpectations,
    plainResult,
    redactAll,
    reportSchema,
    type SkillTask,
    skillPrompt,
    verified,
} from "../src/skills/research.ts";
import { blackBorders, sceneMatches, traceMoe } from "../src/skills/scene.ts";
import { origin } from "../src/skills/sessions.ts";
import { blockedFixture, providerFixture, reportFixture, skillFixture } from "./fixtures.ts";

const proposal: Proposal = {
    recipe: { tool: "scene_match", crop: "black_borders", minimum: 90, margin: 4 },
    rationale: "Crop only letterboxed scenes.",
};

describe("learning jobs", () => {
    it("keeps a skill's adult flag only where code allows it", () => {
        const pixiv = { input: { description: "Pixiv tags", pattern: "(?:--allow-r18 )?.{1,30}", adult: "--allow-r18" } };
        expect(adultInput(pixiv, "--allow-r18 百合", false)).toBe("百合");
        expect(adultInput(pixiv, " --ALLOW-R18  百合 ", true)).toBe("--allow-r18 百合");
        expect(adultInput(pixiv, "百合", true)).toBe("百合");
        expect(adultInput(pixiv, "--allow-r18", true)).toBe("");
        // Only the flag itself, never a longer word that starts like it.
        expect(adultInput(pixiv, "--allow-r18x 百合", false)).toBe("--allow-r18x 百合");
        expect(adultInput({ input: { ...pixiv.input, adult: "" } }, "--allow-r18 百合", false)).toBe("--allow-r18 百合");
        // Skills stored before the flag existed have none.
        const old = JSON.parse(JSON.stringify(reportFixture));
        delete old.skill.input.adult;
        expect(reportSchema.parse(old).skill?.input.adult).toBe("");
    });
    it("only verifies an adult flag shaped like one that the pattern takes with and without every example", async () => {
        const signal = new AbortController().signal;
        const withFlag = (adult: string, pattern: string) => ({
            ...reportFixture,
            checks: undefined,
            skill: { ...skillFixture, input: { description: "A video ID", pattern, adult } },
        });
        const run = async (draft: ReturnType<typeof withFlag>) => testSkill(draft, signal, async () => ({ text: "Example Title", images: [] }));
        expect(verified(await run(withFlag("--allow-r18", "(?:--allow-r18 )?BV[0-9A-Za-z]{10}")))).toBe(true);
        const refused = await run(withFlag("--allow-r18", "BV[0-9A-Za-z]{10}"));
        expect(verified(refused)).toBe(false);
        expect(refused.checks[0]?.detail).toContain("With an adult flag");
        expect(verified(await run(withFlag("allow r18", "(?:allow r18 )?BV[0-9A-Za-z]{10}")))).toBe(false);
    });
    it("only verifies a skill when every example's fresh run contains what it promised", async () => {
        const signal = new AbortController().signal;
        const draft = {
            ...reportFixture,
            checks: undefined,
            skill: { ...skillFixture, examples: [...skillFixture.examples, { input: "BV1yy411c7mD", expect: ["Second"], status: "found" as const }] },
        };
        const output = (text: string) => ({ text, images: [] });
        const passing = await testSkill(draft, signal, async (_, input) =>
            output(input === "BV1xx411c7mD" ? "Example Title, by someone" : "second video"),
        );
        expect(passing.checks.map((c) => c.passed)).toEqual([true, true]);
        expect(verified(passing)).toBe(true);
        const partly = await testSkill(draft, signal, async (_, input) => output(input === "BV1xx411c7mD" ? "Example title" : "unrelated"));
        expect(verified(partly)).toBe(false);
        const broken = await testSkill(draft, signal, async () => {
            throw new Error("private failure");
        });
        expect(broken.checks.every((c) => !c.passed)).toBe(true);
        expect(JSON.stringify(broken)).not.toContain("private failure");
        expect(verified({ ...passing, decision: "blocked" })).toBe(false);
        expect(verified({ ...passing, checks: passing.checks.slice(1) })).toBe(false);
        expect(verified({ ...passing, skill: { ...draft.skill, name: "<script>" } })).toBe(false);
        expect(verified({ ...passing, skill: { ...draft.skill, input: { ...draft.skill.input, pattern: "(a)\\1" } } })).toBe(false);
        // An example that should find nothing has to come back empty, not just produce some text.
        const withEmpty = {
            ...draft,
            skill: { ...draft.skill, examples: [{ input: "BV1zz411c7mD", expect: ["no video"], status: "empty" as const }] },
        };
        const empty = await testSkill(withEmpty, signal, async () => ({ status: "empty", text: "There's no video with that ID.", images: [] }));
        expect(empty.checks.map((c) => c.passed)).toEqual([true]);
        const confused = await testSkill(withEmpty, signal, async () => ({ text: "There's no video with that ID.", images: [] }));
        expect(confused.checks[0]).toMatchObject({ passed: false, detail: expect.stringContaining("Expected empty but it came to found") });
        // A pattern that's cut off, or that turns away its own example, fails that example's check and says why.
        const cut = { ...draft, skill: { ...draft.skill, input: { ...draft.skill.input, pattern: "BV[0-9A-Za-z]{10}|(?:https://www" } } };
        const truncated = await testSkill(cut, signal, async () => output("Example title second"));
        expect(truncated.checks.every((c) => !c.passed && c.detail.startsWith("The input pattern doesn't accept"))).toBe(true);
        const narrow = { ...draft, skill: { ...draft.skill, input: { ...draft.skill.input, pattern: "BV1xx[0-9A-Za-z]{7}" } } };
        const rejected = await testSkill(narrow, signal, async () => output("Example title second"));
        expect(rejected.checks.map((c) => c.passed)).toEqual([true, false]);
        // A blocked report is never run.
        let ran = false;
        const blocked = await testSkill({ ...blockedFixture }, signal, async () => {
            ran = true;
            return output("");
        });
        expect(ran).toBe(false);
        expect(blocked.checks).toEqual([]);
        expect(meetsExpectations({ text: "", images: [{ data: "AAAA", mediaType: "image/png" }] }, [])).toBe(true);
        expect(meetsExpectations({ text: "", images: [] }, [])).toBe(false);
    });
    it("runs only an active skill, only on input in its format, and drops a result revoked while running", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-run-"));
        const path = join(root, "test.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const session = catalog.sessions.create({ room: "room", owner: "owner", source: "source" }, "program", "video info", {
            task: "Read a video's title",
        });
        const id = catalog.storeSkill(session, reportFixture);
        const revision = () => catalog.skillRecord(id)?.revision ?? "";
        const calls: string[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => proposal,
            undefined,
            undefined,
            async (_, __, script, input) => {
                expect(script).toBe(skillFixture.script);
                calls.push(input);
                if (input === "BV9revoke000") catalog.decideSkill(id, revision(), "revoke");
                return { text: `ran ${input}`, images: [] };
            },
        );
        await once(server, "listening");
        const invoke = (input: string) => runSkill(id, input, new AbortController().signal, path);
        try {
            await expect(invoke("BV1before000")).rejects.toThrow();
            expect(catalog.decideSkill(id, revision(), "approve")).toBe(true);
            await expect(invoke("BV1x; rm -rf")).rejects.toThrow();
            await expect(invoke("not a video")).rejects.toThrow();
            expect(await invoke("BV1hello0000")).toEqual({ status: "found", text: "ran BV1hello0000", images: [], reason: "" });
            expect((await workerStatus(clock, path))?.skills).toEqual({ running: 0, queued: 0, warm: false });
            await expect(invoke("BV9revoke000")).rejects.toThrow();
            await expect(invoke("BV1after0000")).rejects.toThrow();
            expect(calls).toEqual(["BV1hello0000", "BV9revoke000"]);
            expect(catalog.practiceAvailable()).toBe(true);
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("runs skills in a lane of their own, two at a time, never behind learning", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-lanes-"));
        const path = join(root, "test.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const session = catalog.sessions.create({ room: "room", owner: "owner", source: "source" }, "program", "video info", {
            task: "Read a video's title",
        });
        const id = catalog.storeSkill(session, reportFixture);
        catalog.activateSkill(id);
        const learning = Promise.withResolvers<typeof reportFixture>();
        const gates: PromiseWithResolvers<void>[] = [];
        const started: string[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => proposal,
            undefined,
            async () => learning.promise,
            async (_, __, ___, input) => {
                started.push(input);
                const gate = Promise.withResolvers<void>();
                gates.push(gate);
                await gate.promise;
                return { text: `ran ${input}`, images: [] };
            },
            undefined,
            () => true,
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            // A research job takes the learning queue and doesn't let go.
            const research = learnSkill({ task: "Check Steam game prices." }, signal, path, "operator");
            await expect.poll(async () => (await workerStatus(clock, path))?.current?.kind).toBe("research");
            const runs = ["BV1aaaaaaaa1", "BV1bbbbbbbb2", "BV1cccccccc3"].map((input) => runSkill(id, input, signal, path));
            await expect.poll(() => started.length).toBe(2);
            expect(await workerStatus(clock, path)).toMatchObject({ queued: 0, skills: { running: 2, queued: 1, warm: true } });
            gates[0]?.resolve();
            await expect.poll(() => started.length).toBe(3);
            for (const gate of gates) gate.resolve();
            await expect.poll(() => gates.length).toBe(3);
            for (const gate of gates) gate.resolve();
            expect((await Promise.all(runs)).map((output) => output.text)).toEqual(["ran BV1aaaaaaaa1", "ran BV1bbbbbbbb2", "ran BV1cccccccc3"]);
            expect((await workerStatus(clock, path))?.current?.kind).toBe("research");
            learning.resolve(reportFixture);
            await research;
        } finally {
            learning.resolve(reportFixture);
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("clears a socket file a killed worker left behind, but never starts beside a live one", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-stale-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        writeFileSync(path, "");
        const first = serveLearning(path, catalog, clock, async () => proposal);
        await new Promise((resolve) => first.once("listening", resolve));
        try {
            expect((await workerStatus(clock, path))?.queued).toBe(0);
            const second = serveLearning(path, catalog, clock, async () => proposal);
            // The worker handles the listen error itself and reports a live rival as fatal.
            const error = await new Promise<NodeJS.ErrnoException>((resolve) => second.once("fatal", resolve));
            expect(error.code).toBe("EADDRINUSE");
            expect((await workerStatus(clock, path))?.queued).toBe(0);
        } finally {
            first.close();
            first.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("keeps the execution workspace off the host, account volume and external network", () => {
        const args = workspaceArgs("job");
        expect(args.filter((a) => a.startsWith("--network"))).toEqual(["--network=name=job,alias=workspace"]);
        expect(args).toContain("--cap-drop=ALL");
        expect(args).toContain("--user=node");
        expect(args.join(" ")).not.toMatch(/--mount|--env|--privileged|--volume|docker.sock|account/);
        expect(workerArgs("execute").join(" ")).not.toContain("/account");
    });
    it("hashes every file the worker's images are built from, so a worker can tell when they're older than the checkout", () => {
        expect(workerSources()).toMatch(/^[0-9a-f]{64}$/);
        expect(workerSources()).toBe(workerSources());
    });
    it("stages the images' files so the job's user can read them, whatever umask staged them", () => {
        const root = mkdtempSync(join(tmpdir(), "akane-stage-"));
        try {
            mkdirSync(join(root, "app/llm"), { recursive: true, mode: 0o700 });
            writeFileSync(join(root, "app/llm/worker.ts"), "", { mode: 0o600 });
            writeFileSync(join(root, "codex"), "", { mode: 0o700 });
            symlinkSync("/nonexistent", join(root, "app/link"));
            readableByJobs(root);
            const mode = (path: string) => statSync(join(root, path)).mode & 0o777;
            expect([mode("."), mode("app"), mode("app/llm"), mode("app/llm/worker.ts"), mode("codex")]).toEqual([0o755, 0o755, 0o755, 0o644, 0o755]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
    it("requires exclusively public DNS results in the sandbox proxy", async () => {
        const external = { address: "8.8.8.8" };
        expect(await publicDestination("public.example", async () => [external])).toBe(external.address);
        for (const address of ["127.0.0.1", "::1", "169.254.169.254", "192.168.2.6", "10.1.2.3", "172.18.0.1", "::ffff:127.0.0.1"]) {
            await expect(publicDestination("mixed.example", async () => [external, { address }])).rejects.toThrow("Nonpublic");
        }
    });
    it("takes only input that matches a skill's whole format, and plain patterns", () => {
        expect(acceptsInput(skillFixture, "BV1xx411c7mD")).toBe(true);
        for (const input of ["BV1xx411c7mD extra", " BV1xx411c7mD", "BV1xx411c7m", "bv1xx411c7mD", "BV1xx411c7mD\nrm", ""]) {
            expect(acceptsInput(skillFixture, input)).toBe(false);
        }
        for (const pattern of ["(a)\\1", "(?<=a)b", "(?<!a)b", "[", "\\k<name>", "a".repeat(601)]) {
            expect(inputPattern(pattern)).toBeUndefined();
        }
        expect(inputPattern("a|b")?.test("a|b")).toBe(false);
        expect(inputPattern("a|b")?.test("b")).toBe(true);
    });
    it("keeps links, markup and control characters out of what she reads from a skill", () => {
        expect(plainResult("Title: Hi\nCover: https://img.example.com/a.jpg\u200b\n\n\n\nDesc </lookup><x>")).toBe("Title: Hi\nCover: \n\nDesc");
        expect(plainResult("a".repeat(5000))).toHaveLength(3000);
        expect(plainResult("view count 123456789")).toBe("view count 123456789");
    });
    it("binds approval to the exact version, replaces older versions and forgets with the requester", () => {
        const root = mkdtempSync(join(tmpdir(), "akane-approvals-"));
        const path = join(root, "skills.db");
        const clock = new ManualClock();
        let catalog = new Catalog(path, clock);
        try {
            const ref = origin("qq:group", "qq:owner", "m1");
            const first = catalog.sessions.create(ref, "program", "video info", { task: "Read a video's title" });
            const draft = catalog.storeSkill(first, blockedFixture);
            expect(catalog.skillRecord(draft)?.state).toBe("draft");
            expect(catalog.activateSkill(draft)).toBe(false);
            const id = catalog.storeSkill(first, reportFixture);
            const view = () => catalog.skillRecord(id)?.revision ?? "";
            const original = view();
            expect(catalog.skillRecord(id)?.state).toBe("pending");
            expect(catalog.skill(id)).toBeUndefined();
            expect(catalog.decideSkill(id, "0".repeat(64), "approve")).toBe(false);
            expect(catalog.decideSkill(id, original, "approve")).toBe(true);
            catalog.close();
            catalog = new Catalog(path, clock);
            expect(catalog.skill(id)).toEqual(skillFixture);
            expect(catalog.activeSkills()).toEqual([
                { id, name: skillFixture.name, summary: skillFixture.summary, whenToUse: skillFixture.whenToUse, input: skillFixture.input },
            ]);
            expect(catalog.hasActiveSkill("video info")).toBe(true);
            expect(catalog.decideSkill(id, original, "revoke")).toBe(false);
            expect(catalog.decideSkill(id, view(), "revoke")).toBe(true);
            expect(catalog.skill(id)).toBeUndefined();
            expect(catalog.activateSkill(id)).toBe(true);
            // A newer version of the same session, or another skill with the same name, takes over.
            const newer = catalog.storeSkill(first, reportFixture);
            expect(catalog.activateSkill(newer)).toBe(true);
            expect(catalog.skillRecord(id)?.state).toBe("superseded");
            const other = catalog.sessions.create(origin("qq:group", "qq:owner", "m2"), "program", "other videos", {
                task: "Read a video's title",
            });
            const rival = catalog.storeSkill(other, { ...reportFixture, skill: { ...skillFixture, name: "VIDEO INFO" } });
            expect(catalog.activateSkill(rival)).toBe(true);
            expect(catalog.activeSkills().map((skill) => skill.id)).toEqual([rival]);
            catalog.forgetResearchAccount("qq:owner");
            expect(catalog.activeSkills()).toEqual([]);
            expect(catalog.skills()).toEqual([]);
        } finally {
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("sends only a bounded task through the socket and shares the daily allowance with scene jobs", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-research-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const tasks: SkillTask[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => proposal,
            undefined,
            async (_clock, _signal, task) => {
                tasks.push(task);
                return reportFixture;
            },
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            for (const task of [
                { task: "two\nlines" },
                { task: "tiny" },
                { task: "a".repeat(601) },
                { task: "Read a video", example: "x".repeat(201) },
                { task: "Read a video", example: "bad\u0000input" },
            ]) {
                expect(() => learnSkill(task, signal, path)).toThrow();
            }
            expect(catalog.practiceAvailable()).toBe(true);
            const task = { task: "Given a Bilibili video ID, return its description and cover.", example: "BV1xx411c7mD" };
            expect(await learnSkill(task, signal, path)).toEqual(reportFixture);
            expect(tasks).toEqual([task]);
            expect((await workerStatus(clock, path))?.last).toMatchObject({ kind: "research", result: "completed" });
            await expect(practice(signal, path)).rejects.toThrow();
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("gives a program only the keys it declares, and keeps every key's value out of what comes back", async () => {
        const signal = new AbortController().signal;
        const [pixiv, other] = ["PIXIV_API_KEY", "OTHER_TOKEN"];
        const keys = { [pixiv]: "pk-live-123456789", [other]: "other-token-value" };
        const draft = {
            ...reportFixture,
            checks: undefined,
            keys: [{ name: "PIXIV_API_KEY", purpose: "The operator's own API" }],
            evidence: "Called it with pk-live-123456789 and it worked.",
        };
        const given: Record<string, string>[] = [];
        const report = await testWithKeys(draft, keys, signal, async (_, input, used) => {
            given.push(used);
            return { text: `Example title for ${input}, as ${used[pixiv]}`, images: [] };
        });
        expect(given).toEqual([{ [pixiv]: "pk-live-123456789" }]);
        expect(JSON.stringify(report)).not.toMatch(/pk-live|other-token/);
        expect(report.evidence).toBe("Called it with [PIXIV_API_KEY] and it worked.");
        expect(verified(report)).toBe(true);
        // A script that wrote a key into itself loses it before its fresh run.
        const scripts: string[] = [];
        const hardcoded = { ...draft, skill: { ...skillFixture, script: "curl -H 'x-key: pk-live-123456789' api.example.com" } };
        await testWithKeys(hardcoded, keys, signal, async (skill) => {
            scripts.push(skill.script);
            return { text: "", images: [] };
        });
        expect(scripts).toEqual(["curl -H 'x-key: [PIXIV_API_KEY]' api.example.com"]);
        expect(redactAll({ a: ["x other-token-value"], n: 1 }, keys)).toEqual({ a: ["x [OTHER_TOKEN]"], n: 1 });
        // Names can't be anything the workspace relies on, and an old report without keys still reads.
        for (const name of ["PIXIV_API_KEY", "GITHUB_TOKEN", "APP_SECRET"]) expect(keyName.safeParse(name).success).toBe(true);
        for (const name of ["PATH", "HTTP_PROXY", "pixiv_api_key", "_KEY", "LD_PRELOAD"]) expect(keyName.safeParse(name).success).toBe(false);
        const { keys: _, ...old } = reportFixture;
        expect(reportSchema.parse(old).keys).toEqual([]);
        // The worker knows it can ask, and which keys it has, by name only.
        expect(skillPrompt({ task: "Search Pixiv." })).toContain("hasn't provided any keys");
        expect(skillPrompt({ task: "Search Pixiv." }, ["PIXIV_API_KEY"])).toContain("environment variables in every shell call: PIXIV_API_KEY.");
        expect(skillPrompt({ task: "Search Pixiv." })).toContain("web console");
        expect(() => skillPrompt({ task: "Search Pixiv." }, ["PATH"])).toThrow();
    });
    it("keeps a program's keys with its work, shows only their names, and forgets them with it", () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const s = catalog.sessions.create(origin("qq:group", "qq:op", "line"), "program", "pixiv search", { task: "Search Pixiv." });
        const asked = [{ name: "PIXIV_API_KEY", purpose: "The operator's own API" }];
        catalog.storeSkill(s, { ...blockedFixture, keys: asked });
        expect(catalog.sessionKeys(s.id)).toEqual([{ ...asked[0], set: false }]);
        expect(() => catalog.sessions.setKey(s.id, "PATH", "abcdefgh1")).toThrow();
        expect(() => catalog.sessions.setKey(s.id, "PIXIV_API_KEY", "short")).toThrow();
        expect(() => catalog.sessions.setKey(s.id, "PIXIV_API_KEY", "has a space")).toThrow();
        expect(catalog.sessions.setKey(s.id, "PIXIV_API_KEY", "pk-live-123456789")).toBe(true);
        expect(catalog.sessionKeys(s.id)).toEqual([{ ...asked[0], set: true }]);
        expect(JSON.stringify(catalog.sessionKeys(s.id))).not.toContain("pk-live");
        // At most four, replacing one is fine, and only a program's work takes them.
        for (const name of ["A_KEY", "B_KEY", "C_KEY"]) expect(catalog.sessions.setKey(s.id, name, "value-1234")).toBe(true);
        expect(catalog.sessions.setKey(s.id, "D_KEY", "value-1234")).toBe(false);
        expect(catalog.sessions.setKey(s.id, "A_KEY", "value-5678")).toBe(true);
        expect(catalog.sessionKeys(s.id).map((key) => key.name)).toEqual(["PIXIV_API_KEY", "A_KEY", "B_KEY", "C_KEY"]);
        const change = catalog.sessions.create(origin("qq:group", "qq:op", "c"), "change", "a change", { task: "Change something." });
        expect(catalog.sessions.setKey(change.id, "A_KEY", "value-1234")).toBe(false);
        expect(catalog.sessions.setKey(9999, "A_KEY", "value-1234")).toBe(false);
        // A skill gets only the keys it reads, and nothing to run with while one is missing.
        const ready = catalog.storeSkill(s, { ...reportFixture, keys: asked });
        expect(catalog.skillKeys(ready)).toEqual({ [asked[0]?.name ?? ""]: "pk-live-123456789" });
        expect(catalog.sessions.removeKey(s.id, "PIXIV_API_KEY")).toBe(true);
        expect(catalog.skillKeys(ready)).toBeUndefined();
        expect(catalog.skillKeys(catalog.storeSkill(s, reportFixture))).toEqual({});
        // They go with the work, whether its line or its requester is forgotten.
        catalog.forgetResearchSource("qq:group", "line");
        expect(catalog.sessions.keys(s.id)).toEqual({});
        const other = catalog.sessions.create(origin("qq:group", "qq:op", "next"), "program", "other thing", { task: "Do the other thing." });
        catalog.sessions.setKey(other.id, "X_KEY", "value-1234");
        catalog.forgetResearchAccount("qq:op");
        expect(catalog.sessions.keys(other.id)).toEqual({});
        catalog.close();
    });
    it("hands research and skill runs their keys from the database, never over the socket, and won't run a skill missing one", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-keys-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const task = { task: "Read a video's title from the operator's API." };
        const session = catalog.sessions.create(origin("qq:group", "qq:op", "line"), "program", "video info", task);
        catalog.sessions.finish(session, "completed", "Findings");
        const id = catalog.storeSkill(session, { ...reportFixture, keys: [{ name: "VIDEO_API_KEY", purpose: "The video API" }] });
        expect(catalog.activateSkill(id)).toBe(true);
        const runs: unknown[] = [];
        const research: unknown[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => proposal,
            undefined,
            async (_clock, _signal, _task, _live, keys) => {
                research.push(keys);
                return reportFixture;
            },
            async (_clock, _signal, _script, input, keys) => {
                runs.push(keys);
                return { text: `ran ${input}`, images: [] };
            },
        );
        await once(server, "listening");
        const signal = new AbortController().signal;
        try {
            expect(await runSkill(id, "BV1hello0000", signal, path)).toMatchObject({ status: "unavailable", reason: MISSING_KEY });
            expect(runs).toEqual([]);
            catalog.sessions.setKey(session.id, "VIDEO_API_KEY", "video-key-12345");
            catalog.sessions.setKey(session.id, "UNUSED_TOKEN", "unused-token-1");
            expect(await runSkill(id, "BV1hello0000", signal, path)).toMatchObject({ status: "found", text: "ran BV1hello0000" });
            expect(runs).toEqual([Object.fromEntries([["VIDEO_API_KEY", "video-key-12345"]])]);
            // Research on that work gets every key the operator gave it. Research without a session gets none.
            const resumed = catalog.sessions.add(session, "resume", "");
            if (!resumed) throw new Error("Not resumed");
            await learnSkill(task, signal, path, "operator", resumed);
            await learnSkill(task, signal, path, "operator");
            const given = Object.fromEntries([
                ["UNUSED_TOKEN", "unused-token-1"],
                ["VIDEO_API_KEY", "video-key-12345"],
            ]);
            expect(research).toEqual([given, {}]);
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("reports socket health, running jobs and failures without consuming a run or disclosing job data", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-health-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock(1000);
        const catalog = new Catalog(":memory:", clock);
        const started = Promise.withResolvers<void>();
        const done = Promise.withResolvers<Proposal>();
        expect(await workerStatus(clock, path)).toBeNull();
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => {
                started.resolve();
                return done.promise;
            },
            async () => {
                throw new Error("private worker error");
            },
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            const idle = { running: 0, queued: 0, warm: false };
            expect(await workerStatus(clock, path)).toEqual({ available: true, queued: 0, current: null, last: null, startedAt: 1000, skills: idle });
            await clock.advance(200);
            const job = practice(signal, path);
            await started.promise;
            await expect(practice(signal, path)).rejects.toThrow();
            expect(await workerStatus(clock, path)).toMatchObject({ available: false, current: { kind: "training", startedAt: 1200 } });
            await clock.advance(300);
            done.resolve(proposal);
            await job;
            expect(await workerStatus(clock, path)).toEqual({
                available: false,
                queued: 0,
                startedAt: 1000,
                current: null,
                last: { kind: "training", result: "completed", startedAt: 1200, finishedAt: 1500 },
                skills: idle,
            });
            await clock.advance(86_400_000);
            expect((await workerStatus(clock, path))?.available).toBe(true);
            await expect(discover(signal, path)).rejects.toThrow();
            const failed = await workerStatus(clock, path);
            expect(failed).toMatchObject({ available: false, current: null, last: { kind: "discovery", result: "failed" } });
            expect(JSON.stringify(failed)).not.toContain("private worker error");
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("pins the vetted address, scopes credentials and refuses redirects", async () => {
        const adapter = { ...providerFixture.adapter, auth: "bearer" as const };
        const credential = credentialName(adapter);
        if (!credential) throw new Error("Missing credential name");
        const sent: { options: RequestOptions; body: string }[] = [];
        let statusCode = 200;
        const send = (options: RequestOptions, respond: (response: Readable) => void) => {
            const output = new EventEmitter();
            return Object.assign(output, {
                end(body: Buffer) {
                    sent.push({ options, body: body.toString() });
                    respond(
                        Object.assign(Readable.from([Buffer.from(adapter.example)]), {
                            statusCode,
                            headers: { "content-type": "application/json", location: "https://elsewhere.example" },
                        }),
                    );
                },
            });
        };
        const upload = createUpload({
            env: { [credential]: "only-this-key" },
            resolve: async () => [{ address: "8.8.8.8", family: 4 }],
            send: send as unknown as typeof request,
        });
        const signal = new AbortController().signal;
        const image = { data: "YWJj", mediaType: "image/webp" };
        expect(await upload(adapter, image, signal, () => true)).toBe("Example Work");
        expect(sent[0]?.options).toMatchObject({
            hostname: "8.8.8.8",
            servername: "images.example.com",
            method: "POST",
            path: "/find",
            headers: { host: "images.example.com", authorization: "Bearer only-this-key" },
        });
        expect(sent[0]?.body).toContain('filename="still.webp"');
        expect(sent[0]?.body).not.toContain("only-this-key");
        statusCode = 307;
        await expect(upload(adapter, image, signal, () => true)).rejects.toThrow("Provider failed");
        expect(sent).toHaveLength(2);
        await expect(upload({ ...adapter, endpoint: "https://other.example.com/find" }, image, signal, () => true)).rejects.toThrow(
            "Missing credential",
        );
        expect(sent).toHaveLength(2);
    });
    it("separates installation from upload permission and preserves consent over restarts", () => {
        const root = mkdtempSync(join(tmpdir(), "akane-providers-"));
        const path = join(root, "skills.db");
        const clock = new ManualClock();
        let store = new Catalog(path, clock);
        try {
            store.enableProviderReview();
            const id = store.stageProvider(providerFixture);
            expect(store.decideProvider(id, "allow")).toBe(false);
            expect(store.decideProvider(id, "install")).toBe(true);
            expect(store.selected()).toBeUndefined();
            expect(store.decideProvider(id, "allow")).toBe(true);
            store.close();
            store = new Catalog(path, clock);
            expect(store.selected()?.id).toBe(id);
            const next = store.stageProvider({
                ...providerFixture,
                adapter: { ...providerFixture.adapter, endpoint: "https://other.example.com/find" },
            });
            expect(store.decideProvider(next, "install")).toBe(true);
            expect(store.decideProvider(next, "allow")).toBe(false);
            expect(store.decideProvider(id, "revoke")).toBe(true);
            expect(store.selected()).toBeUndefined();
            expect(store.decideProvider(next, "allow")).toBe(true);
        } finally {
            store.close();
            rmSync(root, { recursive: true });
        }
    });
    it("checks the synthetic provider response and rejects unsupported or unsafe definitions", () => {
        const { adapter } = providerFixture;
        expect(possibleTitle(adapter, JSON.parse(adapter.example))).toBe("Example Work");
        expect(possibleTitle(adapter, { matches: [{ similarity: 98, data: { name: "@everyone" } }] })).toBeUndefined();
        expect(
            possibleTitle(adapter, {
                matches: [
                    { similarity: 98, data: { name: "Artist" } },
                    { similarity: 97, data: { name: "Other" } },
                ],
            }),
        ).toBeUndefined();
        for (const patch of [
            { example: "{}" },
            { fileField: "a\nb" },
            { fields: [{ name: "api_key", value: "secret" }] },
            { command: "run" },
            { label: "__proto__.name" },
            ...[
                "http://host.example.com/test",
                "https://localhost/",
                "https://127.0.0.1/find",
                "https://host.example.com/../find",
                "https://host.example.com/path?key=secret",
            ].map((endpoint) => ({ endpoint })),
        ]) {
            expect(() => validateDiscovery({ ...providerFixture, adapter: { ...adapter, ...patch } })).toThrow();
        }
    });
    it("blocks mixed public and private DNS, missing credentials and stale grants before dispatch", async () => {
        const publicIp = { address: "8.8.8.8", family: 4 };
        const image = { data: "YWJj", mediaType: "image/webp" };
        const signal = new AbortController().signal;
        const upload = createUpload({ env: {}, resolve: async () => [publicIp, { address: "127.0.0.1", family: 4 }] });
        await expect(upload(providerFixture.adapter, image, signal, () => true)).rejects.toThrow("Nonpublic");
        await expect(upload({ ...providerFixture.adapter, auth: "bearer" }, image, signal, () => true)).rejects.toThrow("Missing credential");
        await expect(createUpload({ resolve: async () => [publicIp] })(providerFixture.adapter, image, signal, () => false)).rejects.toThrow(
            "Cancelled",
        );
    });
    it("only permits a fixed discovery job on the socket and shares the automatic budget", async () => {
        const root = mkdtempSync(join(tmpdir(), "learn-discover-"));
        const path = join(root, "test.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => proposal,
            async () => providerFixture,
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            expect(await discover(signal, path)).toEqual(providerFixture);
            await expect(practice(signal, path)).rejects.toThrow();
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("accepts Discord and QQ operators together and preserves single-account configurations", () => {
        const settings = appConfigSchema.shape.learning;
        const operators = ["discord:123", "qq:123", "qq:456"];
        expect(settings.parse({ operators, enabled: true })).toMatchObject({
            permissions: { research: "automatic", createSkills: "automatic", installTools: "approval", externalUploads: "approval" },
        });
        expect(settings.safeParse({ operators, enabled: true, permissions: { externalUploads: "automatic" } }).success).toBe(false);
        expect(settings.safeParse({ operators, enabled: true, traceMoe: true }).success).toBe(false);
        expect(settings.parse({ operators, traceMoe: true })).toEqual({ operators, practice: false, traceMoe: true });
        expect(settings.parse({ operator: "qq:123" })).toEqual({ operators: ["qq:123"], practice: false, traceMoe: false });
        for (const invalid of [{ operators: [] }, { operators: ["qq:123", "123"] }, { operator: "qq:123", operators }]) {
            expect(settings.safeParse(invalid).success).toBe(false);
        }
    });
    it("tests targeted corrections against the incumbent and never forwards free text", () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const original = { ...proposal, recipe: { ...proposal.recipe, crop: "never" as const } };
        catalog.activate(catalog.stage(original));
        const change = { previous: original.recipe, problem: "borders" as const };
        expect(improvementPrompt(change)).toContain("letterboxed");
        expect(() => improvementPrompt({ ...change, note: "private correction" })).toThrow();
        expect(() => catalog.stage(original, change)).toThrow();
        catalog.activate(catalog.stage(proposal, change));
        expect(catalog.active()?.recipe).toEqual(proposal.recipe);
        const stricter = { previous: proposal.recipe, problem: "false-credit" as const };
        expect(() => catalog.stage({ ...proposal, recipe: { ...proposal.recipe, minimum: 96 } }, stricter)).toThrow();
        expect(catalog.stage({ ...proposal, recipe: { ...proposal.recipe, minimum: 92 } }, stricter)).toBe(3);
        expect(catalog.active()?.id).toBe(2);
        catalog.close();
    });
    it("keeps research as separate bounded review material", () => {
        expect(workerArgs("scene")).not.toContain("--interactive");
        expect(workerArgs("research")).toContain("--interactive");
        expect(workerArgs("verify")).toContain("--network=none");
        expect(workerArgs("verify").join(" ")).not.toContain("/account");
        expect(() => skillPrompt({ task: "multiple\nlines" })).toThrow();
        expect(() => skillPrompt({ task: "a".repeat(601) })).toThrow();
        const prompt = skillPrompt({ task: "Read a video's cover", example: "BV1xx411c7mD" });
        expect(prompt).toContain("Read a video's cover");
        expect(prompt).toContain('"BV1xx411c7mD"');
        // Terms are the operator's call. Public reading is fine, getting past access controls isn't.
        expect(prompt).toContain("Terms of service are the operator's call");
        expect(prompt).toContain("Don't log in");
        const report = reportSchema.parse({ ...blockedFixture });
        const catalog = new Catalog(":memory:", new ManualClock());
        expect(() => catalog.stage(report)).toThrow();
        expect(catalog.active()).toBeUndefined();
        catalog.close();
    });
    it("only treats a picture with dark edges and a visible centre as letterboxed", async () => {
        for (const background of ["white", "black"]) {
            const bytes = await sharp({ create: { width: 128, height: 64, channels: 3, background } })
                .extend({ top: 16, bottom: 16, background: "black" })
                .webp()
                .toBuffer();
            expect(await blackBorders({ data: bytes.toString("base64"), mediaType: "image/webp" })).toBe(background === "white");
        }
    });
    it("sends only a re-encoded attachment to the fixed endpoint and strips unsolicited fields", async () => {
        const image = { data: "AQID", mediaType: "image/webp" };
        const signal = new AbortController().signal;
        const result = {
            similarity: 0.96,
            from: 45.4,
            episode: 2,
            anilist: { isAdult: false, title: { romaji: "Lantern Town" } },
            video: "https://example.com",
            filename: "unsafe",
        };
        const matches = await traceMoe(image, true, signal, async (url, options) => {
            expect(url).toBe("https://api.trace.moe/search?anilistInfo&cutBorders=1");
            expect(options).toMatchObject({ method: "POST", redirect: "error", signal });
            const form = options?.body as FormData;
            expect([...form.keys()]).toEqual(["image"]);
            expect(await (form.get("image") as Blob).bytes()).toEqual(new Uint8Array([1, 2, 3]));
            return Response.json({ error: "", result: [result] });
        });
        expect(matches).toEqual([{ work: "Lantern Town", seconds: 45, episode: 2, similarity: 0.96 }]);
        for (const anilist of [
            { isAdult: true, title: { romaji: "A" } },
            { isAdult: false, title: { romaji: "[request] @everyone" } },
        ]) {
            expect(sceneMatches({ error: "", result: [{ ...result, anilist }] })[0]?.work).toBe("");
        }
        expect(() => sceneMatches({ error: "quota", result: [] })).toThrow();
    });
    it("keeps only reviewed versions active through restart and supports rollback", () => {
        const root = mkdtempSync(join(tmpdir(), "akane-skills-"));
        const file = join(root, "catalog");
        const clock = new ManualClock();
        let catalog = new Catalog(file, clock);
        try {
            expect(catalog.active()).toBeUndefined();
            const v1 = catalog.stage({ ...proposal, recipe: { ...proposal.recipe, crop: "never" } });
            expect(catalog.active()).toBeUndefined();
            catalog.activate(v1);
            const v2 = catalog.stage(proposal);
            expect(catalog.active()?.id).toBe(v1);
            expect(evaluate(proposal.recipe)).toEqual({ hits: 2, falseCredits: 0 });
            catalog.activate(v2);
            catalog.close();
            catalog = new Catalog(file, clock);
            expect(catalog.active()?.id).toBe(v2);
            expect(() => catalog.activate(7)).toThrow();
            expect(catalog.active()?.id).toBe(v2);
            catalog.activate(v1);
            expect(catalog.active()?.id).toBe(v1);
            catalog.activate(null);
            expect(catalog.active()).toBeUndefined();
        } finally {
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("rejects unreviewed operations, false attributions and empty recipes", () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        for (const patch of [{ command: "run" }, { tool: "upload" }, { minimum: 85 }, { margin: 1 }, { minimum: 100 }]) {
            expect(() => catalog.stage({ ...proposal, recipe: { ...proposal.recipe, ...patch } })).toThrow();
        }
        expect(catalog.list()).toEqual([]);
        catalog.close();
    });
    it("queues operator jobs in order without spending or depending on the daily automatic allowance", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-queue-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const calls: string[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => {
                calls.push("training");
                started.resolve();
                await finish.promise;
                return proposal;
            },
            async () => {
                calls.push("discovery");
                return providerFixture;
            },
            async () => {
                calls.push("research");
                return reportFixture;
            },
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            const first = practice(signal, path, "operator");
            await started.promise;
            expect(catalog.practiceAvailable()).toBe(true);
            expect(catalog.reservePractice()).toBe(true);
            const cancelled = new AbortController();
            const skipped = practice(cancelled.signal, path, "operator");
            const second = discover(signal, path, "operator");
            const third = learnSkill({ task: "Check Steam game prices." }, signal, path, "operator");
            await expect.poll(async () => (await workerStatus(clock, path))?.queued).toBe(3);
            expect(calls).toEqual(["training"]);
            cancelled.abort();
            await expect(skipped).rejects.toThrow();
            await expect.poll(async () => (await workerStatus(clock, path))?.queued).toBe(2);
            finish.resolve();
            await Promise.all([first, second, third]);
            expect(calls).toEqual(["training", "discovery", "research"]);
            expect(await workerStatus(clock, path)).toMatchObject({ queued: 0, available: false, current: null });
            await expect(discover(signal, path)).rejects.toThrow();
        } finally {
            finish.resolve();
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("passes a fixed request over a private socket, with the daily limit enforced by the worker", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-ipc-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const server = serveLearning(path, catalog, clock, async () => proposal);
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            expect(await practice(signal, path)).toEqual(proposal);
            await expect(practice(signal, path)).rejects.toThrow();
            await clock.advance(86_400_000);
            expect(await practice(signal, path)).toEqual(proposal);
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
    it("runs a constrained worker without host mounts or environment forwarding", () => {
        const args = workerArgs("scene");
        expect(args).toContain("--read-only");
        expect(args).toContain("--cap-drop=ALL");
        expect(args).toContain("--user=node");
        for (const action of ["verify", "login", "scene"] as const) {
            expect(workerArgs(action)).toContain("--tmpfs=/home/node:rw,nosuid,nodev,size=64m,mode=0700,uid=1000,gid=1000");
        }
        expect(args.filter((a) => a.startsWith("--mount"))).toEqual(["--mount=type=volume,src=akanebot-learning-account,dst=/account"]);
        expect(args.join(" ")).not.toMatch(/--env|type=bind|--privileged|--network=host/);
    });
});
