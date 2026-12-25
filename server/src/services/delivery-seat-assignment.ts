import { seatCanAcceptWork, seatConcurrencyLimit } from "@paperclipai/shared";
import type { DeliveryStageRecord, DeliveryTemplateDefinition } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { agents, deliveryConnections, type Db } from "@paperclipai/db";
import { conflict, HttpError } from "../errors.js";
import { secretService } from "./secrets.js";
import { seatOwnerId } from "../routes/dsp7-seat-owners.js";
import { resolveHarnessRoute } from "./harness-execution-routing.js";

type Seat = typeof agents.$inferSelect;
export interface DeliveryJiraAssignment { account: string; displayName: string; origin: string }
// Only errors from the upstream lookup qualify for retaining an existing seat.
export class JiraAssigneeReadError extends HttpError {
  constructor(readonly origin: string, status: number, message: string, upstreamStatus?: number) {
    super(status, message, { upstreamStatus });
  }
}
/** Fetch current Jira identities, never infer an account from a display name. */
export async function readDeliveryJiraAssignments(db: Db, companyId: string, projectId: string, keys: string[], timeoutMs = 15000): Promise<Map<string, DeliveryJiraAssignment>> {
  const result = new Map<string, DeliveryJiraAssignment>();
  if (!keys.length) return result;
  if (keys.length > 1000 || keys.some(key => !/^[A-Z][A-Z0-9_]*-\d+$/.test(key))) throw conflict("工单查询范围无效");
  const {origin, token} = await deliveryJiraCredentials(db, companyId, projectId);
  const unique=[...new Set(keys)];
  for (let offset=0;offset<unique.length;offset+=50) {
    const batch = unique.slice(offset, offset + 50);
    const single = batch.length === 1;
    // Renewals validate one known issue. Read its resource directly to avoid
    // treating a missing search-index hit as a change of assignee.
    const url = new URL(single ? '/rest/api/2/issue/' + batch[0] : '/rest/api/2/search', origin);
    url.searchParams.set('fields', 'assignee');
    if (!single) {
      url.searchParams.set('jql', 'key in (' + batch.map(key => '"' + key + '"').join(',') + ') ORDER BY key ASC');
      url.searchParams.set('maxResults', '50');
      url.searchParams.set('startAt', '0');
    }
    let reply: Response;
    try {
      reply = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new JiraAssigneeReadError(origin, 503, "暂时无法连接 Jira 核验经办人，请重试");
    }
    if ([408, 429].includes(reply.status) || reply.status >= 500)
      throw new JiraAssigneeReadError(origin, 503, "Jira 经办人查询暂时不可用，请重试", reply.status);
    if (!reply.ok) throw new JiraAssigneeReadError(origin, 409, "读取 Jira 经办人失败，请核对项目连接与权限", reply.status);
    const incomplete = () => new JiraAssigneeReadError(origin, 503, "Jira 工单经办人未完整返回，请重试", reply.status);
    let data;
    try {
      data = await reply.json();
    } catch {
      throw new JiraAssigneeReadError(origin, 503, "Jira 经办人查询响应无法读取，请重试", reply.status);
    }
    const rows = single ? [data] : data?.issues;
    if (!Array.isArray(rows) || rows.length !== batch.length ||
        (!single && (data.startAt !== 0 || data.total !== batch.length))) throw incomplete();
    const remaining = new Set(batch);
    for (const row of rows) {
      if (!remaining.delete(row?.key) || !row?.fields || !Object.hasOwn(row.fields, 'assignee')) throw incomplete();
      const assignee = row.fields.assignee;
      const account = assignee?.name || assignee?.accountId;
      if (assignee !== null && (typeof account !== 'string' || !account.trim())) throw incomplete();
      result.set(row.key, { account: account ?? '', displayName: assignee?.displayName ?? '', origin });
    }
  }
  return result;
}
export async function deliveryJiraCredentials(db: Db, companyId: string, projectId: string) {
  const [connection] = await db.select().from(deliveryConnections).where(and(eq(deliveryConnections.companyId,companyId),eq(deliveryConnections.projectId,projectId)));
  if (!connection) throw conflict("请先配置项目 Jira 来源");
  let baseUrl=connection.jiraBaseUrl, secretId=connection.jiraSecretId;
  if (!secretId && connection.jiraAgentId) {
    const [legacy]=await db.select().from(agents).where(and(eq(agents.companyId,companyId),eq(agents.id,connection.jiraAgentId)));
    const rule=legacy?.adapterConfig.dsp7JiraDispatch as {projectId?:string;jiraBaseUrl?:string;jiraSecretId?:string}|undefined;
    if (rule?.projectId===projectId) {baseUrl=rule.jiraBaseUrl??null;secretId=rule.jiraSecretId??null;}
  }
  if (!baseUrl || !secretId) throw conflict("项目 Jira 来源尚未配置完整");
  const origin=new URL(baseUrl).origin;
  if (!(process.env.PAPERCLIP_JIRA_ALLOWED_ORIGINS??"http://jira.fingard.com:6001").split(",").map(v=>v.trim()).includes(origin)) throw conflict("Jira 来源地址不受信任");
  const token=await secretService(db).resolveSecretValue(companyId,secretId,"latest");
  return {origin,token};
}
// Only the published project template can authorize routing independently of the Jira login.
export function deliverySeatGroup(
  template: DeliveryTemplateDefinition | undefined,
  node: Pick<DeliveryStageRecord, "stage" | "requirementsReview" | "reviewWorkKeys" | "intent">,
) {
  const policy = template?.stages[node.stage];
  if (!policy) return undefined;
  if (node.requirementsReview) return policy.requirementsReviewByRole && policy.requirementsReviewSeatId
    ? [policy.requirementsReviewSeatId] : undefined;
  return node.reviewWorkKeys?.length || node.intent?.endsWith("-review") ? policy.reviewSeatIds : policy.workSeatIds;
}

