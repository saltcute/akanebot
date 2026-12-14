// A worker can request one of these events. It cannot choose a recipient or write chat text.
export const checkpoints = ["method_found", "prototype_ready", "need_scope", "need_example", "need_approach"] as const;
export type Checkpoint = (typeof checkpoints)[number];
