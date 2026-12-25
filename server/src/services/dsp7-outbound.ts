import { randomUUID } from "node:crypto";
import type { AdapterExecutionContext, AdapterExecutionResult, AdapterSkillContext, AdapterSkillSnapshot } from "../adapters/types.js";
import { renderPaperclipWakePrompt, selectPaperclipTaskMarkdown } from "@paperclipai/adapter-utils/server-utils";

// Only live native adapter invocations can be claimed. No transport token or
// model credential is persisted. A server restart fences the old invocation.
interface Job {
  ctx: AdapterExecutionContext; packet: Record<string,unknown>; lease: string|null;
  lastSeen: number; sequence: number; dispatching: boolean; receipts: Promise<void>;
  resolve: (result: AdapterExecutionResult)=>void;
}
const jobs=new Map<string,Job>();
export function outboundJob(runId:string) { return jobs.get(runId); }
export function pendingOutbound(agentId:string) { return [...jobs.values()].find(j=>j.ctx.agent.id===agentId&&!j.lease&&!j.dispatching); }
export async function claimOutbound(job:Job) {
  if(job.lease||job.dispatching)throw new Error("运行已领取，不自动重新派发");
  job.dispatching=true;
  try {
    if(job.ctx.signal?.aborted)throw new Error("运行已取消");
    await job.ctx.onCancellationReady?.();
    job.ctx.onDispatch?.();
    job.lease=randomUUID();job.lastSeen=Date.now();
    return {...job.packet,lease:job.lease,authToken:job.ctx.authToken??null};
  } finally { job.dispatching=false; }
}
export async function receiveOutbound(job:Job,input:{sequence:number;stream?:"stdout"|"stderr";chunk?:string;result?:AdapterExecutionResult}) {
  const receipt = job.receipts.then(async () => {
    job.lastSeen=Date.now();
    if(input.sequence<=job.sequence)return;
    if(input.sequence!==job.sequence+1)throw new Error("回执序号不连续");
    if(input.chunk)await job.ctx.onLog(input.stream??"stdout",input.chunk);
    job.sequence=input.sequence;
    if(input.result)job.resolve(input.result);
  });
  job.receipts=receipt.catch(()=>{});
  await receipt;
}
export async function executeOutbound(ctx:AdapterExecutionContext):Promise<AdapterExecutionResult> {
  const reason=String(ctx.context.wakeReason??ctx.context.reason??(ctx.context.paperclipWake as Record<string,unknown>|undefined)?.reason??"");
  // User messages go through the Harness decision relay, never another model.
  const analysis=reason.startsWith("智研需求分析授权启动；")&&typeof ctx.context.analysisExecutionId==="string";
  const delivery=reason.startsWith("智研条目交付授权启动；")&&typeof ctx.context.deliveryWorkflowId==="string";
  if(!analysis&&!delivery&&!reason.startsWith("本地研发人员主动启动交互会话；"))return {exitCode:1,signal:null,timedOut:false,errorCode:"dsp7_local_start_required",errorMessage:"本次未启动本机运行器：缺少经过核验的本机启动请求。页面消息由接入桥续传，不能视为执行成功。",resultJson:{dsp7_no_model_invocation:true}};
  if(!ctx.authToken)throw new Error("本机执行缺少运行期凭证");
  const taskId=String(ctx.context.issueId??ctx.context.taskId??"");
  if(!/^[a-f0-9-]{36}$/.test(taskId))throw new Error("本机执行需要已登记的任务");
  const packet={...(ctx.agent.adapterType==="deepseek_seat"?{runtimeKind:"deepseek"}:{}),runId:ctx.runId,agentId:ctx.agent.id,companyId:ctx.agent.companyId,taskId,reason,executionKind:delivery?"delivery":analysis?"analysis":"development",deliveryKind:delivery?ctx.context.deliveryKind:undefined,prompt:[renderPaperclipWakePrompt(ctx.context.paperclipWake),selectPaperclipTaskMarkdown(ctx.context),analysis?"按固定的分析 Harness 原生流程执行；不得伪造真实评审或正式发布。":"按已登记的 Harness 流程执行。先 inspect、claim；不得绕过 Jira 审批与领域完成核验。"].filter(Boolean).join("\n\n")};
  const modelError = (ctx.config.dsp7SeatPresence as {modelError?:string}|undefined)?.modelError;
  if (modelError) return {exitCode:1,signal:null,timedOut:false,errorCode:"seat_model_unavailable",errorMessage:modelError,resultJson:{dsp7_no_model_invocation:true}};
  await ctx.onCancellationReady?.();
  if(ctx.signal?.aborted)throw new Error("运行已取消");
  await ctx.onMeta?.({adapterType:ctx.agent.adapterType??"claude_local",command:"本机主动连接",commandNotes:["等待席位领取任务，领取时确定执行模型。"]});
  const outcome=await new Promise<AdapterExecutionResult>(resolve=>{
    const job:Job={ctx,packet,lease:null,lastSeen:Date.now(),sequence:0,dispatching:false,receipts:Promise.resolve(),resolve};jobs.set(ctx.runId,job);
    const timer=setInterval(()=>{
      const cancelled=ctx.signal?.aborted;
      // No blind replacement after connectivity loss. Local worker must stop
      // when the lease status cannot be renewed, before a human can retry.
      if(cancelled||Date.now()-job.lastSeen>(job.lease?90000:150000))job.resolve({exitCode:1,signal:null,timedOut:!cancelled,errorCode:"dsp7_local_connection_lost",errorMessage:cancelled?"运行已取消；本机将在下一次租约检查时停止，请核对停止状态":"本机连接丢失，保留状态；核对本机停止后才能重试",resultJson:{localStopRequiresVerification:true}});
    },1000);timer.unref();
    const settle=job.resolve;job.resolve=r=>{clearInterval(timer);settle(r);};
  });
  jobs.delete(ctx.runId);return outcome;
}

export async function outboundSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return {
    adapterType: ctx.adapterType,
    supported: false,
    mode: "unsupported",
    desiredSkills: [],
    entries: [],
    warnings: ["此席位的技能由本机 Harness 管理。"],
  };
}
