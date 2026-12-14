import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/lib/clock.ts";
import { workerArgs, workspaceArgs } from "../src/llm/learning.ts";
import { changeBranch, commitToBranch } from "../src/skills/apply.ts";
import { Catalog } from "../src/skills/catalog.ts";
import { type ChangeReport, changePrompt, checkDiff, verifiedChange } from "../src/skills/change.ts";
import { requestChange, serveLearning } from "../src/skills/practice.ts";
import { origin } from "../src/skills/sessions.ts";

const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "init.defaultBranch=main", ...args], {
        cwd,
        encoding: "utf8",
    });

/** A repository with one commit, and a diff made against it the way the worker makes one. */
function repository() {
    const dir = mkdtempSync(join(tmpdir(), "akane-repo-"));
    git(dir, "init", "-q");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/hello.ts"), "export const hello = 1;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "src/hello.ts"), "export const hello = 2;\n");
    writeFileSync(join(dir, "src/new.ts"), "export const added = true;\n");
    git(dir, "add", "-A");
    const diff = git(dir, "diff", "--cached", "--no-color", "HEAD");
    git(dir, "reset", "-q", "--hard", "HEAD");
    rmSync(join(dir, "src/new.ts"), { force: true });
    return { dir, base, diff };
}

const report = (diff: string, passed = true): ChangeReport => ({
    decision: "ready",
    title: "Say hello twice",
    summary: "Changes hello.",
    risks: "",
    tests: "",
    evidence: "pnpm check passed",
    blocker: "",
    diff,
    base: "a".repeat(40),
    verification: { passed, output: passed ? "Tests 1 passed" : "1 failed" },
});

