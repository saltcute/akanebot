import { DatabaseSync } from "node:sqlite";
import { NO_LINKS, type People } from "../control/people.ts";
import type { Clock } from "../lib/clock.ts";
import { type ChangeReport, changeReportSchema, checkDiff, needsInstall, verifiedChange } from "./change.ts";
import type { Discovery } from "./discovery.ts";
import { credentialName, validateDiscovery } from "./provider.ts";
import { type Correction, cropFor, type Proposal, proposalSchema, type Recipe, selectScene } from "./recipe.ts";
import { type KeyValues, type Report, reportSchema, type SkillSpec, verified } from "./research.ts";
import { describeUse, inScope, origin, reference, type Session, SessionStore, sessionScope, type UseOutcome } from "./sessions.ts";

// These fixtures stay with the evaluator. Scores measure policy behaviour on synthetic examples only.
const cases = [
    { borders: false, raw: [97, 78], cropped: [80, 72], correct: true },
    { borders: true, raw: [79, 70], cropped: [95, 83], correct: true },
    { borders: false, raw: [94, 93.5], cropped: [94, 93.5], correct: false },
    { borders: false, raw: [87, 70], cropped: [87, 70], correct: false },
    { borders: true, raw: [80, 65], cropped: [93, 91.5], correct: false },
];

export function evaluate(recipe: Recipe) {
    let hits = 0;
    let falseCredits = 0;
    for (const example of cases) {
        const scores = cropFor(recipe, example.borders) ? example.cropped : example.raw;
        const matches = scores.map((score, index) => ({ work: String(index), episode: 1, seconds: 0, similarity: score / 100 }));
        if (selectScene(recipe, matches)) {
            if (example.correct) hits++;
            else falseCredits++;
        }
    }
    return { hits, falseCredits };
}

export const SKILL_PATH = "data/skills.db";
export type ProviderAction = "install" | "allow" | "revoke" | "dismiss";
export type SkillAction = "approve" | "reject" | "revoke";
/**
 * draft: blocked, or failed its fresh-workspace run. pending: verified, waiting for approval. active: in use.
 * superseded: a newer version of the same skill took over. Only active skills ever run.
 */
export type SkillState = "draft" | "pending" | "active" | "rejected" | "revoked" | "superseded";
export type ActiveSkill = Pick<SkillSpec, "name" | "summary" | "whenToUse" | "input"> & { id: number };
/**
 * pending: passed in a clean copy, waiting for the operator. draft: blocked, unsafe or failing. committed: the operator put it on a
 * branch for themselves to merge. rejected: the operator turned it down.
 */
export type ChangeState = "pending" | "draft" | "committed" | "deployed" | "rejected";
export type Provider = Discovery & {
    id: number;
    state: "pending" | "installed" | "active" | "dismissed" | "unsupported";
    native: boolean;
    credential: string | null;
    ready: boolean;
};

type Stored = Proposal & { id: number; active: boolean; created: number };

