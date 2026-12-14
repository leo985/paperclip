import { z } from "zod";

const timestamp = z.string().datetime({ offset: true });
const processId = z.number().int().positive().max(0xffffffff);
const localRecord = z.object({
  status: z.enum(["running", "exited", "bootstrap_failed", "unknown"]),
  finishedAt: timestamp.optional(),
  disconnectedAt: timestamp.optional(),
  exitCode: z.number().int().nullable().optional(),
  pid: processId.optional(),
  wrapperPid: processId.optional(),
  supervisorPid: processId.optional(),
  stopReason: z.enum(["terminal_disconnected", "terminal_io_error", "interrupted_or_attach_timeout", "other"]).optional(),
}).strict();
export const runDiagnosticEvidenceSchema = z.object({
  session: localRecord.nullable(),
  summary: localRecord.nullable(),
  signals: z.array(z.enum(["terminal_agent_lost", "network_error", "permit_expired", "unverified_delivery"])).max(4),
  windowsEvents: z.enum(["queried", "unavailable", "not_windows"]),
  crashes: z.array(z.object({
    at: timestamp,
    eventId: z.union([z.literal(1000), z.literal(1001)]),
    application: z.enum(["conhost.exe", "windowsterminal.exe", "openconsole.exe", "claude.exe", "python.exe", "pythonw.exe", "winpty-agent.exe"]),
    module: z.string().regex(/^[\w.-]{1,100}$/).optional(),
    exception: z.string().regex(/^(0x)?[a-f0-9]{8}$/i).optional(),
    reportId: z.string().uuid().optional(),
    pid: processId.optional(),
  }).strict()).max(12),
}).strict();
export type RunDiagnosticEvidence = z.infer<typeof runDiagnosticEvidenceSchema>;
export interface SeatRunDiagnosis {
  id: string;
  runId: string;
  phase: "pending" | "analyzing" | "complete" | "unavailable" | "expired";
  note: string;
  collectedAt?: string;
  analysis?: {
    facts: Array<{ field: string; value: string }>;
    hypotheses: Array<{ explanation: string; evidence: Array<{ field: string; value: string }> }>;
    missing: string[];
    nextSteps: string[];
  };
  collection: "requested" | "offline" | "unsupported" | "machine_unverified";
  platform: {
    verifiedStop?: string | null;
    expiresAt?: string | null; revokedAt?: string | null; audit?: { at: string; checkFailure: string | null } | null;
    startedAt: string | null; finishedAt: string; status: string; errorCode: string | null;
    exitCode: number | null; renewedAt: string | null; exitObservedAt: string | null;
    logIndicators: string[]; stopReason: string | null; treeVerifiedAt: string | null; terminalAgentLost: boolean;
  };
  local?: RunDiagnosticEvidence;
}
