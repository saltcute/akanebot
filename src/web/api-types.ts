// What each route of the operator's API answers with. The page imports these as types only, so they're erased before it's served.

import type { TraceEvent } from "../lib/trace.ts";
import type { MemorySource, MemoryView } from "../memory/store.ts";
import type { Runtime, RuntimeStatus } from "../runtime.ts";

export type { TraceEvent } from "../lib/trace.ts";
export type { SpokenPart } from "../llm/speech.ts";
export type { Persona } from "../persona/schema.ts";
export type {
    BodySnapshot,
    ConversationDetail,
    ConversationMessage,
    ConversationSummary,
    PersonSummary,
    RuntimeStatus,
} from "../runtime.ts";
export type { ConfigView } from "./config-view.ts";

export type Named = { key: string; name: string };

export type StatusResponse = RuntimeStatus & { alerts: TraceEvent[] };
export type LearningReview = ReturnType<Runtime["learningReview"]>;
export type ResearchSession = ReturnType<Runtime["researchSessions"]>[number];
export type LearningWorker = Awaited<ReturnType<Runtime["learningWorker"]>>;
export type LearningAction = Parameters<Runtime["decideLearning"]>[0];

export type MemoryItem = MemoryView & { scopeName: string; shareable: boolean; subjectName: string | null; attributedToName: string | null };
export type MemoryDetail = MemoryItem & { sources: MemorySource[] };
export type MemoriesPage = { memories: MemoryItem[]; total: number; scopes: Named[] };

export type HistoryPage = ReturnType<Runtime["history"]>;
export type HistoryMessage = HistoryPage["messages"][number];

export type ImagesPage = ReturnType<Runtime["savedImagesPage"]>;
export type SavedImage = ImagesPage["images"][number];
export type ImageEdit = { description: string; useFor: string };

export type ActivityEvent = TraceEvent & { seq: number; channelName: string | undefined };
export type ActivityPage = { events: ActivityEvent[]; done: boolean; kinds: string[]; channels: Named[] };

export type PersonImpact = { key: string; displayName: string; memories: number; messages: number; images: number };
