import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// A hook or a filesystem monitor would be code from the repo or its config running in the bot's process, so none run, and nothing
// is signed with the operator's key.
const git = (cwd: string, args: string[]) =>
    run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...args], {
        cwd,
        maxBuffer: 8 * 1024 * 1024,
    });
const COMMIT = /^[0-9a-f]{40}$/;

export const CHANGE_AUTHOR = "Akane (akanebot) <akanebot@localhost>";

export function changeBranch(id: number) {
    return `akane/change-${id}`;
}

type Message = { title: string; body: string };

/**
 * Applies a change's diff on top of `onto` in a temporary worktree and commits it, on `branch` or on no branch at all. The
 * checkout the bot runs from is never touched, and git applies the patch as text, so nothing in it runs. With `merge`, git may
 * fall back to a three-way merge for a change written against an older commit, and a conflict fails. Returns the new commit.
 */
async function commitChange(options: Message & { repo: string; onto: string; diff: string; branch?: string; merge?: boolean }) {
    const { repo, onto, diff, branch } = options;
    const scratch = mkdtempSync(join(tmpdir(), "akane-change-"));
    const tree = join(scratch, "tree");
    const patch = join(scratch, "change.diff");
    let created = false;
    let done = false;
    try {
        writeFileSync(patch, diff);
        await git(repo, ["worktree", "add", "-q", ...(branch ? ["-b", branch] : ["--detach"]), tree, onto]);
        created = true;
        await git(tree, ["apply", "--index", "--whitespace=nowarn", ...(options.merge ? ["--3way"] : []), patch]);
        const identity = ["-c", "user.name=Akane", "-c", "user.email=akanebot@localhost"];
        await git(tree, [...identity, "commit", "-q", "--no-verify", "--author", CHANGE_AUTHOR, "-m", options.title, "-m", options.body]);
        const commit = (await git(tree, ["rev-parse", "HEAD"])).stdout.trim();
        done = true;
        return commit;
    } finally {
        if (created) await git(repo, ["worktree", "remove", "--force", tree]).catch(() => {});
        if (created && branch && !done) await git(repo, ["branch", "-D", branch]).catch(() => {});
        rmSync(scratch, { recursive: true, force: true });
    }
}

/** Puts a reviewed change on a branch of its own, from the commit it was written against. */
export async function commitToBranch(options: Message & { repo: string; base: string; diff: string; branch: string }) {
    if (!/^akane\/change-\d+$/.test(options.branch) || !COMMIT.test(options.base)) throw new Error("Unexpected branch or base");
    return commitChange({ ...options, onto: options.base });
}

/** Commits a reviewed change on top of what the checkout runs now, on no branch, ready for the checkout to move forward to. */
export async function stackChange(options: Message & { repo: string; head: string; diff: string }) {
    if (!COMMIT.test(options.head)) throw new Error("Unexpected head");
    return commitChange({ ...options, onto: options.head, merge: true });
}

/** The commit the checkout is at, the branch it's on, if any, and whether a tracked file has changes nobody committed. */
export async function checkoutState(repo: string) {
    const head = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const branch = await git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
        (result) => result.stdout.trim() || null,
        () => null,
    );
    const clean = (await git(repo, ["status", "--porcelain", "--untracked-files=no"])).stdout === "";
    return { head, branch, clean };
}

/** Moves the checkout's branch forward to `commit`, only while it's still at `head` with nothing uncommitted, and never by merging. */
export async function fastForward(repo: string, head: string, commit: string) {
    if (!COMMIT.test(head) || !COMMIT.test(commit)) throw new Error("Unexpected commit");
    const state = await checkoutState(repo);
    if (state.head !== head || !state.branch || !state.clean) throw new Error("The checkout moved");
    await git(repo, ["merge", "--ff-only", "-q", commit]);
}
