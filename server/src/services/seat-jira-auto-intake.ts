import { and, desc, eq, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { activityLog, agents, heartbeatRuns, issues, projects, type Db } from "@paperclipai/db";
import { HARNESS_REPOSITORY_MANAGEMENT_CAPABILITY } from "@paperclipai/shared";
import { HttpError, conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { issueService } from "./issues.js";
import { secretService } from "./secrets.js";
import { assertDeliveryCodingAdmission } from "./delivery-admission.js";
import { deliveryActiveIssueIdentity } from "./delivery-entry-scope.js";
import { findJiraReservation, canContinueJiraTask, jiraBaseUrl, jiraIssueSourceMatches } from "./seat-jira-identity.js";

type Seat = typeof agents.$inferSelect;
type Rule = {
  enabled: boolean; autoIntake?: boolean; intakePaused?: boolean; revision: number;
  ownerUserId: string; projectId: string; jiraProjectKey: string; jiraBaseUrl: string;
  jiraAssignee: string; jiraSecretId?: string; readyStatuses: string[]; issueTypes: string[];
};
type Ticket = {key: string; fields: {assignee?: {name?: string; accountId?: string}; status?: {name?: string; statusCategory?: {key?: string}}; issuetype?: {name?: string}}};
const ruleOf = (seat: Seat) => seat.adapterConfig.dsp7JiraDispatch as Rule | undefined;
const inactive = ["paused", "terminated", "pending_approval"];
export function jiraIntakeDeferred(message: string) {
  return conflict(message, { code: "jira_intake_deferred" });
}

export async function assertUniqueAutoIntake(db: Db, seat: Seat, rule: Pick<Rule,"jiraBaseUrl"|"jiraProjectKey"|"jiraAssignee">) {
  const peers = await db.select({config: agents.adapterConfig}).from(agents).where(and(
    eq(agents.companyId, seat.companyId), ne(agents.id, seat.id),
    sql`${agents.adapterConfig}->'dsp7JiraDispatch' @> '{"enabled":true,"autoIntake":true}'::jsonb`,
  ));
  if (peers.some(({config}) => {
    const other = config.dsp7JiraDispatch as Rule;
    return jiraBaseUrl(other.jiraBaseUrl) === jiraBaseUrl(rule.jiraBaseUrl) && other.jiraProjectKey === rule.jiraProjectKey && other.jiraAssignee === rule.jiraAssignee;
  })) throw conflict("该 Jira 项目和经办人已绑定其他自动接单席位");
}

export function matchesAutoIntake(rule: Rule, ticket: Ticket) {
  const f = ticket?.fields;
  return typeof ticket?.key === "string" && /^[A-Z][A-Z0-9_]*-\d+$/.test(ticket.key) && ticket.key.startsWith(rule.jiraProjectKey + "-") &&
    [f?.assignee?.name, f?.assignee?.accountId].includes(rule.jiraAssignee) &&
    !!f?.status?.statusCategory?.key && f.status.statusCategory.key !== "done" &&
    !!f.status.name && rule.readyStatuses.includes(f.status.name) &&
    !!f.issuetype?.name && rule.issueTypes.includes(f.issuetype.name);
}

async function jiraReader(db: Db, seat: Seat, rule: Rule) {
  const url = new URL(rule.jiraBaseUrl);
  if (!(process.env.PAPERCLIP_JIRA_ALLOWED_ORIGINS ?? "http://jira.fingard.com:6001").split(",").map(v => v.trim()).includes(url.origin) || url.username || url.password) throw conflict("Jira 来源地址未获允许");
  const token = await secretService(db).resolveSecretValue(seat.companyId, rule.jiraSecretId!, "latest", {
    accessContext: {consumerType:"agent", consumerId:seat.id, configPath:"dsp7JiraDispatch.jiraSecretId", responsibleUserId:rule.ownerUserId, actorType:"system", actorId:"jira-auto-intake"},
  });
  return async (path: string) => {
    try {
      const response = await fetch(jiraBaseUrl(rule.jiraBaseUrl) + "/rest/api/2/" + path, {headers:{Authorization:"Bearer " + token, Accept:"application/json"}, redirect:"error", signal:AbortSignal.timeout(10000)});
      if (response.status === 404 && path.startsWith("issue/")) throw jiraIntakeDeferred("Jira 工单暂时不可见，已保留接单申请");
      if (!response.ok) throw new HttpError(503, "自动接单读取 Jira 失败（HTTP " + response.status + "）");
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "暂时无法读取 Jira，请稍后重试");
    }
  };
}

type JiraReader = Awaited<ReturnType<typeof jiraReader>>;

async function verifyJiraTicket(read: JiraReader, rule: Rule, key: string, canContinue?: (status: string) => Promise<boolean>) {
  const ticket = await read("issue/" + encodeURIComponent(key) + "?fields=assignee,status,issuetype") as Ticket;
  const continuing = await canContinue?.(ticket?.fields?.status?.name ?? "");
  if (ticket?.key !== key || !matchesAutoIntake(continuing ? { ...rule, readyStatuses: ["处理中"] } : rule, ticket)) throw jiraIntakeDeferred("工单经办人、类型或状态已变化，不能自动开工");
}

export async function verifyAutoIntakeStart(db: Db, seat: Seat, key: string, taskId: string, request: string) {
  const rule = ruleOf(seat)!;
  await verifyJiraTicket(await jiraReader(db, seat, rule), rule, key, status =>
    canContinueJiraTask(db, {
      companyId: seat.companyId, seatId: seat.id, taskId, key, source: rule.jiraBaseUrl, request,
    }, rule.readyStatuses, status));
}

async function queueTicket(db: Db, seat: Seat, rule: Rule, key: string, read: JiraReader) {
  const source = jiraBaseUrl(rule.jiraBaseUrl);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${seat.companyId + ":dsp7:" + key},0))`);
    const [fresh] = await tx.select().from(agents).where(and(eq(agents.companyId, seat.companyId), eq(agents.id, seat.id))).for("update");
    const current = fresh && ruleOf(fresh);
    if (!current?.enabled || !current.autoIntake || current.intakePaused || current.revision !== rule.revision || inactive.includes(fresh.status)) return;
    const [project] = await tx.select({id:projects.id}).from(projects).where(and(eq(projects.companyId,seat.companyId),eq(projects.id,rule.projectId),isNull(projects.archivedAt)));
    if (!project) return;
    if (await findJiraReservation(tx as unknown as Db, seat.companyId, key, source)) return;
    const existing = await tx.select().from(issues).where(and(
      eq(issues.companyId, seat.companyId), jiraIssueSourceMatches(key, source),
      or(deliveryActiveIssueIdentity(key), sql`${issues.description} ~ ${"DSP7-PILOT:" + key + "([[:space:]]|$)"}`),
      sql`not (${issues.status} = 'cancelled' and exists (select 1 from ${activityLog}
        where ${activityLog.companyId} = ${issues.companyId} and ${activityLog.entityId} = ${issues.id}::text
          and ${activityLog.action} = 'dsp7.jira.auto-intake.superseded'))`,
    )).orderBy(issues.id).for("update");
    if (existing.length > 1) return;
    const prior = existing[0];
    let priorSeatId: string | null = null;
    if (prior) {
      const pending = prior.status === "backlog" || (prior.status === "blocked"
        && prior.unblockDescriptor?.action?.startsWith("请核对并解决接入失败原因"));
      if (!pending || prior.assigneeUserId || prior.assigneeAgentId || prior.startedAt || prior.checkoutRunId || prior.executionRunId || prior.executionLockedAt) return;
      const [authorization] = await tx.select().from(activityLog).where(and(eq(activityLog.companyId, seat.companyId),
        eq(activityLog.action, "dsp7.platform.dispatch.changed"), eq(activityLog.entityId, prior.id)))
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
      if (!authorization?.agentId || authorization.details?.state !== "authorized" || authorization.details.autoIntake !== true
        || authorization.details.jiraBaseUrl !== source || authorization.details.jiraAssignee === rule.jiraAssignee
        || !prior.description?.includes(`<!-- DSP7-JIRA-INTAKE ${authorization.details.request} -->`)) return;
      const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, seat.companyId),
        sql`${prior.id} in (${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`,
      )).limit(1);
      if (run) return;
      // A competing worker can hold a search page from before the Jira reassignment.
      await verifyJiraTicket(read, rule, key);
      priorSeatId = authorization.agentId;
      await tx.update(issues).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date(), unblockDescriptor: null })
        .where(eq(issues.id, prior.id));
    }
    await assertDeliveryCodingAdmission(tx as unknown as Db, seat.companyId, rule.projectId, key);
    const request = JSON.stringify({version:4, seat_id:seat.id, jira_key:key, project_id:rule.projectId, status_source:"seat_rule"});
    const task = await issueService(db).create(seat.companyId, {
      title:"Jira 接入申请 " + key, description:"按 Jira 工作受理人自动接单。\n\n<!-- DSP7-JIRA-INTAKE " + request + " -->",
      projectId:rule.projectId, createdByUserId:rule.ownerUserId, responsibleUserId:rule.ownerUserId, originId:source + ":" + key,
      status:"backlog", priority:"medium", assigneeAdapterOverrides:{useProjectWorkspace:false}, allowDuplicate:true,
    }, tx);
    await tx.insert(activityLog).values({companyId:seat.companyId, agentId:seat.id, actorType:"system", actorId:"jira-auto-intake",
      responsibleUserId:rule.ownerUserId, action:"dsp7.platform.dispatch.changed", entityType:"issue", entityId:task.id,
      details:{state:"authorized", request, ownerUserId:rule.ownerUserId, autoIntake:true, jiraAssignee:rule.jiraAssignee, jiraBaseUrl:source, ruleRevision:rule.revision}});
    if (prior && priorSeatId) {
      await tx.insert(activityLog).values({ companyId: seat.companyId, agentId: priorSeatId, actorType: "system",
        actorId: "jira-auto-intake", action: "dsp7.jira.auto-intake.superseded", entityType: "issue", entityId: prior.id,
        details: { jiraKey: key, jiraBaseUrl: source, replacementTaskId: task.id, replacementSeatId: seat.id } });
    }
  });
}

async function scanSeat(db: Db, seat: Seat, stopped: () => boolean) {
  const rule = ruleOf(seat)!;
  if (!rule.jiraSecretId || !rule.ownerUserId) return;
  const capabilities = (seat.adapterConfig.dsp7SeatPresence as {capabilities?:string[]})?.capabilities;
  if (!capabilities?.includes("platform-dispatch-v1") || !capabilities.includes(HARNESS_REPOSITORY_MANAGEMENT_CAPABILITY)) return;
  // Only a saved owner/admin grant can enroll a seat in background execution.
  const [grant] = await db.select({approved: sql<boolean>`(${activityLog.details} - 'revision' - 'intakePaused') = (${JSON.stringify(rule)}::jsonb - 'revision' - 'intakePaused')`})
    .from(activityLog).where(and(eq(activityLog.companyId,seat.companyId),eq(activityLog.entityId,seat.id),
      eq(activityLog.agentId,seat.id),eq(activityLog.actorType,"user"),eq(activityLog.action,"dsp7.jira.dispatch.configured")))
    .orderBy(desc(activityLog.createdAt),desc(activityLog.id)).limit(1);
  if (!grant?.approved) return;
  const read = await jiraReader(db, seat, rule);
  const quote = (v:string) => '"' + v.replaceAll("\\","\\\\").replaceAll('"','\\"') + '"';
  const jql = "project = " + quote(rule.jiraProjectKey) + " AND assignee = " + quote(rule.jiraAssignee) + " AND statusCategory != Done ORDER BY key ASC";
  for (let offset = 0; !stopped();) {
    const params = new URLSearchParams({jql, startAt:String(offset), maxResults:"50", fields:"assignee,status,issuetype"});
    const page = await read("search?" + params);
    if (!Array.isArray(page.issues) || page.startAt !== offset || !Number.isInteger(page.total)) throw new Error("Jira 分页结果无效");
    for (const ticket of page.issues as Ticket[]) {
      if (stopped()) return;
      if (!matchesAutoIntake(rule, ticket)) continue;
      try { await queueTicket(db, seat, rule, ticket.key, read); }
      catch (error) {
        if (!(error instanceof HttpError && error.status === 409)) throw error;
        logger.info({seatId:seat.id, jiraKey:ticket.key, reason:error.message}, "Jira auto intake deferred");
      }
    }
    offset += page.issues.length;
    if (offset >= page.total || !page.issues.length) return;
  }
}

export function createSeatJiraIntakeScheduler(db: Db) {
  let nextScan = 0;
  return async (stopped: () => boolean) => {
    if (Date.now() < nextScan) return;
    nextScan = Date.now() + 60_000;
    const seats = await db.select().from(agents).where(and(notInArray(agents.status,inactive),
      sql`${agents.adapterConfig}->'dsp7JiraDispatch' @> '{"enabled":true,"autoIntake":true}'::jsonb and coalesce(${agents.adapterConfig}->'dsp7JiraDispatch'->>'intakePaused','false') = 'false'`));
    for (const seat of seats) {
      if (stopped()) return;
      try { await scanSeat(db, seat, stopped); }
      catch (err) { logger.warn({seatId:seat.id, err}, "Jira auto intake scan failed"); }
    }
  };
}
