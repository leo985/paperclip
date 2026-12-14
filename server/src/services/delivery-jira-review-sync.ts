import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { deliveryFormalReviewRequest, matchesDeliveryWorkType, type DeliveryFormalReviewRequest, type DeliveryStageRecord } from "@paperclipai/shared";
import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { seatOwnerId } from "../routes/dsp7-seat-owners.js";
import { deliveryJiraCredentials } from "./delivery-seat-assignment.js";
import { secretService } from "./secrets.js";

const text = z.string().trim().min(1).max(150);
export const jiraReviewDetails = z.object({
  hours: z.number().finite().nonnegative().optional(), quality: text.optional(), round: text.optional(),
  attendees: z.array(text).max(50).optional(), reviewed: z.array(text).max(50).optional(),
}).strict();
type Details = z.infer<typeof jiraReviewDetails>;
type Field = { required?: boolean; hasDefaultValue?: boolean; name: string; allowedValues?: { id: string; value: string }[] };
type Transition = { id: string; to: {name: string}; fields?: Record<string, Field> };
interface Issue {
  key: string;
  fields: { parent?: { key: string }; issuetype: {name: string}; assignee?: {name: string}; status: {name: string};
    customfield_14608?: string; customfield_14610?: { name: string }; [key: string]: unknown };
  changelog?: { histories: { author: {name: string}; items: {field: string; toString: string}[] }[] };
}
type RequestJira = (path: string, body?: object) => Promise<unknown>;

