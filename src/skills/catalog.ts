import { DatabaseSync } from "node:sqlite";
import type { Clock } from "../lib/clock.ts";
import type { Discovery } from "./discovery.ts";
import { checkLookup } from "./lookup.ts";
import { credentialName, validateDiscovery } from "./provider.ts";
import { type Correction, cropFor, type Proposal, proposalSchema, type Recipe, selectScene } from "./recipe.ts";
import { publicTopicSchema, type Report, reportSchema } from "./research.ts";
import { type Origin, reference, SessionStore } from "./sessions.ts";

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
export type LookupAction = "approve" | "reject" | "revoke";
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
            CREATE TABLE IF NOT EXISTS research (
                id INTEGER PRIMARY KEY, topic TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, report TEXT NOT NULL,
                source TEXT NOT NULL, requester TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS lookupReviews (
                id INTEGER PRIMARY KEY AUTOINCREMENT, draft INTEGER NOT NULL UNIQUE, decision TEXT NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS invalidateLookup AFTER UPDATE ON research
                BEGIN DELETE FROM lookupReviews WHERE draft=OLD.id; END;
            CREATE TRIGGER IF NOT EXISTS forgetLookup AFTER DELETE ON research
                BEGIN DELETE FROM lookupReviews WHERE draft=OLD.id; END;
            CREATE TABLE IF NOT EXISTS providers (
                id INTEGER PRIMARY KEY, proposal TEXT UNIQUE NOT NULL, state TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_provider ON providers(state) WHERE state='active';
        `);
        this.sessions = new SessionStore(this.#db, clock);
    }

    importResearchSessions(resolveRoom?: (owner: string, source: string) => string | undefined) {
        for (const row of this.#db.prepare("SELECT topic,source,requester,report FROM research").all()) {
            if (this.#db.prepare("SELECT 1 FROM learningSessions WHERE topic=? AND instr(body,?)>0").get(String(row.topic), String(row.source)))
                continue;
            const report = reportSchema.parse(JSON.parse(String(row.report)));
            // A missing source leaves a pre-session report available only from the console.
            this.sessions.create(
                { room: resolveRoom?.(String(row.requester), String(row.source)) ?? "", owner: String(row.requester), source: String(row.source) },
                "public_lookup",
                String(row.topic),
                [report.service, report.decision, report.evidence, report.unresolved].filter(Boolean).join(" · ").slice(0, 1800),
            );
        }
    }
    hasResearch(topic: string) {
        return !!this.#db.prepare("SELECT 1 FROM research WHERE topic=?").get(publicTopicSchema.parse(topic));
    }
    stageResearch(topic: string, report: Report, channel: string, messageId: string, account: string) {
        return this.storeResearch(topic, report, { source: reference(channel, messageId), owner: reference(account) });
    }
    storeResearch(topic: string, report: Report, ref: Pick<Origin, "source" | "owner">) {
        const subject = publicTopicSchema.parse(topic);
        this.#db
            .prepare(`INSERT INTO research(topic,created,report,source,requester) VALUES(?,?,?,?,?)
                ON CONFLICT(topic) DO UPDATE SET created=excluded.created, report=excluded.report, source=excluded.source, requester=excluded.requester`)
            .run(subject, this.#clock.now(), JSON.stringify(reportSchema.parse(report)), ref.source, ref.owner);
        return Number(this.#db.prepare("SELECT id FROM research WHERE topic=?").get(subject)?.id);
    }
    // The browser can select an existing report, but cannot choose the worker's input.
    // Keep its original deletion links and refuse a stale result, even if SQLite reused the row ID.
    researchRetry(id: number, created: number) {
        const row = this.#db.prepare("SELECT topic,report,source,requester FROM research WHERE id=? AND created=?").get(id, created);
        if (!row) return;
        const existing = reportSchema.parse(JSON.parse(String(row.report)));
        if (existing.decision !== "unresolved" && !(existing.decision === "candidate" && !checkLookup(existing))) return;
        const topic = publicTopicSchema.parse(row.topic);
        const args = [id, created, topic, String(row.source), String(row.requester), String(row.report)];
        const where = "id=? AND created=? AND topic=? AND source=? AND requester=? AND report=?";
        return {
            topic,
            source: String(row.source),
            current: () => !!this.#db.prepare(`SELECT 1 FROM research WHERE ${where}`).get(...args),
            save: (report: Report) =>
                this.#db
                    .prepare(`UPDATE research SET created=?, report=? WHERE ${where}`)
                    .run(Math.max(created + 1, this.#clock.now()), JSON.stringify(reportSchema.parse(report)), ...args).changes === 1,
        };
    }
    researchReports() {
        return this.#db
            .prepare(`SELECT r.*, l.id AS toolId,l.decision AS state FROM research r LEFT JOIN lookupReviews l ON l.draft=r.id
                 WHERE l.decision='active' OR r.id IN (SELECT id FROM research ORDER BY created DESC,id DESC LIMIT 20)
                 ORDER BY r.created DESC, r.id DESC`)
            .all()
            .map((row) => this.#researchView(row));
    }

    #researchView(row: Record<string, unknown>) {
        const report = reportSchema.parse(JSON.parse(String(row.report)));
        const toolId = row.toolId == null ? null : Number(row.toolId);
        return {
            id: Number(row.id),
            topic: String(row.topic),
            created: Number(row.created),
            ...report,
            revision: reference(
                String(row.topic),
                String(row.created),
                String(row.report),
                String(row.source),
                String(row.requester),
                String(toolId),
            ),
            validation: checkLookup(report) ?? null,
            toolId,
            state: (row.state ?? "pending") as "active" | "rejected" | "pending" | "revoked",
        };
    }

    decideLookup(id: number, revision: string, action: LookupAction) {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.#db
                .prepare("SELECT r.*,l.id AS toolId,l.decision AS state FROM research r LEFT JOIN lookupReviews l ON l.draft=r.id WHERE r.id=?")
                .get(id);
            const view = row && this.#researchView(row);
            if (
                !view ||
                view.revision !== revision ||
                view.decision !== "candidate" ||
                (action === "revoke" ? view.state !== "active" : view.state !== "pending" && view.state !== "revoked") ||
                (action === "approve" && !view.validation?.ready)
            ) {
                this.#db.exec("ROLLBACK");
                return false;
            }
            this.#db
                .prepare("INSERT OR REPLACE INTO lookupReviews(draft,decision) VALUES(?,?)")
                .run(id, action === "approve" ? "active" : action === "revoke" ? "revoked" : "rejected");
            this.#db.exec("COMMIT");
            return true;
        } catch (error) {
            this.#db.exec("ROLLBACK");
            throw error;
        }
    }

    activeLookups() {
        return this.#db
            .prepare("SELECT l.id, r.topic FROM lookupReviews l JOIN research r ON r.id=l.draft WHERE l.decision='active'")
            .all()
            .map((row) => ({ id: Number(row.id), topic: String(row.topic) }));
    }
    lookupReport(toolId: number) {
        const row = this.#db
            .prepare("SELECT r.report FROM lookupReviews l JOIN research r ON r.id=l.draft WHERE l.id=? AND l.decision='active'")
            .get(toolId);
        return row && reportSchema.parse(JSON.parse(String(row.report)));
    }
    forgetResearchSource(channel: string, id: string) {
        this.sessions.forget(reference(channel, id));
        this.#db.prepare("DELETE FROM research WHERE source=?").run(reference(channel, id));
    }
    forgetResearchAccount(account: string) {
        this.sessions.forgetOwner(reference(account));
        this.#db.prepare("DELETE FROM research WHERE requester=?").run(reference(account));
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