describe("changes to her own source", () => {
    it("refuses diffs that reach secrets, local state or git, or that aren't text, and flags what a reviewer should read twice", () => {
        const file = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
        for (const path of [
            ".env",
            "x/.env.local",
            ".npmrc",
            "x/.npmrc",
            "config.yaml",
            "data/memory.db",
            "node_modules/x/index.js",
            ".git/config",
            "src/web/dist/a.js",
            "a.sqlite",
        ])
            expect(checkDiff(file(path))).toMatchObject({ ok: false, reason: "forbidden_path" });
        expect(checkDiff(file(".env.example"))).toMatchObject({ ok: true });
        expect(checkDiff('diff --git "a/odd name" "b/odd name"\n')).toMatchObject({ ok: false, reason: "unusual_path" });
        expect(checkDiff(file("src/../../etc/passwd"))).toMatchObject({ ok: false, reason: "unusual_path" });
        expect(checkDiff(`${file("a.png")}GIT binary patch\n`)).toMatchObject({ ok: false, reason: "binary" });
        expect(checkDiff(`diff --git a/l b/l\nnew file mode 120000\n`)).toMatchObject({ ok: false, reason: "symlink" });
        expect(checkDiff("")).toMatchObject({ ok: false, reason: "empty" });
        const check = checkDiff(file("src/control/admin.ts") + file("package.json") + file("src/reply/bursts.ts"));
        expect(check.ok && check.flags.map((flag) => flag.file)).toEqual(["src/control/admin.ts", "package.json"]);
        expect(check.files).toEqual(["src/control/admin.ts", "package.json", "src/reply/bursts.ts"]);
    });
    it("asks for the change against the repo's own rules and refuses a malformed task", () => {
        expect(changePrompt("Let her post pictures")).toContain("Read /work/repo/AGENTS.md first");
        expect(changePrompt("Let her post pictures")).toContain("Don't commit");
        expect(() => changePrompt("two\nlines")).toThrow();
        expect(verifiedChange(report(repository().diff))).toBe(true);
        expect(verifiedChange(report(repository().diff, false))).toBe(false);
        expect(verifiedChange({ ...report(repository().diff), decision: "blocked" })).toBe(false);
    });
    it("works on a disk volume in its own workspace, with the login only where Codex runs", () => {
        expect(workerArgs("change")).toContain("--mount=type=volume,src=akanebot-learning-account,dst=/account");
        expect(workerArgs("change")).toContain("--interactive");
        const verify = workerArgs("verify-change").join(" ");
        expect(verify).not.toContain("/account");
        expect(verify).toContain("akanebot-learning-executor");
        const disk = workspaceArgs("job", true);
        expect(disk).toContain("--mount=type=volume,dst=/work");
        expect(disk.join(" ")).not.toContain("--tmpfs=/work");
        expect(disk.join(" ")).not.toMatch(/type=bind|docker.sock|account/);
        expect(workspaceArgs("job").join(" ")).toContain("--tmpfs=/work");
    });
    it("keeps a change pending only when it passed, binds decisions to its revision, and forgets it with its requester", () => {
        const catalog = new Catalog(":memory:", new ManualClock());
        const { diff } = repository();
        const session = catalog.sessions.create(origin("qq:g", "qq:op", "m1"), "change", "post skill pictures", { task: "Let her post pictures." });
        const failed = catalog.storeChange(session, report(diff, false));
        const id = catalog.storeChange(session, report(diff));
        expect(catalog.changeRecord(failed)?.state).toBe("draft");
        const view = catalog.changeRecord(id);
        expect(view).toMatchObject({ state: "pending", verified: true, files: ["src/hello.ts", "src/new.ts"] });
        const revision = view?.revision ?? "";
        expect(catalog.decideChange(id, revision, "commit")).toBe(false);
        expect(catalog.decideChange(id, "0".repeat(64), "commit", "akane/change-2")).toBe(false);
        expect(catalog.decideChange(failed, catalog.changeRecord(failed)?.revision ?? "", "commit", "akane/change-1")).toBe(false);
        expect(catalog.decideChange(id, revision, "commit", "akane/change-2")).toBe(true);
        expect(catalog.changeRecord(id)).toMatchObject({ state: "committed", branch: "akane/change-2" });
        expect(catalog.decideChange(id, catalog.changeRecord(id)?.revision ?? "", "reject")).toBe(false);
        catalog.forgetResearchAccount("qq:op");
        expect(catalog.changes()).toEqual([]);
        catalog.close();
    });
    it("commits a reviewed change to its own branch without touching the checkout or running the repo's hooks", async () => {
        const { dir, base, diff } = repository();
        try {
            const marker = join(dir, "hook-ran");
            for (const hook of ["pre-commit", "post-checkout", "post-commit"]) {
                writeFileSync(join(dir, ".git/hooks", hook), `#!/bin/sh\ntouch ${marker}\n`);
                chmodSync(join(dir, ".git/hooks", hook), 0o755);
            }
            const head = git(dir, "rev-parse", "HEAD").trim();
            const commit = await commitToBranch({ repo: dir, base, diff, branch: changeBranch(7), title: "Say hello twice", body: "Changes hello." });
            expect(git(dir, "rev-parse", "akane/change-7").trim()).toBe(commit);
            expect(git(dir, "log", "-1", "--format=%an|%s", "akane/change-7").trim()).toBe("Akane (akanebot)|Say hello twice");
            expect(git(dir, "show", "akane/change-7:src/new.ts")).toBe("export const added = true;\n");
            expect(git(dir, "rev-parse", "HEAD").trim()).toBe(head);
            expect(readFileSync(join(dir, "src/hello.ts"), "utf8")).toBe("export const hello = 1;\n");
            expect(git(dir, "status", "--porcelain")).toBe("");
            expect(git(dir, "worktree", "list").trim().split("\n")).toHaveLength(1);
            expect(existsSync(marker)).toBe(false);
            // A patch that doesn't apply leaves no branch behind.
            await expect(
                commitToBranch({ repo: dir, base, diff: diff.replace("hello = 1", "hello = 9"), branch: changeBranch(8), title: "x", body: "y" }),
            ).rejects.toThrow();
            expect(git(dir, "branch", "--list", "akane/change-8")).toBe("");
            await expect(commitToBranch({ repo: dir, base, diff, branch: "main", title: "x", body: "y" })).rejects.toThrow("Unexpected");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    it("passes only an operator's task for its own session through the socket", async () => {
        const root = mkdtempSync(join(tmpdir(), "akane-change-socket-"));
        const path = join(root, "worker.sock");
        const clock = new ManualClock();
        const catalog = new Catalog(":memory:", clock);
        const tasks: string[] = [];
        const server = serveLearning(
            path,
            catalog,
            clock,
            async () => {
                throw new Error("unused");
            },
            undefined,
            undefined,
            undefined,
            async (_clock, _signal, task, live) => {
                tasks.push(task);
                expect(live).toBeDefined();
                return report(repository().diff);
            },
        );
        await once(server, "listening");
        try {
            const signal = new AbortController().signal;
            expect(() => requestChange("two\nlines", signal, path)).toThrow();
            const session = catalog.sessions.create(origin("qq:g", "qq:op", "m1"), "change", "post skill pictures", {
                task: "Let her post pictures.",
            });
            await expect(requestChange("Something else entirely.", signal, path, session)).rejects.toThrow();
            const result = await requestChange("Let her post pictures.", signal, path, session);
            expect(result.title).toBe("Say hello twice");
            expect(tasks).toEqual(["Let her post pictures."]);
        } finally {
            server.close();
            server.closeAllConnections();
            catalog.close();
            rmSync(root, { recursive: true });
        }
    });
});
