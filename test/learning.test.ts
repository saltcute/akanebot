import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/lib/clock.ts";
import { workerArgs } from "../src/llm/learning.ts";
import { Catalog } from "../src/skills/catalog.ts";
import { practice, serveLearning } from "../src/skills/practice.ts";
import { evaluate, type Proposal } from "../src/skills/recipe.ts";

const proposal: Proposal = {
    recipe: { tool: "scene_match", crop: "black_borders", minimum: 90, margin: 4 },
    rationale: "Crop only letterboxed scenes.",
};

describe("learning jobs", () => {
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
        expect(args.filter((a) => a.startsWith("--mount"))).toEqual(["--mount=type=volume,src=akanebot-learning-account,dst=/account"]);
        expect(args.join(" ")).not.toMatch(/--env|type=bind|--privileged|--network=host/);
    });
});
