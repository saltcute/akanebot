import { z } from "zod";

export const recipeSchema = z.strictObject({
    tool: z.literal("scene_match"),
    crop: z.enum(["never", "black_borders", "always"]),
    minimum: z.number().int().min(85).max(100),
    margin: z.number().int().min(1).max(20),
});
export type Recipe = z.infer<typeof recipeSchema>;

export const proposalSchema = z.strictObject({
    recipe: recipeSchema,
    rationale: z.string().min(1).max(800),
});
export type Proposal = z.infer<typeof proposalSchema>;

export type Scene = { work: string; episode: number; seconds: number; similarity: number };

export function cropFor(recipe: Recipe, borders: boolean): boolean {
    return recipe.crop === "always" || (recipe.crop === "black_borders" && borders);
}

export function selectScene(recipe: Recipe, matches: readonly Scene[]): Scene | undefined {
    const [best, second] = [...matches].sort((a, b) => b.similarity - a.similarity);
    if (!best || best.similarity * 100 < recipe.minimum) return undefined;
    if (second && Math.round((best.similarity - second.similarity) * 10000) < recipe.margin * 100) return undefined;
    return best;
}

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

export const prompt = `Design a single recipe to identify anime scenes. Return JSON only. You have one reviewed tool, scene_match.
One request can use original pixels (never), always remove black borders (always), or remove them only if a local detector finds them (black_borders).
Removing borders can improve letterboxed frames but on dark scenes cropping can lose information. You have only one upload.
Choose a minimum similarity and a required lead over the runner-up, both in whole percentage points. Prefer abstention to false attribution.
Practice examples: a raw frame at 96% vs 84% is correct. A letterboxed 78% vs 70% becomes a correct 94% vs 82% after cropping.
A visually similar drawing at 88% vs 69% and a near-tie at 97% vs 95% are both unsafe to credit.
Explain your choices briefly. Do not use external tools or claim to have tested real images.`;
