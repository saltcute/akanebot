import { z } from "zod";

/** Where models are reached on Google Cloud's Vertex AI. Credentials are Google's own (application default credentials), never in config. */
export const vertexLocationShape = {
    /** The Google Cloud project. Without it, ANTHROPIC_VERTEX_PROJECT_ID, then the project the credentials belong to. */
    projectId: z.string().min(1).optional(),
    /** `global`, a multi-region like `us` or `eu`, or a region like `us-east5`. Without it, CLOUD_ML_REGION, then `global`. */
    region: z.string().min(1).optional(),
};

/**
 * Claude models are named as Anthropic names them, like `claude-opus-5-5`, and use Anthropic's API.
 * Every other model is named with its publisher, like `google/gemini-3-pro` or `xai/grok-4`, and uses Vertex AI's
 * OpenAI-compatible chat completions, which these settings tune as they do for an `openai-compatible` backend.
 */
export const vertexConfigSchema = z.looseObject({
    type: z.literal("vertex"),
    ...vertexLocationShape,
    structured: z.enum(["json_schema", "json_object", "none"]).default("json_schema"),
    /** Off by default: Vertex AI folds every system message into the instructions, so one after the chat loses its place. */
    trailingSystem: z.boolean().default(false),
    vision: z.boolean().default(true),
});

export type VertexLocation = { projectId?: string | undefined; region?: string | undefined };

/** Whether a model goes to Anthropic's API on Vertex AI rather than the chat completions one. Only Claude is named without a publisher. */
export function isVertexClaude(model: string): boolean {
    return !model.includes("/");
}
