import { DatabaseSync } from "node:sqlite";
import type { Clock } from "../lib/clock.ts";
import { type Correction, cropFor, type Proposal, proposalSchema, type Recipe, selectScene } from "./recipe.ts";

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

type Stored = Proposal & { id: number; active: boolean; created: number };

export class Catalog {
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
        `);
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

    // At most one automatic subscription job per UTC day, even across restarts or failed jobs.
    reservePractice() {
        return this.#db.prepare("INSERT OR IGNORE INTO practice VALUES(?)").run(Math.floor(this.#clock.now() / 86_400_000)).changes === 1;
    }
    close() {
        this.#db.close();
    }
}
