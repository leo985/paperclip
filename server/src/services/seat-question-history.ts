import { and, desc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, managedSeatSamples, seatExecutionPermits, seatRunDiagnoses, type Db } from "@paperclipai/db";

// Only these categories may leave the instance. Command lines, URLs, tokens,
// model output, and raw error details never become part of the model request.
export function logIndicators(text: string): string[] {
  const markers: Array<[RegExp, string]> = [
    [/本机连接丢失|API 网络异常|ECONNRESET|ETIMEDOUT/i, "连接中断或网络超时"],
    [/执行许可到期|租约已结束/, "执行许可到期或已结束"],
    [/Failed to prepare managed checkout/i, "受管工作区准备失败"],
    [/authentication failed|invalid api key|unauthorized|HTTP 401/i, "认证失败"],
    [/permission denied|access denied|HTTP 403/i, "访问被拒绝"],
    [/out of memory|heap limit|内存不足/i, "内存不足"],
    [/rate limit|HTTP 429/i, "请求受限"],
    [/原生交付未核验/, "交付未核验"],
  ];
  return markers.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
}

// Audit details can contain paths, account names or raw upstream messages.
// Send a recognized category to the model, never the original free text.
export async function permitAudit(db: Db, companyId: string, seatId: string, runId: string) {
  const [event] = await db.select({
    at: activityLog.createdAt,
    failure: sql<string | null>`${activityLog.details}->>'checkFailure'`,
  }).from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.agentId, seatId),
    eq(activityLog.entityType, "heartbeat_run"), eq(activityLog.entityId, runId),
    eq(activityLog.action, "seat.permit.revoked"))).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  if (!event) return null;
  const jiraRead = /^(读取 Jira 经办人失败|暂时无法连接 Jira 核验经办人|Jira 经办人查询)/.test(event.failure ?? "");
  return { at: event.at.toISOString(), checkFailure: jiraRead ? "读取 Jira 经办人失败" : event.failure ? "执行条件核验失败，具体原因未分类" : null };
}

// A permit can also be revoked during cleanup after the process has already exited.
export function verifiedPermitStop(reason: string | null, audit: Awaited<ReturnType<typeof permitAudit>>,
  revokedAt: Date | null, observedAt: Date | null, treeAt: Date | null, finishedAt: Date | null) {
  const stopped = observedAt ?? treeAt;
  if (!audit || !revokedAt || !stopped || !finishedAt || stopped < revokedAt || finishedAt < revokedAt) return null;
  if (reason === "execution_configuration_changed" && audit.checkFailure === "读取 Jira 经办人失败")
    return "服务端读取 Jira 经办人失败后撤销了执行许可，随后确认进程停止。Jira 查询失败的底层原因未查明。";
  if (reason === "permit_expired") return "服务端记录执行许可到期并撤销许可，随后确认进程停止。缺少续约的原因仍需核实。";
  if (reason === "stop_requested") return "服务端收到停止请求并撤销许可，随后确认进程停止。操作人须以停止请求审计为准。";
  return null;
}