export class Catalog {
    readonly sessions: SessionStore;
    #db: DatabaseSync;
    #clock: Clock;
    constructor(path: string, clock: Clock) {
        this.#clock = clock;
        this.#db = new DatabaseSync(path);
        this.#db.exec(`
            PRAGMA busy_timeout=1000;
            CREATE TABLE IF NOT EXISTS versions (
                id INTEGER PRIMARY KEY, created INTEGER NOT NULL, proposal TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_active ON versions(active) WHERE active=1;
            CREATE TABLE IF NOT EXISTS activations (at INTEGER NOT NULL, version INTEGER);
            CREATE TABLE IF NOT EXISTS practice (day INTEGER PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS skills (
                id INTEGER PRIMARY KEY AUTOINCREMENT, session INTEGER NOT NULL, created INTEGER NOT NULL, report TEXT NOT NULL,
                state TEXT NOT NULL, source TEXT NOT NULL, requester TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS skillSession ON skills(session);
            CREATE TABLE IF NOT EXISTS changes (
                id INTEGER PRIMARY KEY AUTOINCREMENT, session INTEGER NOT NULL, created INTEGER NOT NULL, report TEXT NOT NULL,
                state TEXT NOT NULL, branch TEXT, source TEXT NOT NULL, requester TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS changeSession ON changes(session);
            CREATE UNIQUE INDEX IF NOT EXISTS oneActiveSkill ON skills(session) WHERE state='active';
            CREATE TABLE IF NOT EXISTS providers (
                id INTEGER PRIMARY KEY, proposal TEXT UNIQUE NOT NULL, state TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_provider ON providers(state) WHERE state='active';
        `);
        // The commit a deployed change went in as. Added after the table was first made.
        const columns = this.#db.prepare("PRAGMA table_info(changes)").all();
        if (!columns.some((column) => column.name === "deployed")) this.#db.exec("ALTER TABLE changes ADD COLUMN deployed TEXT");
        this.sessions = new SessionStore(this.#db, clock);
    }

    /** Saves what a run produced as a new version. A verified one waits for approval, anything else stays a draft. */
    storeSkill(session: Pick<Session, "id" | "source" | "owner">, report: Report) {
        const parsed = reportSchema.parse(report);
        const state: SkillState = verified(parsed) ? "pending" : "draft";
        const result = this.#db
            .prepare("INSERT INTO skills(session,created,report,state,source,requester) VALUES(?,?,?,?,?,?)")
            .run(session.id, this.#clock.now(), JSON.stringify(parsed), state, session.source, session.owner);
        return Number(result.lastInsertRowid);
    }

    #skillView(row: Record<string, unknown>) {
        const report = reportSchema.parse(JSON.parse(String(row.report)));
        const created = Number(row.created);
        return {
            id: Number(row.id),
            session: Number(row.session),
            created,
            state: String(row.state) as SkillState,
            verified: verified(report),
            revision: reference(String(row.id), String(created), String(row.report), String(row.state)),
            ...report,
        };
    }

    skillRecord(id: number) {
        const row = this.#db.prepare("SELECT * FROM skills WHERE id=?").get(id);
        return row && this.#skillView(row);
    }

    /**
     * Notes how a use of a learned program went on the work that built it, when it ran for the operator who asked for that work.
     * In a chat that reaches the work it's then what they're talking about, so "why did it fail" means this.
     */
    noteUse(
        skill: number,
        use: { channel: string; messageId: string; account: string; input: string; outcome: UseOutcome; reason?: string; text?: string },
        people: People = NO_LINKS,
    ) {
        const record = this.skillRecord(skill);
        const session = record && this.sessions.get(record.session);
        const ref = origin(use.channel, use.account, use.messageId);
        const scope = sessionScope(use.channel, use.account, people);
        if (!session || (session.owner !== ref.owner && !inScope(scope, session))) return;
        const noted = this.sessions.used(session.id, use.outcome, describeUse(use), ref.source);
        if (noted && inScope(scope, session)) this.sessions.focus({ ...scope, source: ref.source }, noted);
    }

    latestSkill(session: number) {
        const row = this.#db.prepare("SELECT * FROM skills WHERE session=? ORDER BY id DESC LIMIT 1").get(session);
        return row && this.#skillView(row);
    }

    /**
     * For the console: the keys a program's work asked for or reads, and any the operator added, with whether each is set. Never
     * a value.
     */
    sessionKeys(session: number) {
        const set = new Set(this.sessions.keyNames(session));
        const asked = new Map<string, string>();
        for (const view of [this.latestSkill(session), this.activeSkillFor(session)])
            for (const { name, purpose } of view?.keys ?? []) if (!asked.has(name)) asked.set(name, purpose);
        for (const name of set) if (!asked.has(name)) asked.set(name, "");
        return [...asked].map(([name, purpose]) => ({ name, purpose, set: set.has(name) }));
    }

    /** The values a skill's program reads, from the work that built it. Undefined when any of them isn't set. */
    skillKeys(id: number): KeyValues | undefined {
        const view = this.skillRecord(id);
        if (!view) return;
        const have = this.sessions.keys(view.session);
        const keys: KeyValues = {};
        for (const { name } of view.keys) {
            const value = have[name];
            if (!value) return;
            keys[name] = value;
        }
        return keys;
    }

    /** For the console: everything in use, and the latest versions. */
    skills() {
        return this.#db
            .prepare(`SELECT * FROM skills WHERE state='active' OR id IN (SELECT id FROM skills ORDER BY id DESC LIMIT 20) ORDER BY id DESC`)
            .all()
            .map((row) => this.#skillView(row));
    }

    activeSkills(): ActiveSkill[] {
        return this.#db
            .prepare("SELECT * FROM skills WHERE state='active' ORDER BY id")
            .all()
            .flatMap((row) => {
                const { id, skill } = this.#skillView(row);
                return skill ? [{ id, name: skill.name, summary: skill.summary, whenToUse: skill.whenToUse, input: skill.input }] : [];
            });
    }

    /** The exact version to run, only while it's active. */
    skill(id: number): SkillSpec | undefined {
        const row = this.#db.prepare("SELECT * FROM skills WHERE id=? AND state='active'").get(id);
        const view = row && this.#skillView(row);
        return view?.verified ? (view.skill ?? undefined) : undefined;
    }

    /**
     * The version in use that a newer attempt would have replaced: the same session's, or one with the same name, since
     * activating a skill replaces both. A newer attempt can fail while this one keeps working.
     */
    activeSkillFor(session: number, name?: string) {
        const row = this.#db.prepare("SELECT * FROM skills WHERE session=? AND state='active'").get(session);
        if (row) return this.#skillView(row);
        const wanted = name?.toLowerCase();
        return wanted ? this.skills().find((view) => view.state === "active" && view.skill?.name.toLowerCase() === wanted) : undefined;
    }

    hasActiveSkill(topic: string) {
        return !!this.#db.prepare("SELECT 1 FROM skills s JOIN learningSessions l ON l.id=s.session WHERE s.state='active' AND l.topic=?").get(topic);
    }

    /**
     * Puts a verified version in use. It replaces the session's earlier version and any other skill with the same name,
     * so the name stays a unique way to pick one.
     */
    activateSkill(id: number) {
        return this.#decide(id, (view) => view.verified && (view.state === "pending" || view.state === "revoked"), "active");
    }

    decideSkill(id: number, revision: string, action: SkillAction) {
        if (action === "approve")
            return this.#decide(
                id,
                (view) => view.revision === revision && view.verified && (view.state === "pending" || view.state === "revoked"),
                "active",
            );
        if (action === "reject")
            return this.#decide(id, (view) => view.revision === revision && (view.state === "pending" || view.state === "draft"), "rejected");
        return this.#decide(id, (view) => view.revision === revision && view.state === "active", "revoked");
    }

    #decide(id: number, allowed: (view: NonNullable<ReturnType<Catalog["skillRecord"]>>) => boolean, state: SkillState) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const view = this.skillRecord(id);
            if (!view || !allowed(view)) {
                this.#db.exec("ROLLBACK");
                return false;
            }
            if (state === "active") {
                const name = view.skill?.name.toLowerCase();
                for (const other of this.#db.prepare("SELECT * FROM skills WHERE state='active' AND id<>?").all(id)) {
                    const item = this.#skillView(other);
                    if (item.session === view.session || item.skill?.name.toLowerCase() === name)
                        this.#db.prepare("UPDATE skills SET state='superseded' WHERE id=?").run(item.id);
                }
            }
            this.#db.prepare("UPDATE skills SET state=? WHERE id=?").run(state, id);
            this.#db.exec("COMMIT");
            return true;
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }

    /** Saves a proposed change to her source. One that passed in a clean copy waits for the operator, anything else stays a draft. */
    storeChange(session: Pick<Session, "id" | "source" | "owner">, report: ChangeReport) {
        const parsed = changeReportSchema.parse(report);
        const state: ChangeState = verifiedChange(parsed) ? "pending" : "draft";
        const result = this.#db
            .prepare("INSERT INTO changes(session,created,report,state,source,requester) VALUES(?,?,?,?,?,?)")
            .run(session.id, this.#clock.now(), JSON.stringify(parsed), state, session.source, session.owner);
        return Number(result.lastInsertRowid);
    }

    #changeView(row: Record<string, unknown>) {
        const report = changeReportSchema.parse(JSON.parse(String(row.report)));
        const created = Number(row.created);
        const check = checkDiff(report.diff);
        return {
            id: Number(row.id),
            session: Number(row.session),
            created,
            state: String(row.state) as ChangeState,
            branch: row.branch == null ? null : String(row.branch),
            deployed: row.deployed == null ? null : String(row.deployed),
            verified: verifiedChange(report),
            files: check.files,
            installs: needsInstall(check.files),
            flags: check.ok ? check.flags : [],
            refused: check.ok ? null : check.reason,
            revision: reference(String(row.id), String(created), String(row.report), String(row.state), String(row.branch)),
            ...report,
        };
    }

    changeRecord(id: number) {
        const row = this.#db.prepare("SELECT * FROM changes WHERE id=?").get(id);
        return row && this.#changeView(row);
    }

    latestChange(session: number) {
        const row = this.#db.prepare("SELECT * FROM changes WHERE session=? ORDER BY id DESC LIMIT 1").get(session);
        return row && this.#changeView(row);
    }

    changes() {
        return this.#db
            .prepare("SELECT * FROM changes ORDER BY id DESC LIMIT 20")
            .all()
            .map((row) => this.#changeView(row));
    }

    /** Records the operator's decision. Committing needs the change to have passed in a clean copy and the branch it went to. */
    decideChange(id: number, revision: string, action: "commit" | "reject", branch?: string) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const view = this.changeRecord(id);
            const allowed =
                !!view &&
                view.revision === revision &&
                (action === "commit"
                    ? view.state === "pending" && view.verified && !!branch
                    : view.state !== "committed" && view.state !== "deployed");
            if (!allowed) {
                this.#db.exec("ROLLBACK");
                return false;
            }
            this.#db
                .prepare("UPDATE changes SET state=?, branch=? WHERE id=?")
                .run(action === "commit" ? "committed" : "rejected", action === "commit" ? (branch ?? null) : null, id);
            this.#db.exec("COMMIT");
            return true;
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }

    /** Records that the operator deployed a change, as the commit the checkout moved to. Only a verified one still waiting can be. */
    markDeployed(id: number, revision: string, commit: string) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const view = this.changeRecord(id);
            if (!view || view.revision !== revision || !view.verified || (view.state !== "pending" && view.state !== "committed")) {
                this.#db.exec("ROLLBACK");
                return false;
            }
            this.#db.prepare("UPDATE changes SET state='deployed', deployed=? WHERE id=?").run(commit, id);
            this.#db.exec("COMMIT");
            return true;
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }

    forgetResearchSource(channel: string, id: string) {
        this.sessions.forget(reference(channel, id));
        this.#db.prepare("DELETE FROM skills WHERE source=?").run(reference(channel, id));
        this.#db.prepare("DELETE FROM changes WHERE source=?").run(reference(channel, id));
    }
    forgetResearchAccount(account: string) {
        this.sessions.forgetOwner(reference(account));
        this.#db.prepare("DELETE FROM skills WHERE requester=?").run(reference(account));
        this.#db.prepare("DELETE FROM changes WHERE requester=?").run(reference(account));
    }

    enableProviderReview() {
        this.#db.exec("INSERT OR IGNORE INTO providers(proposal,state) VALUES('scene','installed')");
    }

    stageProvider(input: unknown) {
        const proposal = validateDiscovery(input);
        const encoded = JSON.stringify(proposal);
        this.#db.prepare("INSERT OR IGNORE INTO providers(proposal,state) VALUES(?,?)").run(encoded, proposal.adapter ? "pending" : "unsupported");
        return Number(this.#db.prepare("SELECT id FROM providers WHERE proposal=?").get(encoded)?.id);
    }

    #provider(row: Record<string, unknown>): Provider {
        const native = row.proposal === "scene";
        const proposal: Discovery = native
            ? {
                  service: "trace.moe",
                  documentation: "https://soruly.github.io/trace.moe-api/",
                  terms: "Anime scenes only. One resized WebP sent to https://api.trace.moe/search per request. Uses a reviewed scene recipe. Service quotas apply.",
                  adapter: null,
              }
            : validateDiscovery(JSON.parse(String(row.proposal)));
        const credential = proposal.adapter ? credentialName(proposal.adapter) : null;
        return {
            ...proposal,
            native,
            id: Number(row.id),
            state: row.state as Provider["state"],
            credential,
            ready: !credential || Boolean(process.env[credential]),
        };
    }

    providers() {
        return this.#db
            .prepare("SELECT * FROM providers ORDER BY id DESC")
            .all()
            .map((row) => this.#provider(row));
    }

    selected() {
        const row = this.#db.prepare("SELECT * FROM providers WHERE state='active'").get();
        return row && this.#provider(row);
    }

    // A new version gets its own ID and never inherits an earlier grant. Switching requires explicit revocation.
    decideProvider(id: number, action: ProviderAction) {
        const transitions = {
            install: ["pending", "installed"],
            allow: ["installed", "active"],
            revoke: ["active", "installed"],
            dismiss: ["pending", "dismissed"],
        } as const;
        const [from, to] = transitions[action];
        return this.#db.prepare("UPDATE OR IGNORE providers SET state=? WHERE id=? AND state=?").run(to, id, from).changes === 1;
    }

    list(): Stored[] {
        return this.#db
            .prepare("SELECT * FROM versions ORDER BY id DESC")
            .all()
            .map((row) => this.#decode(row));
    }

    active(): Stored | undefined {
        const row = this.#db.prepare("SELECT * FROM versions WHERE active=1").get();
        return row && this.#decode(row);
    }

    #decode(row: Record<string, unknown>): Stored {
        return {
            ...proposalSchema.parse(JSON.parse(String(row.proposal))),
            id: Number(row.id),
            active: row.active === 1,
            created: Number(row.created),
        };
    }

    stage(input: unknown, correction?: Correction) {
        const proposal = proposalSchema.parse(input);
        const { hits, falseCredits } = evaluate(proposal.recipe);
        if (falseCredits || hits === 0) throw new Error("Failed the scene benchmark.");
        if (correction) {
            const { previous, problem } = correction;
            const { minimum, margin, crop } = proposal.recipe;
            const responds = {
                borders: crop === "black_borders" && previous.crop !== crop,
                "false-credit": minimum >= previous.minimum && margin >= previous.margin && (minimum > previous.minimum || margin > previous.margin),
                miss: minimum <= previous.minimum && margin <= previous.margin && (minimum < previous.minimum || margin < previous.margin),
            };
            if (!responds[problem] || hits < evaluate(previous).hits)
                throw new Error("Candidate did not address the correction without a regression.");
        }
        const result = this.#db.prepare("INSERT INTO versions(created,proposal) VALUES(?,?)").run(this.#clock.now(), JSON.stringify(proposal));
        return Number(result.lastInsertRowid);
    }

    // Approval and rollback use the same checks. The operator selects the exact version.
    activate(id: number | null) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            if (id !== null) {
                const candidate = this.#db.prepare("SELECT * FROM versions WHERE id=?").get(id);
                if (!candidate) throw new Error("Unknown version.");
                const { hits, falseCredits } = evaluate(this.#decode(candidate).recipe);
                if (!hits || falseCredits) throw new Error("Failed the scene benchmark.");
            }
            this.#db.exec("UPDATE versions SET active=0 WHERE active=1");
            if (id !== null) this.#db.prepare("UPDATE versions SET active=1 WHERE id=?").run(id);
            this.#db.prepare("INSERT INTO activations VALUES(?,?)").run(this.#clock.now(), id);
            this.#db.exec("COMMIT");
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }

    practiceAvailable(): boolean {
        return !this.#db.prepare("SELECT 1 FROM practice WHERE day=?").get(Math.floor(this.#clock.now() / 86_400_000));
    }

    // At most one automatic subscription job per UTC day, even across restarts or failed jobs.
    reservePractice() {
        return this.#db.prepare("INSERT OR IGNORE INTO practice VALUES(?)").run(Math.floor(this.#clock.now() / 86_400_000)).changes === 1;
    }
    close() {
        this.#db.close();
    }
}
