import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// A hook would be code from the repo running in the bot's process, so none run, and nothing is signed with the operator's key.
const git = (cwd: string, args: string[]) =>
    run("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, maxBuffer: 8 * 1024 * 1024 });

export const CHANGE_AUTHOR = "Akane (akanebot) <akanebot@localhost>";

export function changeBranch(id: number) {
    return `akane/change-${id}`;
}

/**
 * Puts a reviewed change on a branch of its own, from the commit it was written against, in a temporary worktree. The checkout
 * the bot runs from is never touched, and git applies the patch as text, so nothing in it runs. Returns the new commit.
 */
export async function commitToBranch(options: { repo: string; base: string; diff: string; branch: string; title: string; body: string }) {
    const { repo, base, diff, branch } = options;
    if (!/^akane\/change-\d+$/.test(branch) || !/^[0-9a-f]{40}$/.test(base)) throw new Error("Unexpected branch or base");
    const scratch = mkdtempSync(join(tmpdir(), "akane-change-"));
    const tree = join(scratch, "tree");
    const patch = join(scratch, "change.diff");
    let created = false;
    let done = false;
    try {
        writeFileSync(patch, diff);
        await git(repo, ["worktree", "add", "-q", "-b", branch, tree, base]);
        created = true;
        await git(tree, ["apply", "--index", "--whitespace=nowarn", patch]);
        const identity = ["-c", "user.name=Akane", "-c", "user.email=akanebot@localhost"];
        await git(tree, [...identity, "commit", "-q", "--no-verify", "--author", CHANGE_AUTHOR, "-m", options.title, "-m", options.body]);
        const commit = (await git(tree, ["rev-parse", "HEAD"])).stdout.trim();
        done = true;
        return commit;
    } finally {
        if (created) await git(repo, ["worktree", "remove", "--force", tree]).catch(() => {});
        if (created && !done) await git(repo, ["branch", "-D", branch]).catch(() => {});
        rmSync(scratch, { recursive: true, force: true });
    }
}
