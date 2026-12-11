import { z } from "zod";

/** Where Claude is reached on Google Cloud's Vertex AI. Credentials are Google's own (application default credentials), never in config. */
export const vertexLocationShape = {
    /** The Google Cloud project. Without it, ANTHROPIC_VERTEX_PROJECT_ID, then the project the credentials belong to. */
    projectId: z.string().min(1).optional(),
    /** `global`, a multi-region like `us` or `eu`, or a region like `us-east5`. Without it, CLOUD_ML_REGION, then `global`. */
    region: z.string().min(1).optional(),
};

export const vertexConfigSchema = z.looseObject({ type: z.literal("vertex"), ...vertexLocationShape });

export type VertexLocation = { projectId?: string | undefined; region?: string | undefined };
