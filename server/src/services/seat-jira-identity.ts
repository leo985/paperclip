import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, issues, type Db } from "@paperclipai/db";

export function jiraBaseUrl(url: string) {
  return new URL(url).href.replace(/\/+$/, "");
}

function issueJiraSource(key: string) {
  return sql<string | null>`case when ${issues.originId} ~ '^https?://' and right(${issues.originId}, ${key.length + 1}) = ${":" + key}
    then rtrim(left(${issues.originId}, ${-(key.length + 1)}), '/') end`;
}

export function jiraIssueSourceMatches(key: string, source: string | null) {
  // Historical issues with no recorded Jira source still fence the Jira key.
  return source ? sql`coalesce(${issueJiraSource(key)} = ${source}, true)` : undefined;
}

function jiraReservation(companyId: string, key: string) {
  return and(eq(activityLog.companyId, companyId), eq(activityLog.action, "dsp7.jira.reserved"),
    eq(activityLog.entityType, "dsp7_jira_claim"), eq(activityLog.entityId, key));
}

export async function findJiraReservation(db: Db, companyId: string, key: string, source: string | null) {
  const recordedSource = sql`coalesce(${activityLog.details}->>'jiraBaseUrl', ${issueJiraSource(key)})`;
  const [claim] = await db.select({ details: activityLog.details }).from(activityLog)
    .leftJoin(issues, and(eq(issues.companyId, activityLog.companyId), sql`${issues.id}::text = ${activityLog.details}->>'taskId'`))
    .where(and(jiraReservation(companyId, key), source ? sql`coalesce(${recordedSource} = ${source}, true)` : undefined))
    .limit(1);
  return claim;
}

export async function findTaskJiraReservation(db: Db, companyId: string, key: string, taskId: string) {
  const [claim] = await db.select({ details: activityLog.details }).from(activityLog)
    .where(and(jiraReservation(companyId, key), sql`${activityLog.details}->>'taskId' = ${taskId}`)).limit(1);
  return claim;
}

// A first intake must still pass the configured status list. Only a previously
// started task on its original seat may continue after Jira moves to 处理中.
export async function canContinueJiraTask(
  db: Db,
  task: { companyId: string; seatId: string; taskId: string; key: string; source: string; request: string },
  readyStatuses: string[] | undefined,
  status: string,
) {
  if (status !== "处理中" || !readyStatuses?.includes("待受理") || readyStatuses.includes(status)) return false;
  const { companyId, seatId, taskId, key, source, request } = task;
  const claim = await findJiraReservation(db, companyId, key, jiraBaseUrl(source));
  if (claim?.details?.taskId !== taskId || claim.details.seatId !== seatId || claim.details.request !== request) {
    return false;
  }
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.agentId, seatId),
    isNotNull(heartbeatRuns.startedAt),
    or(eq(heartbeatRuns.nativeIssueId, taskId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${taskId}`,
      sql`${heartbeatRuns.contextSnapshot}->>'taskId' = ${taskId}`),
  )).limit(1);
  return Boolean(run);
}
