import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { appConfigSchema } from "../src/config.ts";
import { ManualClock } from "../src/lib/clock.ts";
import { workerArgs } from "../src/llm/learning.ts";
import { Catalog, evaluate } from "../src/skills/catalog.ts";
import { practice, serveLearning } from "../src/skills/practice.ts";
import { improvementPrompt, type Proposal } from "../src/skills/recipe.ts";
import { reportSchema, researchPrompt } from "../src/skills/research.ts";
import { blackBorders, sceneMatches, traceMoe } from "../src/skills/scene.ts";

const proposal: Proposal = {
    recipe: { tool: "scene_match", crop: "black_borders", minimum: 90, margin: 4 },
    rationale: "Crop only letterboxed scenes.",
};

describe("learning jobs", () => {
    it("accepts Discord and QQ operators together and preserves single-account configurations", () => {
        const settings = appConfigSchema.shape.learning;
        const operators = ["discord:123", "qq:123", "qq:456"];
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
        expect(() => researchPrompt("multiple\nlines")).toThrow();
        expect(() => researchPrompt("a".repeat(401))).toThrow();
        expect(researchPrompt("find an illustration")).toContain("find an illustration");
        const report = reportSchema.parse({
            service: "example",
            decision: "unresolved",
            sources: [],
            evidence: "no public docs",
            requiredAccess: "",
            dataSent: "",
            costAndRetention: "",
            unresolved: "no contract",
            connector: "",
            mockTests: "",
        });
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
