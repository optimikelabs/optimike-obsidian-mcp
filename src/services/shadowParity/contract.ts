export const shadowTools = new Set([
  "obsidian_read_note", "obsidian_get_frontmatter", "obsidian_note_links",
  "obsidian_list_notes", "obsidian_global_search", "bases_query",
  "operon_list_tasks", "operon_query_tasks", "operon_query_saved_filter", "operon_find_tasks",
]);

export type ShadowJob = {
  tool: string;
  args: Record<string, unknown>;
  live: unknown;
  deliveredAt?: number;
  sameVault?: boolean;
  // A separate copy read by the target, and when the target call started:
  // revision evidence then compares file digests on both sides.
  replicaRoot?: string;
  targetCalledAt?: number;
  cacheHistoryLost?: boolean;
  qualifiedIdentity?: import("./qualification.js").ReadIdentity;
  targetFingerprint?: string;
};

export type ShadowCategory =
  | "agreement" | "missing" | "extra" | "value" | "order" | "refusal" | "error";

export const revisionIssues = ["replica", "replica-revision", "delivery-time", "missing-path", "unsafe-path", "stat-error", "legacy"] as const;
export type RevisionIssue = typeof revisionIssues[number];

export type ShadowRecord = {
  at: string;
  targetFingerprint?: string;
  catalogFingerprint?: string;
  shapes?: [string, string];
  tool: string;
  argumentsHash: string | null;
  paths: string[];
  categories: ShadowCategory[];
  comparable?: false;
  sameRevision?: true;
  revisionIssue?: RevisionIssue;
  reason?: "budget" | "worker" | "payload" | "live-error" | "headless-error" | "cursor" | "unavailable" | "incomplete" | "sync" | "hybrid" | "scope" | "temporal" | "unknown-revision" | "headless-refusal" | "absentOnTarget" | "cache-unverified" | "snapshot-unverified" | "target-mismatch" | "target-incident" | "target-unavailable";
  replica: {
    lastRefreshAt: number | null;
    upstreamSync: "current" | "lagging" | "stalled" | "error" | "unknown";
    lagMsUpperBound: number | null;
  };
};

export const unknownReplica: ShadowRecord["replica"] = {
  lastRefreshAt: null,
  upstreamSync: "unknown",
  lagMsUpperBound: null,
};

export const maxPayloadBytes = 512 * 1024;

export const shadowStartupOrderError = "Shadow parity cannot start: the SQLite guard must load before other modules.";
export const shadowStartupOrderExitCode = 78;
