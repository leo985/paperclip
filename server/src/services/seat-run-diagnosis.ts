import { logIndicators, permitAudit, verifiedPermitStop } from "./seat-question-history.js";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { activityLog, seatRunDiagnoses as reports, agents, heartbeatRuns, seatExecutionPermits, type Db } from "@paperclipai/db";
import type { RunDiagnosticEvidence, SeatRunDiagnosis } from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { isSeatOnline } from "./seat-presentation.js";
import { analyzeFailedRun, modelFailureMessage } from "./seat-ai-doctor.js";
import { logger } from "../middleware/logger.js";

type Seat = typeof agents.$inferSelect;
const action = "dsp7.run.diagnosis.requested";
const lifetime = 5 * 60_000;
export const runDiagnosisCapability = "failed-run-diagnosis-v1";
type Details = SeatRunDiagnosis & { machineId: string | null; expiresAt: number };


function scope(seat: Seat) {
  return and(eq(reports.companyId, seat.companyId), eq(reports.agentId, seat.id));
}
function present(details: Details): SeatRunDiagnosis {
  const { machineId: _machine, expiresAt, ...report } = details;
  if ((report.phase === "pending" || report.phase === "analyzing") && Date.now() >= expiresAt) {
    return { ...report, phase: "expired", note: report.phase === "pending" ? "等待原电脑取证超时。可在席位恢复在线后重试。" : "分析超时，已保留取证结果。" };
  }
  return report;
}
async function latest(db: Db, seat: Seat, runId: string) {
  const [row] = await db.select({ details: reports.details }).from(reports)
    .where(and(scope(seat), eq(reports.runId, runId))).orderBy(desc(reports.createdAt), desc(reports.id)).limit(1);
  return row && present(row.details);
}
export async function getRunDiagnosis(db: Db, seat: Seat, runId: string) {
  return (await latest(db, seat, runId)) ?? null;
}

async function finish(db: Db, seat: Seat, details: Details) {
  let analysis: SeatRunDiagnosis["analysis"];
  let note: string;
  let phase: SeatRunDiagnosis["phase"];
  try {
    analysis = await analyzeFailedRun(db, details);
    note = "已完成本次运行分析。";
    phase = "complete";
  } catch (error) {
    note = modelFailureMessage(error);
    phase = "unavailable";
  }
  await db.update(reports).set({ details: { ...details, note, phase, analysis } })
    .where(and(scope(seat), eq(reports.id, details.id), sql`${reports.details}->>'phase' = 'analyzing'`));
}
function launchAnalysis(db: Db, seat: Seat, details: Details) {
  void finish(db, seat, details).catch(() => logger.warn({ runId: details.runId }, "Failed to persist run diagnosis"));
}

async function collectRunEvidence(db: Db, seat: Seat, runId: string): Promise<Details> {
  const [run] = await db.select({
    status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
    exitCode: heartbeatRuns.exitCode, errorCode: heartbeatRuns.errorCode,
    diagnosticText: sql<string>`right(coalesce(${heartbeatRuns.error}, ''), 4096) || E'\\n' || right(coalesce(${heartbeatRuns.stderrExcerpt}, ''), 8192)`,
    terminalAgentLost: sql<boolean>`coalesce(strpos(lower(${heartbeatRuns.stderrExcerpt}), 'lost connection to agent') > 0, false)`,
    expiresAt: seatExecutionPermits.expiresAt, revokedAt: seatExecutionPermits.revokedAt, stopReason: seatExecutionPermits.stopReason, machineId: seatExecutionPermits.machineId, renewedAt: seatExecutionPermits.renewedAt,
    exitObservedAt: seatExecutionPermits.processExitObservedAt, treeVerifiedAt: seatExecutionPermits.treeStopVerifiedAt,
  }).from(heartbeatRuns).leftJoin(seatExecutionPermits, and(eq(seatExecutionPermits.runId, heartbeatRuns.id),
    eq(seatExecutionPermits.companyId, seat.companyId), eq(seatExecutionPermits.agentId, seat.id)))
    .where(and(eq(heartbeatRuns.companyId, seat.companyId), eq(heartbeatRuns.agentId, seat.id), eq(heartbeatRuns.id, runId)));
  if (!run) throw notFound("找不到本席位的运行");
  if (!["failed", "timed_out", "interrupted"].includes(run.status) || !run.finishedAt) throw badRequest("仅支持已结束的失败运行");
  const registration = seat.adapterConfig.dsp7Seat as { machineId?: string };
  const presence = seat.adapterConfig.dsp7SeatPresence as { capabilities?: string[] } | undefined;
  const collection = !run.machineId || run.machineId !== registration.machineId ? "machine_unverified"
    : !presence?.capabilities?.includes(runDiagnosisCapability) ? "unsupported"
    : !isSeatOnline(presence) ? "offline" : "requested";
  const collect = collection === "requested";
  const audit = await permitAudit(db, seat.companyId, seat.id, runId);
  return {
    id: randomUUID(), runId, collection, machineId: run.machineId, expiresAt: Date.now() + lifetime,
    phase: collect ? "pending" : "analyzing",
    note: collect ? "已取得平台记录，等待原席位电脑回传本次运行证据。" : "正在根据已有平台记录分析。",
    platform: { audit, verifiedStop: verifiedPermitStop(run.stopReason, audit, run.revokedAt, run.exitObservedAt, run.treeVerifiedAt, run.finishedAt),
      expiresAt: run.expiresAt?.toISOString() ?? null, revokedAt: run.revokedAt?.toISOString() ?? null, status: run.status, startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt.toISOString(),
      exitCode: run.exitCode, errorCode: run.errorCode, renewedAt: run.renewedAt?.toISOString() ?? null,
      exitObservedAt: run.exitObservedAt?.toISOString() ?? null, treeVerifiedAt: run.treeVerifiedAt?.toISOString() ?? null,
      logIndicators: logIndicators(run.diagnosticText), stopReason: run.stopReason, terminalAgentLost: run.terminalAgentLost },
  };
}

