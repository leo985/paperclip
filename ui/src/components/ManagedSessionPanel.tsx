import { useContext, useEffect, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { managedMetadataSchemas, type ManagedContent, type ManagedSessionDetail } from "@paperclipai/shared";
import { managedInputLabel, isManagedDialogue } from "@/lib/managed-input-source";
import { managedSessionsApi } from "@/api/managed-sessions";
import { Button } from "@/components/ui/button";
import { SeatWaitingGuidance } from "./SeatWaitingGuidance";

import { TaskSessionSelection } from "./task-detail/TaskSessionSelection";
import { HarnessExecutionOverview, HarnessExecutionSummary } from "./HarnessExecutionOverview";

const labels:Record<string,string>={user:"输入（来源未记录）",assistant:"Claude 回复",tool_call:"工具调用",tool_result:"工具结果",terminal:"终端补充",attachment:"会话附件",control:"会话提示",compaction:"上下文压缩",started:"已开始",passed:"门禁通过",failed:"门禁未通过",observed:"已观察阶段",reopened:"已重开",skipped:"有依据跳过",executing:"Agent 执行中",waiting:"等待人工",unknown:"状态待确认",ended:"会话已结束",from_start:"从启动采集",known_gap:"存在缺口",backfilling:"结束后补传中",collecting:"采集中",expired:"正文已到期",deleted:"正文已删除"};
export function duration(ms:number){const seconds=Math.floor(Math.max(0,ms)/1000);const minutes=Math.floor(seconds/60);return seconds<60?`${seconds} 秒`:minutes<60?`${minutes} 分钟`:`${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`;}
function stamp(value:string|null){return value?new Date(value).toLocaleString("zh-CN"):"尚未提供";}
const runtimeEvidenceSchema = managedMetadataSchemas.observation.pick({
  lastProgress: true,
  startupReason: true,
  launchOptions: true,
}).strip();
const startupReasons = {
  directory_trust: "等待目录信任确认",
  mcp_confirmation: "等待项目 MCP 确认",
  tool_permission: "等待工具权限确认",
  auto_mode_unavailable: "当前模型链路无法执行 auto 权限检查",
  startup_timeout: "启动停滞 · 90 秒未收到有效工作事件",
};
const progressLabels = { assistant: "Claude 回复", tool_call: "工具调用", tool_result: "工具结果", phase: "阶段变更" };
const launchSources = { seat: "席位保存配置", local: "本机启动配置", unattended_default: "无人值守默认" };

function SessionRuntimeEvidence({ session }: { session: ManagedSessionDetail["session"] }) {
  const evidence = runtimeEvidenceSchema.safeParse(session.lastObservation);
  if (!evidence.success) return null;
  const { launchOptions, lastProgress, startupReason } = evidence.data;
  if (!launchOptions && !lastProgress && !startupReason) return null;
  const stale = !session.endedAt && lastProgress && Date.now() - Date.parse(lastProgress.at) >= 120_000;
  return (
    <div className="space-y-1 text-sm" aria-label="本次运行状态">
      {!session.endedAt && startupReason && <p className="font-medium">{startupReasons[startupReason]}</p>}
      {!startupReason && stale && <p className="font-medium">进展待确认</p>}
      <p className="text-muted-foreground">最近工作进展：{lastProgress
        ? `${stamp(lastProgress.at)} · ${progressLabels[lastProgress.kind]}`
        : "尚未收到有效工作事件"}</p>
      {launchOptions && <p>启动参数 · {launchSources[launchOptions.source]}
        {launchOptions.revision ? ` · 版本 ${launchOptions.revision}` : ""}
        {" · "}<span className="font-mono">{launchOptions.extraArgs.join(" ") || "未传入席位启动参数"}</span></p>}
    </div>
  );
}

export function ManagedSessionPanel({companyId,taskId,view="all"}:{companyId:string;taskId:string;view?:"all"|"progress"|"records"}){
 const localSelection=useState("");
 const [selected,setSelected]=useContext(TaskSessionSelection)??localSelection;
 const sessions=useQuery({queryKey:["managed-sessions",companyId,taskId],queryFn:()=>managedSessionsApi.list(companyId,taskId),refetchInterval:5000});
 const id=sessions.data?.find(s=>s.id===selected)?.id??sessions.data?.[0]?.id;
 return <section className="space-y-3 rounded-lg border border-border p-4"><header className="space-y-1"><h2 className="font-semibold">{view==="progress"?"本机执行进度":view==="records"?"本机会话记录":"本机会话与 Harness 进度"}</h2><p className="text-xs text-muted-foreground">完整可见记录 · 密钥脱敏 · 仅执行时负责人和组织管理员可查看正文。网页评论与本机对话分开保存；Harness 注入与手动输入分别标识，原生选项答复随提问和工具结果展示，未采集的终端权限选择不作推断。</p></header>
 {sessions.isLoading&&<p role="status" className="text-sm">正在加载受管会话…</p>}{sessions.error&&<p role="alert" className="text-sm text-destructive">{sessions.error.message}</p>}
 {sessions.isSuccess&&!id&&<p className="text-sm text-muted-foreground">尚无你可查看的受管会话。新客户端启动已登记任务后自动采集；旧客户端、独立 Claude 和接入前历史不提供会话记录。</p>}
 {id&&<><label className="flex flex-wrap items-center gap-2 text-sm">执行会话<select aria-label={view==="progress"?"选择执行进度会话":"选择受管会话"} value={id} onChange={e=>setSelected(e.target.value)} className="rounded-md border border-border bg-background p-2">{sessions.data?.map(s=><option key={s.id} value={s.id}>{stamp(s.startedAt)} · {s.runId.slice(0,8)}{s.endedAt?" · 已结束":" · 运行中"}</option>)}</select></label><SessionView key={id} companyId={companyId} id={id} view={view}/></>}
 </section>;
}
function SessionView({companyId,id,view}:{companyId:string;id:string;view:"all"|"progress"|"records"}){
 const cache=useQueryClient();const [mode,setMode]=useState(view==="records"?"conversation":"phases"),[pending,setPending]=useState(false),[error,setError]=useState("");const [deleteArmed,setDeleteArmed]=useState(false);const [conversationScope,setConversationScope]=useState("all");
 const detail=useQuery({queryKey:["managed-session",companyId,id],queryFn:()=>managedSessionsApi.detail(companyId,id),refetchInterval:5000});
 const messages=useInfiniteQuery({queryKey:["managed-messages",companyId,id],initialPageParam:0,queryFn:({pageParam})=>managedSessionsApi.messages(companyId,id,pageParam),getNextPageParam:last=>last.next??undefined,enabled:view!=="progress"&&mode!=="phases",refetchInterval:5000});
 async function control(action:string){setPending(true);setError("");try{await managedSessionsApi.control(companyId,id,action);if(action==="delete")cache.removeQueries({queryKey:["managed-body",companyId,id]});await cache.invalidateQueries({queryKey:["managed-session",companyId,id]});await cache.invalidateQueries({queryKey:["managed-messages",companyId,id]});setDeleteArmed(false);}catch(e){setError(e instanceof Error?e.message:"操作失败");}finally{setPending(false);}}
 useEffect(()=>{if(detail.error||detail.data?.session.deletedAt)cache.removeQueries({queryKey:["managed-body",companyId,id]});},[detail.error,detail.data?.session.deletedAt,cache,companyId,id]);
 const d=detail.data;
 const items=messages.data?.pages.flatMap(p=>p.items).sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt)||a.sequence-b.sequence)??[];
 const filtered=items.filter(c=>mode==="terminal"?c.manifest.kind==="terminal":c.manifest.kind!=="terminal"&&(conversationScope==="all"||isManagedDialogue(c.manifest)));
 if(detail.error)return <p role="alert" className="text-sm text-destructive">{detail.error.message}</p>;
 return <div className="space-y-4">{detail.isPending&&<p role="status" className="text-sm">正在读取执行总览…</p>}{d&&<>{view!=="records"&&<><div className="flex flex-wrap gap-2 text-xs"><span className="rounded border border-border px-2 py-1">{d.session.deletedAt?labels[d.session.syncState]:d.session.collectionPaused?"已暂停采集（不补采暂停区间）":d.session.uploadPaused?"已暂停上传（仍在本机记录）":d.session.finalizedAt?d.session.coverage==="known_gap"?"同步结束，存在缺口":"已同步至观察到的会话结束":labels[d.session.syncState]??d.session.syncState}</span><span className="rounded border border-border px-2 py-1">{labels[d.session.coverage]??d.session.coverage}</span><span className="rounded border border-border px-2 py-1">{d.session.lastObservation.waitingResume===true?"已批准，等待本机恢复":labels[d.timing.state]??d.timing.state}</span></div>
 <div className="space-y-2 rounded-md bg-muted p-3 text-sm"><p className="font-medium">{d.session.lastObservation.waitingResume===true?"决策已发送，等待本机实际恢复":labels[d.timing.state]??d.timing.state}{d.timing.since&&d.timing.state!=="ended"?` · 最近状态确认 ${stamp(d.timing.since)}`:""}</p><p className="text-xs text-muted-foreground">{d.timing.state==="waiting"?"Claude 原生提问或权限请求需在席位电脑的 Claude 终端处理；网页业务决策使用任务中的待决策卡片。对话记录、终端补充均为查看记录，网页评论不会回答本机 Claude。发出回复后，以本机确认恢复为准。":d.timing.state==="unknown"?"当前执行状态缺少有效证据，请查看同步状态或本机终端；不会将其计为空闲。":d.timing.state==="executing"?"Agent 正在执行，可查看下方对话与工具记录。":"查看本轮对话、阶段和交付记录。"}</p>{d.timing.state==="waiting"&&!d.session.endedAt&&<SeatWaitingGuidance companyId={companyId} taskId={d.session.taskId} seatId={d.session.seatId} runId={d.session.runId}/>}</div>
 <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">采集与同步状态 · {({normal:"正常",disconnected:"连接中断",backlogged:"存在积压",collection_paused:"采集已暂停",upload_paused:"上传已暂停",ended:"收尾完成"} as Record<string,string>)[d.health]??d.health}</summary>
 <p className="text-xs text-muted-foreground">同步健康：{({normal:"正常",disconnected:"采集连接中断",backlogged:"存在积压",collection_paused:"采集已暂停",upload_paused:"上传已暂停",ended:"收尾完成"} as Record<string,string>)[d.health]??d.health} · 最近上传：{stamp(d.session.lastReceivedAt)} · 可观测时间覆盖率 {(d.timing.coverage*100).toFixed(1)}% · 不把无输出或失联当作空闲。</p></details>
 <SessionRuntimeEvidence session={d.session} />
 <HarnessExecutionSummary detail={d} />
 <details className="text-sm"><summary className="cursor-pointer font-medium">工单质量 · {d.quality?`关联缺陷 ${d.quality.defects.length} 个`:"暂无可验证数据"}</summary><p className="mt-3 text-xs text-muted-foreground">单工单展示关联缺陷数；席位缺陷发生率请到席位管理 → 统计分析 → 缺陷与质量查看。</p><p className="text-sm">工单质量：{d.quality?`交付后 ${d.quality.windowDays} 天窗口内关联缺陷 ${d.quality.defects.length} 个 · 采集于 ${stamp(d.quality.observedAt)}`:"尚无可验证的 Jira 关联缺陷快照"}</p>{d.quality&&d.quality.defects.length>0&&<ul className="list-inside list-disc text-xs text-muted-foreground">{d.quality.defects.map(b=><li key={b.key}>{b.key} · {b.severity} · {stamp(b.createdAt)}</li>)}</ul>}</details>
 </>}{view!=="progress"&&<div className="flex flex-wrap gap-2" role="group" aria-label="会话内容视图"><Button variant={mode==="conversation"?"secondary":"ghost"} onClick={()=>setMode("conversation")} aria-pressed={mode==="conversation"}>对话记录</Button><Button variant={mode==="terminal"?"secondary":"ghost"} onClick={()=>setMode("terminal")} aria-pressed={mode==="terminal"}>终端补充</Button>{view!=="records"&&<Button variant={mode==="phases"?"secondary":"ghost"} onClick={()=>setMode("phases")} aria-pressed={mode==="phases"}>执行流程</Button>}</div>}
 {view!=="progress"&&!d.session.deletedAt&&<details className="space-y-2 text-sm"><summary className="cursor-pointer text-muted-foreground">采集控制与数据管理</summary><p>暂停上传仍记录到本机，恢复后补传；暂停采集会留下缺口，恢复后不补采暂停区间。删除正文后不能通过重传恢复。</p>{!d.session.finalizedAt&&<div className="flex flex-wrap gap-2"><Button variant="outline" disabled={pending} onClick={()=>void control(d.session.uploadPaused?"resume_upload":"pause_upload")}>{d.session.uploadPaused?"恢复上传":"暂停上传"}</Button><Button variant="outline" disabled={pending} onClick={()=>void control(d.session.collectionPaused?"resume_collection":"pause_collection")}>{d.session.collectionPaused?"恢复采集":"暂停采集"}</Button></div>}
 {!d.session.deletedAt&&<div className="flex flex-wrap items-center gap-2 text-xs">{deleteArmed?<><span>确认删除该会话的全部平台正文和附件？此操作不可恢复。</span><Button variant="outline" disabled={pending} onClick={()=>setDeleteArmed(false)}>取消</Button><Button variant="destructive" disabled={pending} onClick={()=>void control("delete")}>确认删除正文</Button></>:<Button variant="ghost" onClick={()=>setDeleteArmed(true)}>删除平台会话正文</Button>}</div>}</details>}
 {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
 {view==="progress"||mode==="phases"?<HarnessExecutionOverview detail={d}/>:<div className="space-y-3">{mode==="conversation"&&<label className="flex flex-wrap items-center gap-2 text-sm">记录范围<select aria-label="会话记录范围" value={conversationScope} onChange={e=>setConversationScope(e.target.value)} className="rounded-md border border-border bg-background p-2"><option value="all">全部记录（含工具与子代理）</option><option value="dialogue">仅人机问答（含选项答复）</option></select><span className="text-xs text-muted-foreground">已加载 {items.length} 条 · 当前范围 {filtered.length} 条</span></label>}{messages.error&&<p role="alert" className="text-sm text-destructive">{messages.error.message}</p>}{!filtered.length&&<p className="text-sm text-muted-foreground">{d.session.deletedAt?"平台会话正文已删除。":"已加载内容中暂无对应记录；请调整记录范围、加载后续记录或等待同步。"}</p>}{!d.session.deletedAt&&filtered.map(content=><ContentView key={content.id+content.revision} companyId={companyId} sessionId={id} content={content}/>)}{messages.hasNextPage&&<Button variant="outline" disabled={messages.isFetchingNextPage} onClick={()=>void messages.fetchNextPage()}>{messages.isFetchingNextPage?"正在加载…":"加载后续记录"}</Button>}</div>}
 </>}</div>;
}
function ContentView({companyId,sessionId,content}:{companyId:string;sessionId:string;content:ManagedContent}){
 const m=content.manifest;const [open,setOpen]=useState(isManagedDialogue(m));
 const body=useInfiniteQuery({queryKey:["managed-body",companyId,sessionId,content.id,content.revision],initialPageParam:0,queryFn:({pageParam})=>managedSessionsApi.body(companyId,sessionId,content.id,pageParam),getNextPageParam:last=>last.next??undefined,enabled:open&&content.complete});
 const text=body.data?.pages.map(page=>page.parts.map(p=>p.data).join("")).join("")??"";
 const revisionMismatch=body.data?.pages.some(page=>page.revision!==content.revision);
 useEffect(()=>{if(revisionMismatch)void body.refetch();},[revisionMismatch]);
 return <details open={open} onToggle={e=>setOpen(e.currentTarget.open)} className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm"><span className="font-medium">{managedInputLabel(m,revisionMismatch?"":text)??labels[m.kind]??m.kind}{m.name?` · ${m.name}`:""}</span><span className="ml-2 text-xs text-muted-foreground">{stamp(content.occurredAt)} · {content.streamId==="main"?"主会话":content.streamId} · {m.bytes.toLocaleString()} 字节{m.redacted?" · 已遮蔽敏感值":""}{m.sourceTruncated?" · 来源已截断":""}{!content.complete?" · 正文不可用":""}</span></summary>
 {open&&<div className="mt-3 space-y-2">{m.unavailableReason&&<p className="text-sm text-destructive">{m.unavailableReason}</p>}{body.isLoading&&<p className="text-sm" role="status">正在读取正文…</p>}{body.error&&<p role="alert" className="text-sm text-destructive">{body.error.message}</p>}{!revisionMismatch&&text&&<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">{text}</pre>}{revisionMismatch&&<p className="text-sm text-muted-foreground">正文已有新版本，请等待刷新会话记录。</p>}{body.hasNextPage&&<Button variant="outline" disabled={body.isFetchingNextPage} onClick={()=>void body.fetchNextPage()}>加载完整正文的下一部分</Button>}{content.complete&&!body.hasNextPage&&body.isSuccess&&<p className="text-xs text-muted-foreground">本条脱敏正文已完整加载。</p>}</div>}
 </details>;
}