export async function recordSeatReview(call: RequestJira, stage: DeliveryStageRecord, account: string,
    decision: "approve" | "reject", note: string, digest: string, details: Details) {
  const prefix = "/issue/" + encodeURIComponent(stage.jiraKey!);
  const result = decision === "approve" ? "通过" : "退回";
  const marker = `[Paperclip ${stage.taskId} ${digest}]`;
  const description = result + "\n" + note + "\n" + marker;
  const myself = await call("/myself") as {name: string; timeZone?: string};
  if (myself.name !== account) throw forbidden("席位 PAT 的 Jira 账号与绑定的评审人不一致");
  async function read() {
    const row = await call(prefix + "?expand=changelog") as Issue;
    if (row.key !== stage.jiraKey || !stage.parentKey || row.fields.parent?.key !== stage.parentKey ||
        row.fields.assignee?.name !== account || !matchesDeliveryWorkType(stage.stage, true, row.fields.issuetype.name))
      throw conflict("Jira 评审工单类型、父单或经办人已变化");
    return row;
  }
  let row = await read();
  async function transitions() {
    return (await call(prefix + "/transitions?expand=transitions.fields") as { transitions: Transition[] }).transitions;
  }
  const previous = stage.reworkHistory?.at(-1)?.previous.review;
  const previousMarker = previous && `[Paperclip ${stage.taskId} ${previous.digest}]`;
  const reopening = row.fields.status.name === "已完成" && previous?.decision === "reject" &&
    previous.digest !== digest && previousMarker && row.fields.customfield_14608?.endsWith("\n"+previousMarker);
  if (row.fields.status.name === "待受理" || reopening) {
    const start = (await transitions()).filter(t => t.to.name === "处理中");
    if (start.length !== 1) throw conflict("Jira 未返回唯一的开始处理动作");
    await call(prefix + "/transitions", {transition:{id:start[0].id}});
    row = await read();
  }
  if (row.fields.status.name === "处理中") {
    const finish = (await transitions()).filter(t => t.to.name === "已完成");
    if (finish.length !== 1) throw conflict("Jira 未返回唯一的评审完成动作");
    const meta = finish[0].fields ?? {};
    if (!meta.customfield_14608) throw conflict("Jira 评审动作缺少结果描述字段");
    const fields: Record<string, unknown> = {customfield_14608: description};
    const values: Record<string, unknown> = {customfield_14607:details.hours, customfield_14610:{name:account},
      customfield_14609:details.attendees?.map(name=>({name})), customfield_15017:details.reviewed?.map(name=>({name}))};
    if (meta.customfield_11227 && !row.fields.customfield_11227)
      values.customfield_11227 = new Intl.DateTimeFormat("en-CA",{timeZone:myself.timeZone ?? "UTC",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
    for (const [key, option] of [["customfield_14611",details.round],["customfield_15016",details.quality]] as const) {
      if (!option || !meta[key]) continue;
      const choice=meta[key].allowedValues?.find(v=>v.value===option);
      if (!choice) throw conflict(meta[key].name+" 可选值："+(meta[key].allowedValues??[]).map(v=>v.value).join("、"));
      values[key]={id:choice.id};
    }
    for (const [key, field] of Object.entries(meta)) {
      if (values[key] !== undefined) fields[key]=values[key];
      const current = row.fields[key];
      const empty = current == null || current === "" || (Array.isArray(current) && current.length === 0);
      if (field.required && !field.hasDefaultValue && fields[key] === undefined && empty)
        throw conflict("请填写 Jira 评审字段："+field.name);
    }
    await call(prefix + "/transitions",{transition:{id:finish[0].id},fields,
      update:{comment:[{add:{body:description}}]}});
    row=await read();
  }
  const lastClose=row.changelog?.histories.filter(h=>h.items.some(i=>i.field==="status" && i.toString==="已完成")).at(-1);
  const existing=row.fields.customfield_14608?.trim();
  const priorSigned = !stage.reworkHistory?.length && existing===result && row.fields.customfield_14610?.name===account;
  if (row.fields.status.name !== "已完成" || lastClose?.author.name !== account || (existing!==description && !priorSigned))
    throw conflict("Jira 已有结论与提交版本、评审人或结果不一致，请核对现有记录");
}

async function seatJiraClient(db: Db, companyId: string, projectId: string, stage: DeliveryStageRecord, userId: string, reviewerUserId = stage.reviewerUserId) {
  const [seat]=await db.select().from(agents).where(and(eq(agents.companyId,companyId),eq(agents.id,stage.seatId))).for("share");
  const rule=seat?.adapterConfig.dsp7JiraDispatch as {projectId?:string; jiraAssignee?:string; jiraSecretId?:string;
    ownerUserId?:string; jiraAccountOwnerUserId?:string; jiraBaseUrl?:string; jiraProjectKey?:string} | undefined;
  if (!seat || !userId || userId!==reviewerUserId || seatOwnerId(seat.adapterConfig.dsp7Seat as Record<string,unknown>)!==userId ||
      rule?.ownerUserId!==userId || (rule.jiraAccountOwnerUserId ?? rule.ownerUserId)!==userId || rule.projectId!==projectId || !rule.jiraAssignee || !rule.jiraSecretId ||
      !rule.jiraBaseUrl || !stage.jiraKey?.startsWith(rule.jiraProjectKey+"-")) throw forbidden("请由评审席位负责人使用本人绑定的项目 Jira PAT 提交");
  const url=new URL(rule.jiraBaseUrl);
  if (url.username || url.password || !(process.env.PAPERCLIP_JIRA_ALLOWED_ORIGINS??"http://jira.fingard.com:6001").split(",").map(v=>v.trim()).includes(url.origin))
    throw conflict("评审席位的 Jira 地址不受信任");
  const source = await deliveryJiraCredentials(db,companyId,projectId);
  if (source.origin !== url.origin) throw conflict("评审席位与项目的 Jira 来源不一致");
  const token=await secretService(db).resolveSecretValue(companyId,rule.jiraSecretId,"latest",{accessContext:{
    consumerType:"agent",consumerId:seat.id,configPath:"dsp7JiraDispatch.jiraSecretId",responsibleUserId:userId,actorType:"user",actorId:userId}});
  const call: RequestJira = async(path,body)=>{
    let response: Response;
    try {response=await fetch(url.origin+"/rest/api/2"+path,{method:body?"POST":"GET",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{Authorization:"Bearer "+token,Accept:"application/json","Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});}
    catch {throw conflict("Jira 连接中断，可重新提交以核对已写入的结论");}
    if (!response.ok) throw conflict("Jira 评审同步失败（HTTP "+response.status+"），请核对字段与席位权限");
    return response.status===204?null:await response.json();
  };
  return {call, account: rule.jiraAssignee, origin: url.origin};
}

type JiraPerson = {name?: string; displayName?: string; active?: boolean};
function personOptions(users: JiraPerson[]) {
  const people = new Map<string, string>();
  for (const user of users) {
    if (user?.name && user.active !== false) people.set(user.name, user.displayName || user.name);
  }
  return Array.from(people, ([account, label]) => ({account, label}));
}

export async function seatReviewOptions(db: Db, companyId: string, projectId: string, stage: DeliveryStageRecord, userId: string, query: string) {
  const {call, account} = await seatJiraClient(db, companyId, projectId, stage, userId);
  const myself = await call("/myself") as JiraPerson;
  if (myself.name !== account) throw forbidden("席位 PAT 的 Jira 账号与绑定的评审人不一致");
  if (query) {
    const result = await call("/user/picker?maxResults=20&query=" + encodeURIComponent(query)) as {users: JiraPerson[]};
    return {people: personOptions(result.users)};
  }
  const prefix = "/issue/" + encodeURIComponent(stage.jiraKey!);
  const row = await call(prefix + "?expand=editmeta") as Issue & {editmeta?: {fields?: Record<string, Field>}};
  if (row.key !== stage.jiraKey || row.fields.parent?.key !== stage.parentKey || row.fields.assignee?.name !== account ||
      !matchesDeliveryWorkType(stage.stage, true, row.fields.issuetype.name)) throw conflict("Jira 评审工单已变化");
  const completed = row.fields.status.name === "已完成" && !stage.reworkHistory?.length;
  const meta = {...row.editmeta?.fields};
  if (!completed && row.fields.status.name === "处理中") {
    const data = await call(prefix + "/transitions?expand=transitions.fields") as {transitions: Transition[]};
    Object.assign(meta, data.transitions.find(t => t.to.name === "已完成")?.fields);
  }
  const options = (key: string) => meta[key]?.allowedValues?.map(option => option.value) ?? [];
  const users = [myself, row.fields.reporter, row.fields.assignee, row.fields.customfield_14610,
    ...[row.fields.customfield_14609, row.fields.customfield_15017].flatMap(value => Array.isArray(value) ? value : [])];
  return {completed, quality: options("customfield_15016"), round: options("customfield_14611"), people: personOptions(users as JiraPerson[])};
}

export async function syncDeliveryJiraReview(db: Db, companyId: string, projectId: string, stage: DeliveryStageRecord,
    userId: string, decision: "approve" | "reject", note: string, digest: string, details: Details) {
  const {call, account, origin} = await seatJiraClient(db, companyId, projectId, stage, userId);
  await recordSeatReview(call, stage, account, decision, note, digest, details);
  return origin + "/browse/" + stage.jiraKey;
}

type FormalDecision = "approve" | "reject";
type FormalSubmission = { decision: FormalDecision; note: string } | { importExisting: true };
type JiraComment = { id: string; body: string; created: string; author?: { name?: string } };

export async function recordFormalDeliveryComment(
  call: RequestJira, stage: DeliveryStageRecord, account: string, request: DeliveryFormalReviewRequest,
  digest: string, submission: FormalSubmission,
) {
  const issuePath = "/issue/" + encodeURIComponent(stage.jiraKey!);
  const myself = await call("/myself") as JiraPerson;
  if (myself.name !== account) throw forbidden("请使用本人绑定的 Jira 账号进行正式审签");
  const issue = await call(issuePath + "?fields=parent,issuetype") as Issue;
  if (issue.key !== stage.jiraKey || !stage.parentKey || issue.fields.parent?.key !== stage.parentKey ||
      !matchesDeliveryWorkType(stage.stage, !!stage.reviewWorkKeys || !!stage.intent?.endsWith("-review"), issue.fields.issuetype.name))
    throw conflict("评审工单或父工单已变化，请刷新");
  const commentsPath = issuePath + "/comment";
  const invitation = await call(commentsPath + "/" + request.requestCommentId) as JiraComment;
  const openedAt = Date.parse(invitation.created);
  if (String(invitation.id) !== request.requestCommentId || !Number.isFinite(openedAt) ||
      typeof invitation.body !== "string" || !invitation.body.includes(request.artifactName) ||
      !invitation.body.includes(request.artifactSha256)) throw conflict("Jira 审签请求与当前产物版本不一致");

  const marker = `[Paperclip ${stage.taskId} ${digest} ${request.requestCommentId}]`;
  const version = `${request.artifactName} SHA-256 ${request.artifactSha256}`;
  const markerPrefix = "[Paperclip ";
  if ("note" in submission && submission.note.includes(markerPrefix)) {
    throw conflict("请移除评审说明中的 Paperclip 审签标记后重试");
  }
  const verdict = (c: JiraComment) => {
    if (c.author?.name !== account || String(c.id) === request.requestCommentId ||
        !/^\d{1,16}$/.test(String(c.id)) || !(Date.parse(c.created) >= openedAt) ||
        typeof c.body !== "string" || c.body.length > 4000 || !c.body.includes(version)) return null;
    // Native Jira verdicts have no marker. A Paperclip verdict belongs to one request only.
    const markerAt = c.body.indexOf(markerPrefix);
    if (markerAt !== -1 && c.body.slice(markerAt).trimEnd() !== marker) return null;
    const header = c.body.split(/(?:\r?\n|。)/, 1)[0].trim();
    if (/^(?:【P\d+ 评审通过】|(?:P\d+ )?评审通过[。！!：:]?)$/.test(header)) return "approve" as const;
    if (/^(?:【P\d+ 评审退回】|(?:P\d+ )?评审退回(?:修改)?[。！!：:]?)$/.test(header)) return "reject" as const;
    return null;
  };
  const commentBody = "decision" in submission
    ? `${submission.decision === "approve" ? "评审通过" : "评审退回"}\n${version}\n${submission.note}\n${marker}`
    : null;
  let existing: {comment: JiraComment; decision: FormalDecision} | undefined;
  let total: number | undefined;
  for (let startAt = 0; ; startAt += 100) {
    const page = await call(`${commentsPath}?startAt=${startAt}&maxResults=100`) as { startAt: number; total: number; comments: JiraComment[] };
    if (page.startAt !== startAt || !Number.isSafeInteger(page.total) || page.total < 0 ||
        (total !== undefined && total !== page.total) || !Array.isArray(page.comments) ||
        page.comments.length !== Math.min(100, Math.max(0, page.total - startAt)))
      throw conflict("Jira 评论未完整返回，请重试");
    total = page.total;
    for (const comment of page.comments) {
      const decision = verdict(comment);
      if (!decision) continue;
      if (existing) throw conflict("Jira 已有多条本轮评审结论，请核对有效记录");
      existing = {comment, decision};
    }
    if (startAt + 100 >= total) break;
  }
  if (existing) {
    if (commentBody && existing.comment.body !== commentBody) throw conflict("Jira 已有本轮评审结论，请使用同步已有结论");
    const note = "note" in submission ? submission.note : existing.comment.body;
    return {commentId: String(existing.comment.id), decision: existing.decision, note};
  }
  if (!commentBody || !("decision" in submission)) throw conflict("Jira 尚无指定评审人对本轮版本的正式结论");
  const created = await call(commentsPath, {body: commentBody}) as JiraComment;
  if (!/^\d{1,16}$/.test(String(created?.id))) throw conflict("Jira 评论提交结果未知，请重新同步核对");
  const confirmed = await call(commentsPath + "/" + created.id) as JiraComment;
  if (String(confirmed.id) !== String(created.id) || confirmed.body !== commentBody || verdict(confirmed) !== submission.decision)
    throw conflict("Jira 未回读到本人对当前版本的正式结论，请重新同步核对");
  return {commentId: String(confirmed.id), decision: submission.decision, note: submission.note};
}

export async function syncFormalDeliveryComment(
  db: Db, companyId: string, projectId: string, stage: DeliveryStageRecord, userId: string,
  request: DeliveryFormalReviewRequest, digest: string, submission: FormalSubmission,
) {
  const {call, account, origin} = await seatJiraClient(db, companyId, projectId, stage, userId, stage.ownerUserId);
  const result = await recordFormalDeliveryComment(call, stage, account, request, digest, submission);
  return {...result, reference: `${origin}/browse/${stage.jiraKey}?focusedCommentId=${result.commentId}`};
}

/** Scoped seat callbacks carry the completed review provenance alongside the original answer. */
export function deliveryQuestionReply(stage: DeliveryStageRecord) {
  const question = stage.question;
  const answer = question?.answer ?? null;
  if (!question || !answer) return answer;
  const request = deliveryFormalReviewRequest(stage, question.text);
  const signed = stage.formalReviewHistory?.find(review => review.digest === question.digest);
  if (!request || !signed || signed.reference !== answer || signed.by !== question.by || signed.by !== stage.ownerUserId || !URL.canParse(signed.reference)) return answer;
  const reference = new URL(signed.reference);
  const commentId = reference.searchParams.get("focusedCommentId");
  if (reference.pathname !== "/browse/" + stage.jiraKey || !commentId || !/^\d{1,16}$/.test(commentId)) return answer;
  return [
    answer,
    "Paperclip 正式审签回执",
    "签署身份：Paperclip 已核验审签结论对应本节点指定席位负责人，Jira 评论作者与其绑定账号匹配，且评论已回读。",
    "结论：" + (signed.decision === "approve" ? "通过" : "退回") + "。签署时间：" + signed.at,
    "送审评论 ID：" + request.requestCommentId + "。结论评论 ID：" + commentId,
    "评审产物：" + request.artifactName + " SHA-256 " + request.artifactSha256,
    "请按评论 ID 读取工单的单条 Jira 评论并核对本轮产物。在 Jira 账号相同时，使用这份由平台核验的签署归属区分送审和人工审批。若项目明确配置独立评审，仍按该要求核验。",
  ].join("\n");
}
