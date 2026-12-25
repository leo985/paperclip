export interface SeatRunControl {
  runId: string;
  mode: "legacy" | "observed_cost" | "not_applicable";
  stopStatus: "running" | "pending" | "verified" | "manually_confirmed";
  meteringStatus: "unknown" | "partial_observation" | "final_reported";
  modelSource?: "local" | "custom" | null;
  modelRevision?: number | null;
  requestedModel?: string | null;
  effort?: string | null;
  reportedModel?: string | null;
  tokens: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
  costStatus: "unpriced" | "reported";
  observedAt: string | null;
  route: { kind: string; repository: string; profile: string; commit: string } | null;
}