export async function seatQuestionHistory(db: Db, companyId: string, seatId: string, asOf: Date, question: string, selectedRunId?: string, historicalRun = false) {
  const r = heartbeatRuns;
  const permit = seatExecutionPermits;
  const explicitFailure = /上(?:一)?次失败|最近(?:一次)?失败|last failed/i.test(question);
  const [ended] = await db.select({
    runId: r.id, startedAt: r.startedAt, finishedAt: r.finishedAt, status: r.status,
    exitCode: r.exitCode, errorCode: r.errorCode,
    taskId: permit.taskId, expiresAt: permit.expiresAt, revokedAt: permit.revokedAt, treeVerifiedAt: permit.treeStopVerifiedAt,
    lastRenewedAt: permit.renewedAt, processExitObservedAt: permit.processExitObservedAt, stopReason: permit.stopReason,
    excerpt: sql<string>`right(coalesce(${r.error}, ''), 4096) || E'\\n' || right(coalesce(${r.stderrExcerpt}, ''), 8192)`,
  }).from(r).leftJoin(permit, and(eq(permit.runId, r.id), eq(permit.companyId, companyId), eq(permit.agentId, seatId)))
    .where(and(eq(r.companyId, companyId), eq(r.agentId, seatId),
    selectedRunId ? eq(r.id, selectedRunId) : undefined,
    inArray(r.status, explicitFailure ? ["failed", "timed_out", "interrupted"] : ["failed", "timed_out", "interrupted", "cancelled", "succeeded"]), lte(r.finishedAt, asOf)))
    .orderBy(desc(r.finishedAt), desc(r.id)).limit(1);
  const [report] = ended ? await db.select({details: seatRunDiagnoses.details}).from(seatRunDiagnoses)
    .where(and(eq(seatRunDiagnoses.companyId, companyId), eq(seatRunDiagnoses.agentId, seatId),
      eq(seatRunDiagnoses.runId, ended.runId), isNotNull(sql`${seatRunDiagnoses.details}->'local'`)))
    .orderBy(desc(seatRunDiagnoses.createdAt)).limit(1) : [];
  const audit = ended ? await permitAudit(db, companyId, seatId, ended.runId) : null;
  const run = ended ? {
    runId: ended.runId, taskId: ended.taskId, status: ended.status, startedAt: ended.startedAt, finishedAt: ended.finishedAt,
    exitCode: ended.exitCode, errorCode: ended.errorCode, stopReason: ended.stopReason, expiresAt: ended.expiresAt,
    revokedAt: ended.revokedAt, lastRenewedAt: ended.lastRenewedAt, processExitObservedAt: ended.processExitObservedAt,
    treeVerifiedAt: ended.treeVerifiedAt, audit,
    verifiedStop: verifiedPermitStop(ended.stopReason, audit, ended.revokedAt, ended.processExitObservedAt, ended.treeVerifiedAt, ended.finishedAt),
    indicators: logIndicators(ended.excerpt), terminalAgentLost: /lost connection to agent/i.test(ended.excerpt),
    local: report?.details.local ?? null,
  } : null;
  // A question about a run must not import later observations about the seat.
  const runQuestion = historicalRun || /任务|运行|退出|失败|工单|重跑|run|task|exit/i.test(question);
  const end = run?.processExitObservedAt ?? run?.treeVerifiedAt ?? run?.finishedAt;
  const until = runQuestion && end ? end : asOf;
  const since = runQuestion ? run?.startedAt : null;
  if (runQuestion && (!end || !since)) return { run, seatConnectivity: null };
  const s = managedSeatSamples;
  const intervals = db.select({resumeAt: s.at,
    lastSeenAt: sql<Date>`lag(${s.through}) over (order by ${s.at}, ${s.id})`.as("last_seen_at"),
  }).from(s).where(and(eq(s.companyId, companyId), eq(s.seatId, seatId), lte(s.at, asOf))).as("intervals");
  const [lastRecoveredGap] = await db.select({
    resumeAt: intervals.resumeAt, lastSeenAt: intervals.lastSeenAt,
    overlapSeconds: since ? sql<number>`extract(epoch from least(${intervals.resumeAt}, ${until.toISOString()}::timestamptz) - greatest(${intervals.lastSeenAt}, ${since.toISOString()}::timestamptz))::float8` : sql<null>`null`,
  }).from(intervals)
    .where(and(sql`${intervals.resumeAt} - ${intervals.lastSeenAt} >= interval '90 seconds'`,
      since ? sql`${intervals.resumeAt} > ${since.toISOString()} and ${intervals.lastSeenAt} < ${until.toISOString()}` : undefined))
    .orderBy(desc(intervals.resumeAt)).limit(1);
  const [lastHeartbeatFailure] = await db.select({
    recordedAt: activityLog.createdAt,
    failureAt: sql<string>`${activityLog.details} #>> '{step,result,failureAt}'`,
    stage: sql<string | null>`${activityLog.details} #>> '{step,result,stage}'`,
    httpStatus: sql<string | null>`${activityLog.details} #>> '{step,result,httpStatus}'`,
  }).from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.agentId, seatId),
    eq(activityLog.action, "dsp7.seat.ai_diagnosis"), lte(activityLog.createdAt, asOf),
    sql`${activityLog.details} #>> '{step,action}' = 'inspect_heartbeat'`,
    sql`(${activityLog.details} #>> '{step,result,failureAt}')::timestamptz <= ${until.toISOString()}`,
    since ? sql`(${activityLog.details} #>> '{step,result,failureAt}')::timestamptz >= ${since.toISOString()}` : undefined))
    .orderBy(desc(activityLog.createdAt)).limit(1);
  const heartbeat = {lastRecoveredGap: lastRecoveredGap ?? null, lastHeartbeatFailure: lastHeartbeatFailure ?? null};
  return { run, seatConnectivity: heartbeat };
}
