import { and, eq, sql } from "drizzle-orm";
import { activityLog, issues, type Db } from "@paperclipai/db";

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
