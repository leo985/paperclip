import { modelForBridge, readModel } from "../services/seat-model.js";
import { seatOccupancy } from "../services/seat-concurrency.js";
import { assertDeliveryRun, stageKind } from "../services/delivery-workflows.js";
import { assertAnalysisRun } from "../services/analysis-executions.js";
import { seatRunControl } from "../services/seat-run-control.js";
import { acceptSeatUsageCheckpoint } from "../services/seat-usage-checkpoints.js";
import { acceptSeatFinalUsage } from "../services/seat-final-usage.js";
import { heartbeatService } from "../services/heartbeat.js";
import { seatPermitService } from "../services/seat-execution-permits.js";
import { isSeatManager, requireSeatOwner, seatOwnerId } from "./dsp7-seat-owners.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { seatExecutionPermits, activityLog, agentApiKeys, agents, companies, environments, heartbeatRuns, companyMemberships, instanceUserRoles, type Db } from "@paperclipai/db";
import { z } from "zod";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { accessService } from "../services/access.js";
import { badRequest, conflict, forbidden } from "../errors.js";
import { claimOutbound, outboundJob, pendingOutbound, receiveOutbound } from "../services/dsp7-outbound.js";
const uuid=z.string().uuid();
const machine=z.object({seat_id:uuid,machine_id:uuid,machine_fingerprint:z.string().regex(/^[a-f0-9]{64}$/)});
const localPath=z.string().regex(/^(?:\/|[A-Za-z]:[\\/])/).max(2048).refine(s=>!/[\r\n\0]/.test(s));
const runtimeKind = z.enum(["claude", "deepseek"]);
const claudeProfile = z.object({harnessRoot:localPath,bridgeRoot:localPath,claudeCommand:localPath,settingsFile:localPath.nullable(),name:z.string().trim().min(1).max(100)}).strict();
const deepseekProfile = claudeProfile.omit({claudeCommand:true,settingsFile:true}).extend({
 runtimeKind:z.literal("deepseek"), sdkPython:localPath,
}).strict();
export const quickProfileSchema = z.union([claudeProfile, deepseekProfile]);
const resultSchema=z.object({exitCode:z.number().int().nullable(),signal:z.string().max(50).nullable(),timedOut:z.boolean(),summary:z.string().max(10000).optional(),errorMessage:z.string().max(2000).optional(),usage:z.object({inputTokens:z.number().int().nonnegative(),outputTokens:z.number().int().nonnegative(),cachedInputTokens:z.number().int().nonnegative().optional()}).optional(),model:z.string().max(100).optional(),usageBasis:z.literal("per_run").optional(),billingType:z.literal("unknown").optional(),costUsd:z.null().optional(),sessionId:uuid.optional()}).strict();
function claimToken(secret: string, invitationId: string, agentId: string) {
 return "pcp_" + createHmac("sha256", secret).update(invitationId + ":" + agentId).digest("hex");
}
export function dsp7QuickSeatRoutes(db:Db) {
 const router=Router();const access=accessService(db);
 // A bearer invitation can reveal its target organization without consuming it.
 // This lets a computer preserve existing identities before choosing a profile.
 router.post("/dsp7-quick-enroll/inspect",async(req,res)=>{
  const parsed=z.object({invitationId:uuid,token:z.string().regex(/^[a-f0-9]{64}$/),existingSeatId:uuid.optional()}).strict().safeParse(req.body);
  if(!parsed.success)throw badRequest("邀请格式无效");
  const [invite]=await db.select().from(activityLog).where(and(eq(activityLog.entityType,"dsp7_quick_enrollment"),eq(activityLog.entityId,parsed.data.invitationId),eq(activityLog.action,"dsp7.quick.invited"))).limit(1);
  const data=invite?.details;
  if(!invite||!data||data.tokenHash!==createHash("sha256").update(parsed.data.token).digest("hex")||Date.parse(String(data.expiresAt))<=Date.now())throw forbidden("邀请无效或过期，请从网页重新生成");
  const [company]=await db.select({name:companies.name}).from(companies).where(eq(companies.id,invite.companyId));
  if(!company)throw forbidden("邀请所属组织已不可用");
  const existingSeatId = parsed.data.existingSeatId;
  if (existingSeatId) {
   if (data.independent === true) {
    const [claim] = await db.select({ agentId: activityLog.agentId }).from(activityLog).where(and(
      eq(activityLog.companyId, invite.companyId), eq(activityLog.entityId, parsed.data.invitationId),
      eq(activityLog.action, "dsp7.quick.completed"),
    ));
    if (claim?.agentId !== existingSeatId) throw conflict("独立接入码仅能恢复本次创建的席位，请使用新版安装器");
   }
   const [agent] = await db.select().from(agents).where(and(eq(agents.companyId,invite.companyId),eq(agents.id,existingSeatId)));
   const seat = agent?.adapterConfig.dsp7Seat as Record<string,unknown> | undefined;
   if (!agent || !seat || seatOwnerId(seat) !== data.userId ||
       (agent.adapterType === "deepseek_seat") !== (data.runtimeKind === "deepseek")) {
    throw conflict("已有席位与邀请指定的负责人或运行器不同，请管理员核对原席位");
   }
  }
  res.setHeader("Cache-Control","no-store");res.json({companyId:invite.companyId,companyName:company.name,...(data.name ? {seatName:data.name} : {}),...(data.independent === true ? {independent:true} : {}),...(existingSeatId ? {reusableSeatId:existingSeatId} : {}),...(data.runtimeKind === "deepseek" ? {runtimeKind:"deepseek"} : {})});
 });
 router.get("/companies/:companyId/seat-run-control/:runId",async(req,res)=>{
  assertBoard(req);const companyId=String(req.params.companyId);assertCompanyAccess(req,companyId);
  if(!uuid.safeParse(req.params.runId).success)throw badRequest("运行编号无效");
  res.setHeader("Cache-Control","no-store");res.json(await seatRunControl(db,companyId,String(req.params.runId)));
 });
 async function own(req:Request, control = false) {
  const parsed=machine.safeParse(req.body);
  if(!parsed.success)throw badRequest("本机身份无效");
  if(req.actor.type!=="agent"||req.actor.source!=="agent_key"||(req.actor.keyScope&&req.actor.keyScope.kind!=="standard")||req.actor.agentId!==String(req.params.id))throw forbidden("需要本机独立凭证");
  assertCompanyAccess(req,req.actor.companyId!);
  const[agent]=await db.select().from(agents).where(and(eq(agents.id,String(req.params.id)),eq(agents.companyId,req.actor.companyId!)));
  const seat=agent?.adapterConfig.dsp7Seat as Record<string,unknown>|undefined;
  if(!agent||agent.adapterConfig.dsp7Transport!=="outbound"||!seat||seat.machineId!==parsed.data.machine_id||seat.machineFingerprint!==parsed.data.machine_fingerprint||parsed.data.seat_id!==agent.id||!control&&["paused","terminated","pending_approval"].includes(agent.status))throw forbidden("席位不可用或本机身份不一致");
  return agent;
 }
 router.post("/companies/:companyId/dsp7-quick-enrollments",async(req,res)=>{
  assertBoard(req);const companyId=String(req.params.companyId);assertCompanyAccess(req,companyId);
  if(!req.actor.userId)throw forbidden("请使用本人网站账号登录");
  if(!isSeatManager(req,companyId))throw forbidden("请管理员指定负责人并生成电脑接入命令");
  const decision=await access.decide({actor:req.actor,action:"agents:create",resource:{type:"company",companyId}});
  if(!decision.allowed)throw forbidden("组织尚未授权此账号创建执行席位，请管理员授予 agents:create 权限");
  const[company]=await db.select().from(companies).where(eq(companies.id,companyId));
  if(!company||company.requireBoardApprovalForNewAgents)throw conflict("组织要求新智能体审批，请管理员先按组织规则完成审批接入");
  const parsed=z.object({requestId:uuid,name:z.string().trim().min(1).max(100),ownerUserId:z.string().trim().min(1).max(200),runtimeKind:runtimeKind.default("claude"),independent:z.literal(true).optional()}).strict().safeParse(req.body);if(!parsed.success)throw badRequest("请填写席位名称并选择负责人");
  await requireSeatOwner(db,companyId,parsed.data.ownerUserId);
  const token=randomBytes(32).toString("hex"),invitationId=parsed.data.requestId,expiresAt=new Date(Date.now()+15*60000).toISOString();
  await db.transaction(async tx=>{
   await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${companyId+":quick-enroll:"+req.actor.userId},0))`);
   const[existing]=await tx.select().from(activityLog).where(and(eq(activityLog.entityId,invitationId),eq(activityLog.action,"dsp7.quick.invited")));if(existing)throw conflict("邀请请求已提交；请重新生成命令，旧邀请不能重复签发");
   await tx.insert(activityLog).values({companyId,actorType:"user",actorId:req.actor.userId!,action:"dsp7.quick.invited",entityType:"dsp7_quick_enrollment",entityId:invitationId,details:{...(parsed.data.independent ? {independent:true} : {}),runtimeKind:parsed.data.runtimeKind,name:parsed.data.name,userId:parsed.data.ownerUserId,invitedByUserId:req.actor.userId,tokenHash:createHash("sha256").update(token).digest("hex"),expiresAt,instanceAdmin:req.actor.isInstanceAdmin===true}});
  });
  res.setHeader("Cache-Control","no-store");res.status(201).json({invitationId,token,expiresAt});
 });
 router.post("/dsp7-quick-enroll",async(req,res)=>{
  const parsed=z.object({invitationId:uuid,token:z.string().regex(/^[a-f0-9]{64}$/),independent:z.literal(true).optional(),machine_id:uuid,machine_fingerprint:machine.shape.machine_fingerprint,profile:quickProfileSchema,recoverySecret:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict().safeParse(req.body);if(!parsed.success)throw badRequest("本机接入信息无效");const body=parsed.data;
  const result=await db.transaction(async tx=>{
   const[invite]=await tx.select().from(activityLog).where(and(eq(activityLog.entityType,"dsp7_quick_enrollment"),eq(activityLog.entityId,body.invitationId),eq(activityLog.action,"dsp7.quick.invited"))).limit(1);const data=invite?.details;
   if(!invite||!data||data.tokenHash!==createHash("sha256").update(body.token).digest("hex"))throw forbidden("邀请无效或过期，请从网页重新生成");
   await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${invite.companyId+":quick-enroll"},0))`);
   const[used]=await tx.select().from(activityLog).where(and(eq(activityLog.entityId,body.invitationId),eq(activityLog.action,"dsp7.quick.completed")));if (used) {
    if (!body.recoverySecret || !used.agentId || used.details?.machineId !== body.machine_id) throw conflict("邀请已消费，请复用本机原始接入记录");
    const [agent] = await tx.select().from(agents).where(and(eq(agents.id,used.agentId),eq(agents.companyId,invite.companyId))).for("update");
    const seat = agent?.adapterConfig.dsp7Seat as Record<string,unknown> | undefined;
    if (!agent || !seat || seat.machineId !== body.machine_id || seat.machineFingerprint !== body.machine_fingerprint ||
        seatOwnerId(seat) !== data.userId || ["paused","terminated","pending_approval"].includes(agent.status)) throw conflict("原接入身份已失效");
    await requireSeatOwner(tx as unknown as Db,invite.companyId,String(data.userId));
    const token = claimToken(body.recoverySecret,body.invitationId,agent.id);
    const [key] = await tx.select({id:agentApiKeys.id}).from(agentApiKeys).where(and(eq(agentApiKeys.companyId,agent.companyId),
      eq(agentApiKeys.agentId,agent.id),eq(agentApiKeys.keyHash,createHash("sha256").update(token).digest("hex")),isNull(agentApiKeys.revokedAt)));
    if (!key) throw forbidden("本机接入恢复凭据无效或已撤销");
    return {agentId:agent.id,companyId:agent.companyId,token,environmentId:agent.defaultEnvironmentId,intakeUserIds:[String(data.userId)],name:agent.name};
   }
   if (Date.parse(String(data.expiresAt)) <= Date.now()) throw forbidden("邀请已过期，请重新签发");
   const userId=String(data.invitedByUserId??data.userId);
   await requireSeatOwner(tx as unknown as Db,invite.companyId,String(data.userId));
   const [admin]=await tx.select().from(instanceUserRoles).where(and(eq(instanceUserRoles.userId,userId),eq(instanceUserRoles.role,"instance_admin")));
   const memberships=await tx.select().from(companyMemberships).where(and(eq(companyMemberships.companyId,invite.companyId),eq(companyMemberships.principalType,"user"),eq(companyMemberships.principalId,userId),eq(companyMemberships.status,"active")));
   if(!admin&&!memberships.some(m=>["owner","admin"].includes(m.membershipRole??"")))throw forbidden("签发邀请的管理员已失去管理权限，请重新生成接入命令");
   const currentPermission=await accessService(tx as unknown as Db).decide({actor:{type:"board",source:"session",userId,isInstanceAdmin:!!admin,companyIds:memberships.map(m=>m.companyId),memberships},action:"agents:create",resource:{type:"company",companyId:invite.companyId}});
   if(!currentPermission.allowed)throw forbidden("创建执行席位的授权已失效，请管理员核对");
   const[company]=await tx.select().from(companies).where(eq(companies.id,invite.companyId));if(!company||company.requireBoardApprovalForNewAgents)throw conflict("组织审批规则已变化，请管理员核对");
   const[environment]=await tx.select().from(environments).where(and(eq(environments.driver,"local"),eq(environments.status,"active")));if(!environment)throw conflict("服务器缺少可用控制环境，请管理员检查");
   const deepseek = "runtimeKind" in body.profile && body.profile.runtimeKind === "deepseek";
   if ((deepseek ? "deepseek" : "claude") !== (data.runtimeKind ?? "claude")) throw conflict("本机运行器与管理员邀请不一致，请使用当前安装器");
   const peers = await tx.select().from(agents).where(eq(agents.companyId, invite.companyId));
   if ((data.independent === true) !== !!body.independent) throw conflict("接入方式与邀请不一致，请使用新版安装器");
   if (body.independent && !body.recoverySecret) throw conflict("独立席位需要支持恢复登记的安装器");
   const duplicate = peers.some(peer => {
     const seat = peer.adapterConfig.dsp7Seat as Record<string, unknown> | undefined;
     if (seat?.machineFingerprint !== body.machine_fingerprint) return false;
     if (seat.machineId === body.machine_id) throw conflict("设备上的席位身份已存在，请重新接入");
     if (body.independent && seat.name === data.name) throw conflict("此电脑已有同名席位，请使用其他名称");
     return !body.independent && (peer.adapterType === "deepseek_seat") === deepseek;
   });
   if (duplicate) throw conflict("此电脑已有相同运行器的席位，请使用原席位");
   const[agent]=await tx.insert(agents).values({companyId:invite.companyId,name:String(data.name),role:"engineer",adapterType:deepseek?"deepseek_seat":"claude_local",defaultEnvironmentId:environment.id,adapterConfig:{...(deepseek?{dsp7RuntimeKind:"deepseek"}:{engine:"cli",command:"claude"}),dsp7Transport:"outbound",dsp7WebJiraIntake:true,dsp7Seat:{machineId:body.machine_id,machineFingerprint:body.machine_fingerprint,name:String(data.name),ownerUserId:String(data.userId),intakeUserIds:[String(data.userId)]}},runtimeConfig:{heartbeat:{intervalEnabled:false,wakeOnDemand:true,maxConcurrentRuns:1}}}).returning();
   const token=body.recoverySecret ? claimToken(body.recoverySecret,body.invitationId,agent.id) : "pcp_"+randomBytes(32).toString("hex");await tx.insert(agentApiKeys).values({companyId:agent.companyId,agentId:agent.id,name:"DSP7 outbound personal seat",responsibleUserId:String(data.userId),keyHash:createHash("sha256").update(token).digest("hex"),scopeConfig:null});
   await tx.insert(activityLog).values({companyId:agent.companyId,actorType:"system",actorId:"quick-seat-enrollment",agentId:agent.id,action:"dsp7.quick.completed",entityType:"dsp7_quick_enrollment",entityId:body.invitationId,details:{agentId:agent.id,machineId:body.machine_id,ownerUserId:data.userId,profile:body.profile}});
   return {agentId:agent.id,companyId:agent.companyId,token,environmentId:environment.id,intakeUserIds:[String(data.userId)],name:agent.name};
  });res.setHeader("Cache-Control","no-store");res.status(201).json(result);
 });
 router.post("/agents/:id/dsp7-outbound-poll",async(req,res)=>{
  const agent=await own(req);const job=pendingOutbound(agent.id);res.setHeader("Cache-Control","no-store");
  if(!job){res.json({job:null});return;}
  const runtime=agent.adapterConfig.dsp7SeatRuntime as {revision?:number}|undefined;
  if(!runtime||req.body.revision!==runtime.revision)throw conflict("登记版本已变化，不能领取运行");
  const[run]=await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id,job.ctx.runId),eq(heartbeatRuns.companyId,agent.companyId),eq(heartbeatRuns.agentId,agent.id),eq(heartbeatRuns.status,"running")));
  if(!run){res.json({job:null});return;}
  const analysis=job.packet.executionKind==="analysis";
  const delivery=job.packet.executionKind==="delivery";
  const deliveryScope=delivery?await assertDeliveryRun(db,agent.companyId,agent.id,run.id,"initial"):null;
  if(delivery&&(req.body.permitProtocol!==1||req.body.supervisionProtocol!==2))throw conflict("条目执行需要新版监督协议");
  if(analysis){if(req.body.permitProtocol!==1||req.body.supervisionProtocol!==2)throw conflict("分析运行需要新版许可监督协议");await assertAnalysisRun(db,agent.companyId,agent.id,run.id);}
  const capacity = await seatOccupancy(db, agent, [], String(job.packet.taskId));
  if (capacity.occupied >= capacity.limit) { res.json({job:null}); return; }
  if(agent.adapterType==="deepseek_seat" && (req.body.runtimeKind!=="deepseek" || req.body.permitProtocol!==1 || req.body.supervisionProtocol!==2)) throw conflict("DeepSeek 席位需要支持执行许可的 DeepSeek 客户端");
  const settings = await readModel(db,agent);
  let seatModel;
  try {
    seatModel = await modelForBridge(db,agent,req.body.modelProtocol,settings);
    if (!seatModel && req.body.requiresSeatModel === true) throw conflict("模型未配置");
  } catch {
    const message = settings.mode === "local" ? "模型未配置，请在设备与诊断中保存执行模型"
      : req.body.modelProtocol !== 1 ? "请更新接入桥以使用独立模型" : "模型凭据或运行器不可用，请重新配置执行模型";
    if (!job.lease && !job.dispatching) job.resolve({exitCode:1,signal:null,timedOut:false,
      errorCode:"seat_model_unavailable",errorMessage:message,resultJson:{dsp7_no_model_invocation:true}});
    throw conflict(message);
  }
  const packet=await claimOutbound(job);
  if(req.body.permitProtocol===1){
   try {
    const permit=await seatPermitService(db).issue({companyId:agent.companyId,agentId:agent.id,runId:run.id,machineId:String(req.body.machine_id),lease:packet.lease},{kind:deliveryScope?stageKind(deliveryScope.stage.stage, deliveryScope.stage.requirementsReview):analysis?"analysis":"development",supervisionProtocol:req.body.supervisionProtocol===2?2:1});
    Object.assign(packet,{permit,executionRoute:permit.executionRoute});
   } catch(error) {
    job.resolve({exitCode:1,signal:null,timedOut:false,errorCode:"seat_permit_denied",errorMessage:"执行许可未获准；未启动本机模型，请核对任务、预算和旧进程停止回执"});
    throw error;
   }
  }
  const claim = {companyId:agent.companyId,actorType:"agent",actorId:agent.id,agentId:agent.id,action:"dsp7.outbound.claimed",entityType:"heartbeat_run",entityId:run.id,details:{machineId:req.body.machine_id,revision:runtime.revision,modelSource:settings.mode,modelRevision:settings.revision,...(seatModel ? {requestedModel:seatModel.model,effort:seatModel.effort} : {})}};
  if (req.body.permitProtocol === 1) {
   await db.insert(activityLog).values(claim);
  } else {
   // Serialize legacy handoff with restart, which uses the absence of a
   // persisted claim or permit to recognize runs that never left the server.
   const handedOff = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${agent.id + ":seat-commands"}, 0))`);
    const [running] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
     eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, agent.companyId),
     eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.status, "running"),
    )).for("update");
    if (!running) return false;
    await tx.insert(activityLog).values(claim);
    return true;
   });
   if (!handedOff) { res.json({job:null}); return; }
  }
  res.json({job:seatModel ? {...packet,seatModel} : packet});
 });
 router.post("/agents/:id/dsp7-outbound-runs/:runId",async(req,res)=>{
  const agent=await own(req,true);const parsed=z.object({lease:uuid,permitProtocol:z.literal(1).optional(),sequence:z.number().int().nonnegative(),stream:z.enum(["stdout","stderr"]).optional(),chunk:z.string().max(65536).optional(),result:resultSchema.optional()}).safeParse(req.body);if(!parsed.success)throw badRequest("执行回执无效");
  const runId=String(req.params.runId);const job=outboundJob(runId);
  const[run]=await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id,runId),eq(heartbeatRuns.agentId,agent.id),eq(heartbeatRuns.companyId,agent.companyId)));
  if(!job||!run||job.ctx.agent.id!==agent.id||job.lease!==parsed.data.lease||run.status!=="running"||job.ctx.signal?.aborted){res.json({alive:false,status:run?.status??"unavailable"});return;}
  const [persistedPermit]=await db.select({id:seatExecutionPermits.id}).from(seatExecutionPermits).where(and(eq(seatExecutionPermits.runId,runId),eq(seatExecutionPermits.companyId,agent.companyId)));
  if(parsed.data.permitProtocol===1||persistedPermit){
   const decision=await seatPermitService(db).renew({companyId:agent.companyId,agentId:agent.id,runId,machineId:String(req.body.machine_id),lease:parsed.data.lease});
   if(!decision.alive){res.json(decision);return;}
   await receiveOutbound(job,parsed.data);res.json({...decision,sequence:job.sequence});return;
  }
  await receiveOutbound(job,parsed.data);res.json({alive:true,sequence:job.sequence});
 });
 router.post("/agents/:id/dsp7-outbound-runs/:runId/usage-checkpoint",async(req,res)=>{
  const agent=await own(req,true);
  const parsed=z.object({lease:uuid,sequence:z.number().int().min(1).max(2147483647),model:z.string().min(1).max(100),observedAt:z.string().datetime({offset:true}),usage:z.object({inputTokens:z.number().int().min(0).max(2147483647),outputTokens:z.number().int().min(0).max(2147483647),cachedInputTokens:z.number().int().min(0).max(2147483647).optional()}).strict()}).safeParse(req.body);
  if(!parsed.success)throw badRequest("累计用量回执无效");
  const receipt=await acceptSeatUsageCheckpoint(db,{companyId:agent.companyId,agentId:agent.id,runId:String(req.params.runId),machineId:String(req.body.machine_id),lease:parsed.data.lease},parsed.data,{cancelWorkForScope:heartbeatService(db).cancelBudgetScopeWork});
  res.setHeader("Cache-Control","no-store");res.json(receipt);
 });
 router.post("/agents/:id/dsp7-outbound-runs/:runId/usage-final",async(req,res)=>{
  const agent=await own(req,true);
  const parsed=z.object({lease:uuid,model:z.string().min(1).max(100),usage:z.object({inputTokens:z.number().int().min(0).max(2147483647),outputTokens:z.number().int().min(0).max(2147483647),cachedInputTokens:z.number().int().min(0).max(2147483647).optional()}).strict()}).safeParse(req.body);
  if(!parsed.success)throw badRequest("最终用量回执无效");
  const receipt=await acceptSeatFinalUsage(db,{companyId:agent.companyId,agentId:agent.id,runId:String(req.params.runId),machineId:String(req.body.machine_id),lease:parsed.data.lease},parsed.data,{cancelWorkForScope:heartbeatService(db).cancelBudgetScopeWork});
  res.setHeader("Cache-Control","no-store");res.json(receipt);
 });
 router.post("/agents/:id/dsp7-outbound-runs/:runId/stopped",async(req,res)=>{
  const agent=await own(req,true);
  const parsed=z.object({lease:uuid,exitObserved:z.literal(true),treeProof:z.union([
   z.object({protocolVersion:z.literal(1),runId:uuid,isolation:z.enum(["posix-sessions","windows-job","not-started"]),firstObservedAt:z.string().datetime({offset:true}),observedAt:z.string().datetime({offset:true}),observations:z.number().int().min(2).max(1000),remaining:z.literal(0)}).strict(),
   z.object({protocolVersion:z.literal(1),runId:uuid,isolation:z.literal("windows-restart"),bootedAt:z.string().datetime({offset:true}),observedAt:z.string().datetime({offset:true})}).strict(),
   z.object({protocolVersion:z.literal(1),runId:uuid,isolation:z.literal("windows-job-supervisor-exit"),supervisorPid:z.number().int().min(5).max(4294967295),wrapperPid:z.number().int().min(5).max(4294967295),claudePid:z.number().int().min(5).max(4294967295),supervisorStartedAt:z.string().datetime({offset:true}),firstObservedAt:z.string().datetime({offset:true}),observedAt:z.string().datetime({offset:true})}).strict(),
  ]).optional()}).safeParse(req.body);
  if(!parsed.success)throw badRequest("进程退出回执无效");
  const receipt=await seatPermitService(db).observeExit({companyId:agent.companyId,agentId:agent.id,runId:String(req.params.runId),machineId:String(req.body.machine_id),lease:parsed.data.lease},parsed.data.treeProof);
  res.setHeader("Cache-Control","no-store");res.json(receipt);
 });
 return router;
}