export async function startRunDiagnosis(db: Db, seat: Seat, runId: string, userId: string, reuseEvidence = false) {
  const result = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"run-diagnosis:" + runId}, 0))`);
    const previous = await latest(tx as unknown as Db, seat, runId);
    if (previous && ["pending", "analyzing"].includes(previous.phase)) return { report: previous };
    if (reuseEvidence && !previous) throw notFound("找不到可复用的诊断记录");
    const details: Details = reuseEvidence && previous ? {
      id: randomUUID(), runId, machineId: null, expiresAt: Date.now() + lifetime,
      phase: "analyzing", note: "正在使用上次保存的证据分析。",
      platform: previous.platform, local: previous.local, collectedAt: previous.collectedAt,
      collection: previous.collection,
    } : await collectRunEvidence(tx as unknown as Db, seat, runId);
    await tx.insert(reports).values({ id: details.id, companyId: seat.companyId, agentId: seat.id, runId, details });
    await tx.insert(activityLog).values({ id: details.id, companyId: seat.companyId, agentId: seat.id, runId, entityId: runId,
      entityType: "heartbeat_run", action, actorId: userId, actorType: "user", details: { diagnosisId: details.id, ...(reuseEvidence && previous ? { evidenceFrom: previous.id } : {}) } });
    return { report: present(details), analyze: details.phase === "analyzing" ? details : undefined };
  });
  if (result.analyze) launchAnalysis(db, seat, result.analyze);
  return result.report;
}

export async function runDiagnosisOrder(db: Db, seat: Seat, machineId: string) {
  const [row] = await db.select({ details: reports.details }).from(reports).where(and(scope(seat),
    gt(reports.createdAt, new Date(Date.now() - lifetime)), sql`${reports.details}->>'phase' = 'pending'`,
    sql`${reports.details}->>'machineId' = ${machineId}`)).orderBy(asc(reports.createdAt)).limit(1);
  const d = row?.details;
  return d && d.expiresAt > Date.now() ? { id: d.id, runId: d.runId, finishedAt: d.platform.exitObservedAt ?? d.platform.treeVerifiedAt ?? d.platform.finishedAt } : undefined;
}

export async function receiveRunDiagnosis(db: Db, seat: Seat, machineId: string, id: string, runId: string, local: RunDiagnosticEvidence) {
  const [row] = await db.update(reports).set({ details: sql`${reports.details} || ${JSON.stringify({
    local, collectedAt: new Date().toISOString(), phase: "analyzing", note: "已收到本次运行的证据，正在分析。", expiresAt: Date.now() + lifetime,
  })}::jsonb` }).where(and(scope(seat), eq(reports.id, id), eq(reports.runId, runId),
    sql`${reports.details}->>'machineId' = ${machineId}`, sql`${reports.details}->>'phase' = 'pending'`,
    gt(reports.createdAt, new Date(Date.now() - lifetime)))).returning({ details: reports.details });
  if (row) launchAnalysis(db, seat, row.details);
}