export function seatHasDispatchError(seat: Seat) {
  const presence = seat.adapterConfig.dsp7SeatPresence as {state?: string;modelError?:string} | undefined;
  return !!presence?.modelError || presence?.state === "config_error" || presence?.state === "error";
}

export function leastLoadedSeat(candidates: Seat[], planned: Map<string, number>) {
  let selected: Seat | undefined;
  let bestLoad = Infinity;
  let bestRank = Infinity;
  const now = Date.now();
  for (const seat of candidates) {
    const presence = seat.adapterConfig.dsp7SeatPresence as {
      state?: string; acceptingWork?: boolean; lastSeenAt?: string; activeRuns?: unknown[]; activeTaskId?: string;
    } | undefined;
    if (seatHasDispatchError(seat)) continue;
    const online = !!presence?.lastSeenAt && now - Date.parse(presence.lastSeenAt) <= 90000 &&
      seatCanAcceptWork(presence);
    const active = presence?.activeRuns?.length || (presence?.activeTaskId || presence?.state === "busy" ? 1 : 0);
    const load = active + (planned.get(seat.id) ?? 0);
    // Prefer available slots. A saturated or offline group may still queue work.
    const rank = !online ? 2 : load >= seatConcurrencyLimit(seat) ? 1 : 0;
    if (rank < bestRank || (rank === bestRank && load < bestLoad)) {
      selected = seat;
      bestRank = rank;
      bestLoad = load;
    }
  }
  return selected;
}

export function deliverySeatMatchesAssignee(seat: Seat, projectId:string, assignment:DeliveryJiraAssignment | JiraAssigneeReadError, group?: string[]) {
  const rule=seat.adapterConfig.dsp7JiraDispatch as {projectId?:string;jiraBaseUrl?:string;jiraAssignee?:string;enabled?:boolean;intakePaused?:boolean}|undefined;
  let origin:string;try{origin=new URL(rule?.jiraBaseUrl??'').origin;}catch{return false;}
  const authorized = group ? group.includes(seat.id) :
    assignment instanceof JiraAssigneeReadError || rule?.jiraAssignee === assignment.account;
  return authorized && !!rule?.jiraAssignee && seat.adapterConfig.dsp7Transport==='outbound' && !!seatOwnerId(seat.adapterConfig.dsp7Seat as Record<string,unknown>) && !['paused','terminated','pending_approval'].includes(seat.status) && rule?.enabled===true && !rule.intakePaused && rule.projectId===projectId && origin===assignment.origin;
}
export function chooseDeliverySeat(candidates: Seat[], selected:string|undefined, key:string) {
  if(selected){if(!candidates.some(s=>s.id===selected))throw conflict(key+" 所选席位不属于当前 Jira 经办人或不具备执行能力");return selected;}
  if(candidates.length===1)return candidates[0].id;
  throw conflict(candidates.length ? key+" 的经办人有多个可用席位，请选择其中一个" : key+" 的 Jira 经办人未配置具备所需能力的席位，请先配置");
}
export function deliverySeatCandidates(seats:Seat[],projectId:string,assignment:DeliveryJiraAssignment,kind:'analysis'|'development'|'qa',role:string,group?:string[]) {
  const eligible = group ? group.flatMap(id => seats.find(seat => seat.id === id) ?? []) : seats;
  return eligible.filter(seat=>{
    if((seat.adapterConfig.dsp7SeatPresence as {modelError?:string}|undefined)?.modelError || !deliverySeatMatchesAssignee(seat,projectId,assignment,group))return false;
    try{return !!resolveHarnessRoute(seat,{runId:seat.id,taskId:seat.id,kind,required:true})?.capability.roles.some(value=>value===role);}catch{return false;}
  });
}
