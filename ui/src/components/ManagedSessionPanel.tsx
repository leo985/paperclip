import { FailedRunDiagnosis, isFailedRun } from "./FailedRunDiagnosis";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ManagedContent, ManagedSessionDetail } from "@paperclipai/shared";
import { managedMetadataSchemas } from "@paperclipai/shared";
import { managedInputLabel, isManagedDialogue } from "@/lib/managed-input-source";
import { activityApi } from "@/api/activity";
import { deliveryRunStates } from "@/lib/delivery-work-dispatch";
import { queryKeys } from "@/lib/queryKeys";
import { managedSessionsApi } from "@/api/managed-sessions";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { ChevronRight } from "lucide-react";
import { SeatWaitingGuidance } from "./SeatWaitingGuidance";

import { TaskMessageScroller } from "./task-chat/TaskMessageScroller";
import { TaskSessionSelection } from "./task-detail/TaskSessionSelection";
import {
  executionPhaseRows,
  executionPhaseStateLabel,
  HarnessExecutionOverview,
  HarnessExecutionSummary,
  latestExecutionPhase,
} from "./HarnessExecutionOverview";

const labels:Record<string,string>={user:"输入（来源未记录）",assistant:"Claude 回复",tool_call:"工具调用",tool_result:"工具结果",attachment:"会话附件",control:"会话提示",compaction:"上下文压缩",started:"已开始",passed:"门禁通过",failed:"门禁未通过",observed:"已观察阶段",reopened:"已重开",skipped:"有依据跳过",executing:"Agent 执行中",waiting:"等待人工",unknown:"状态待确认",ended:"会话已结束",from_start:"从启动采集",known_gap:"存在缺口",backfilling:"结束后补传中",collecting:"采集中",expired:"正文已到期",deleted:"正文已删除"};
export function duration(ms:number){const seconds=Math.floor(Math.max(0,ms)/1000);const minutes=Math.floor(seconds/60);return seconds<60?`${seconds} 秒`:minutes<60?`${minutes} 分钟`:`${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`;}
function stamp(value:string|null){return value?new Date(value).toLocaleString("zh-CN"):"尚未提供";}
type SessionMode = "conversation" | "terminal" | "phases";
type SessionPanelView = "all" | "progress" | "records" | "execution";
type ExecutionContext = { runId?: string | null; label?: string; status?: string; action?: ReactNode };
type SessionViewPreferences = { open: boolean; sessionId: string; mode: SessionMode };

const sessionHealthLabels: Record<string, string> = {
  normal: "正常",
  disconnected: "采集连接中断",
  backlogged: "存在积压",
  collection_paused: "采集已暂停",
  upload_paused: "上传已暂停",
  ended: "收尾完成",
};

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

function SessionQuality({ quality }: { quality: ManagedSessionDetail["quality"] }) {
  return (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer font-medium">工单质量 · {quality ? `关联缺陷 ${quality.defects.length} 个` : "暂无可验证数据"}</summary>
      <p className="text-xs text-muted-foreground">席位缺陷发生率可在「席位管理 → 统计分析 → 缺陷与质量」查看。</p>
      {quality ? (
        <>
          <p>交付后 {quality.windowDays} 天内的缺陷快照 · 采集于 {stamp(quality.observedAt)}</p>
          {quality.defects.length > 0 && <ul className="list-inside list-disc text-xs text-muted-foreground">
            {quality.defects.map(defect => <li key={defect.key}>{defect.key} · {defect.severity} · {stamp(defect.createdAt)}</li>)}
          </ul>}
        </>
      ) : <p>尚无可验证的 Jira 关联缺陷快照</p>}
    </details>
  );
}

function readSessionViewPreferences(key: string): SessionViewPreferences {
  const defaults: SessionViewPreferences = { open: false, sessionId: "", mode: "phases" };
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!value) return defaults;
    return {
      open: value.open === true,
      sessionId: typeof value.sessionId === "string" ? value.sessionId : "",
      mode: value.mode === "conversation" || value.mode === "terminal" ? value.mode : defaults.mode,
    };
  } catch {
    return defaults;
  }
}

export function ManagedSessionDisclosure({ companyId, taskId, className }: {
  companyId: string;
  taskId: string;
  className?: string;
}) {
  const key = `paperclip:managed-session-disclosure:${companyId}:${taskId}`;
  const [preferences, setPreferences] = useState(() => readSessionViewPreferences(key));
  function update(patch: Partial<SessionViewPreferences>) {
    const next = { ...preferences, ...patch };
    setPreferences(next);
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // The current view remains usable when browser storage is unavailable.
    }
  }
  return (
    <Collapsible className={cn("shrink-0", className)} open={preferences.open} onOpenChange={open => update({ open })}>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="group">
          <ChevronRight aria-hidden="true" className="size-4 group-data-[state=open]:rotate-90" />
          本机会话与 Harness 进度
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-64 overflow-y-auto" role="region" aria-label="本机会话与 Harness 进度" tabIndex={0}>
        <ManagedSessionPanel companyId={companyId} taskId={taskId} preferences={preferences} onPreferencesChange={update} />
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ManagedSessionPanel({companyId,taskId,runId,view="all",preferences,onPreferencesChange,execution,hideDiagnosis=false}:{
  companyId:string;taskId:string;runId?:string;view?:SessionPanelView;hideDiagnosis?:boolean;
  execution?: ExecutionContext;
  preferences?: SessionViewPreferences;
  onPreferencesChange?: (patch: Partial<SessionViewPreferences>) => void;
}){
 const localSelection=useState("");
 const [selected,setSelected]=useContext(TaskSessionSelection)??localSelection;
 const sessions=useQuery({queryKey:["managed-sessions",companyId,taskId],queryFn:()=>managedSessionsApi.list(companyId,taskId),refetchInterval:5000});
 const visibleSessions = runId ? sessions.data?.filter(session => session.runId === runId) : sessions.data;
 const runs = useQuery({
   queryKey: queryKeys.issues.runs(taskId),
   queryFn: () => activityApi.runsForIssue(taskId),
   enabled: !!visibleSessions?.length || !!execution?.runId,
   refetchInterval: 5000,
 });
 const runStatuses = new Map(runs.isError ? [] : runs.data?.map(run => [run.runId, run.status]));
 const selectedId = preferences?.sessionId ?? selected;
 const currentRunId = view === "execution" ? execution?.runId : undefined;
 const currentSession = currentRunId === undefined ? visibleSessions?.[0] :
   visibleSessions?.find(session => session.runId === currentRunId);
 const id = visibleSessions?.find(session => session.id === selectedId)?.id ?? currentSession?.id;
 const sessionSelect = visibleSessions?.length ? (
   <label className="flex flex-wrap items-center gap-2 text-sm">
     执行会话
     <select aria-label={view === "progress" ? "选择执行进度会话" : "选择受管会话"} value={id ?? ""}
       onChange={event => onPreferencesChange ? onPreferencesChange({ sessionId: event.target.value }) : setSelected(event.target.value)}
       className="rounded-md border border-border bg-background p-2">
       {!id && <option value="" disabled>等待当前会话</option>}
       {visibleSessions.map(session => {
         const runStatus = runStatuses.get(session.runId);
         const label = runStatus === "interrupted" ? "运行已中断"
           : (runStatus ? deliveryRunStates[runStatus] : undefined)
             ?? (session.endedAt ? "会话已结束" : "运行状态待确认");
         return <option key={session.id} value={session.id}>{stamp(session.startedAt)} · {session.runId.slice(0, 8)} · {label}</option>;
       })}
     </select>
   </label>
 ) : null;
 const selectedSession = visibleSessions?.find(session => session.id === id);
 const targetRunId = selectedSession?.runId ?? (view === "execution" ? execution?.runId : undefined);
 const failedRun = runs.data?.find(run => run.runId === targetRunId && isFailedRun(run.status));
 const failure = failedRun && !hideDiagnosis ? <FailedRunDiagnosis key={failedRun.runId} companyId={companyId} seatId={failedRun.agentId} runId={failedRun.runId} /> : null;
 if (view === "execution") return (<>
   <TaskSessionExecution
     companyId={companyId} sessionId={id} execution={execution}
     sessionSelect={sessionSelect} sessionsLoading={sessions.isPending} sessionsError={sessions.error}
   />{failure}</>
 );
 return <section className="space-y-3 rounded-lg border border-border p-4"><header className="space-y-1"><h2 className="font-semibold">{view==="progress"?"本机执行进度":view==="records"?(runId?"本轮本机执行记录":"本机会话记录"):"本机会话与 Harness 进度"}</h2><p className="text-xs text-muted-foreground">完整可见记录 · 密钥脱敏 · 仅执行时负责人和组织管理员可查看正文。网页评论与本机对话分开保存；Harness 注入与手动输入分别标识，原生选项答复随提问和工具结果展示，未采集的终端权限选择不作推断。</p></header>
 {sessions.isLoading&&<p role="status" className="text-sm">正在加载受管会话…</p>}{sessions.error&&<p role="alert" className="text-sm text-destructive">{sessions.error.message}</p>}
 {sessions.isSuccess&&!id&&<p className="text-sm text-muted-foreground">{runId?"本次运行暂无可查看的本机会话记录。":"尚无你可查看的受管会话。新客户端启动已登记任务后自动采集；旧客户端、独立 Claude 和接入前历史不提供会话记录。"}</p>}
 {id&&<>{visibleSessions && visibleSessions.length === 1 && runId ? null : sessionSelect}{failure}<SessionView runRecords={view === "records" && !!runId} key={id} companyId={companyId} id={id} view={view} preferredMode={preferences?.mode} onModeChange={onPreferencesChange && (mode => onPreferencesChange({ mode }))}/></>}
 </section>;
}
function SessionView({companyId,id,view,preferredMode,onModeChange,runRecords}:{runRecords?:boolean;companyId:string;id:string;view:"all"|"progress"|"records";preferredMode?:SessionMode;onModeChange?:(mode:SessionMode)=>void}){
 const cache=useQueryClient();const [localMode,setLocalMode]=useState<SessionMode | undefined>(undefined),[pending,setPending]=useState(false),[error,setError]=useState("");const [deleteArmed,setDeleteArmed]=useState(false);const [conversationScope,setConversationScope]=useState("all");
 const setMode = onModeChange ?? setLocalMode;
 const detail=useQuery({queryKey:["managed-session",companyId,id],queryFn:()=>managedSessionsApi.detail(companyId,id),refetchInterval:5000});
 async function control(action:string){setPending(true);setError("");try{await managedSessionsApi.control(companyId,id,action);if(action==="delete")cache.removeQueries({queryKey:["managed-body",companyId,id]});await cache.invalidateQueries({queryKey:["managed-session",companyId,id]});await cache.invalidateQueries({queryKey:["managed-messages",companyId,id]});setDeleteArmed(false);}catch(e){setError(e instanceof Error?e.message:"操作失败");}finally{setPending(false);}}
 useEffect(()=>{if(detail.error||detail.data?.session.deletedAt)cache.removeQueries({queryKey:["managed-body",companyId,id]});},[detail.error,detail.data?.session.deletedAt,cache,companyId,id]);
 const d=detail.data;
 const hasNativeRecords = d?.streams.some(stream => stream.streamId === "main" || stream.streamId.startsWith("sub:"));
 const mode = preferredMode ?? localMode ?? (view !== "records" ? "phases" : runRecords && !hasNativeRecords ? "terminal" : "conversation");
 if(detail.error)return <p role="alert" className="text-sm text-destructive">{detail.error.message}</p>;
 return <div className="space-y-4">{detail.isPending&&<p role="status" className="text-sm">正在读取执行总览…</p>}{d&&<>{view!=="records"&&<><div className="flex flex-wrap gap-2 text-xs"><span className="rounded border border-border px-2 py-1">{d.session.deletedAt?labels[d.session.syncState]:d.session.collectionPaused?"已暂停采集（不补采暂停区间）":d.session.uploadPaused?"已暂停上传（仍在本机记录）":d.session.finalizedAt?d.session.coverage==="known_gap"?"同步结束，存在缺口":"已同步至观察到的会话结束":labels[d.session.syncState]??d.session.syncState}</span><span className="rounded border border-border px-2 py-1">{labels[d.session.coverage]??d.session.coverage}</span><span className="rounded border border-border px-2 py-1">{d.session.lastObservation.waitingResume===true?"已批准，等待本机恢复":labels[d.timing.state]??d.timing.state}</span></div>
 <div className="space-y-2 rounded-md bg-muted p-3 text-sm"><p className="font-medium">{d.session.lastObservation.waitingResume===true?"决策已发送，等待本机实际恢复":labels[d.timing.state]??d.timing.state}{d.timing.since&&d.timing.state!=="ended"?` · 最近状态确认 ${stamp(d.timing.since)}`:""}</p><p className="text-xs text-muted-foreground">{d.timing.state==="waiting"?"Claude 原生提问或权限请求需在席位电脑的 Claude 终端处理；网页业务决策使用任务中的待决策卡片。对话记录和终端日志可供查看，网页评论不会回答本机 Claude。发出回复后，以本机确认恢复为准。":d.timing.state==="unknown"?"当前执行状态缺少有效证据，请查看同步状态或本机终端；不会将其计为空闲。":d.timing.state==="executing"?"Agent 正在执行，可查看下方对话与工具记录。":"查看本轮对话、阶段和交付记录。"}</p>{d.timing.state==="waiting"&&!d.session.endedAt&&<SeatWaitingGuidance companyId={companyId} taskId={d.session.taskId} seatId={d.session.seatId} runId={d.session.runId}/>}</div>
 <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">采集与同步状态 · {sessionHealthLabels[d.health]??d.health}</summary>
 <p>最近上传：{stamp(d.session.lastReceivedAt)} · 可观测时间覆盖率 {(d.timing.coverage*100).toFixed(1)}% · 不把无输出或失联当作空闲。</p></details>
 <HarnessExecutionSummary detail={d} />
 <SessionQuality quality={d.quality} />
 </>}{runRecords && <p className="text-sm" role="status">{sessionHealthLabels[d.health] ?? d.health} · 最近上传 {stamp(d.session.lastReceivedAt)}{d.health === "disconnected" && " · 请在席位电脑查看当前终端，网页仅显示上次同步的内容。"}{d.timing.state === "waiting" && " · 等待人工处理"}</p>}<SessionRuntimeEvidence session={d.session}/>{view!=="progress"&&<div className="flex flex-wrap gap-2" role="group" aria-label="会话内容视图"><Button variant={mode==="conversation"?"secondary":"ghost"} onClick={()=>setMode("conversation")} aria-pressed={mode==="conversation"}>对话记录</Button><Button variant={mode==="terminal"?"secondary":"ghost"} onClick={()=>setMode("terminal")} aria-pressed={mode==="terminal"}>终端日志</Button>{view!=="records"&&<Button variant={mode==="phases"?"secondary":"ghost"} onClick={()=>setMode("phases")} aria-pressed={mode==="phases"}>执行流程</Button>}</div>}
 {view!=="progress"&&!d.session.deletedAt&&<details className="space-y-2 text-sm"><summary className="cursor-pointer text-muted-foreground">采集控制与数据管理</summary><p>暂停上传仍记录到本机，恢复后补传；暂停采集会留下缺口，恢复后不补采暂停区间。删除正文后不能通过重传恢复。</p>{!d.session.finalizedAt&&<div className="flex flex-wrap gap-2"><Button variant="outline" disabled={pending} onClick={()=>void control(d.session.uploadPaused?"resume_upload":"pause_upload")}>{d.session.uploadPaused?"恢复上传":"暂停上传"}</Button><Button variant="outline" disabled={pending} onClick={()=>void control(d.session.collectionPaused?"resume_collection":"pause_collection")}>{d.session.collectionPaused?"恢复采集":"暂停采集"}</Button></div>}
 {!d.session.deletedAt&&<div className="flex flex-wrap items-center gap-2 text-xs">{deleteArmed?<><span>确认删除该会话的全部平台正文和附件？此操作不可恢复。</span><Button variant="outline" disabled={pending} onClick={()=>setDeleteArmed(false)}>取消</Button><Button variant="destructive" disabled={pending} onClick={()=>void control("delete")}>确认删除正文</Button></>:<Button variant="ghost" onClick={()=>setDeleteArmed(true)}>删除平台会话正文</Button>}</div>}</details>}
 {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
 {view === "progress" || mode === "phases"
   ? <HarnessExecutionOverview detail={d} />
   : <SessionTranscript key={mode} followOutput={runRecords} companyId={companyId} id={id} mode={mode} deleted={!!d.session.deletedAt}
       conversationScope={conversationScope} setConversationScope={setConversationScope} showScope />}
 </>}</div>;
}

function TaskSessionExecution({ companyId, sessionId, execution, sessionSelect, sessionsLoading, sessionsError }: {
  companyId: string;
  sessionId?: string;
  execution?: ExecutionContext;
  sessionSelect: ReactNode;
  sessionsLoading: boolean;
  sessionsError: Error | null;
}) {
  const [tab, setTab] = useState("phase");
  const session = useQuery({
    queryKey: ["managed-session", companyId, sessionId],
    queryFn: () => managedSessionsApi.detail(companyId, sessionId!),
    enabled: !!sessionId,
    refetchInterval: 5000,
  });
  const detail = session.error ? undefined : session.data;
  const phase = detail && latestExecutionPhase(executionPhaseRows(detail.phases));
  const currentRun = !detail || execution?.runId === undefined || detail.session.runId === execution.runId;
  const timing = detail?.timing.state;
  const status = (currentRun ? execution?.status : undefined) ??
    (detail?.session.lastObservation.waitingResume === true ? "等待席位恢复" : timing ? labels[timing] : undefined);
  const phaseStatus = phase && (!status || phase.status !== "started") ? executionPhaseStateLabel(phase) : undefined;
  const metadata = [execution?.label, phaseStatus, status].filter(Boolean).join(" · ");
  return (
    <Tabs value={tab} onValueChange={setTab} className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList aria-label="任务执行详情">
          <TabsTrigger value="phase">当前阶段</TabsTrigger>
          <TabsTrigger value="conversation">本机对话</TabsTrigger>
        </TabsList>
        {sessionSelect}
      </div>
      <TabsContent value="phase" forceMount hidden={tab !== "phase"}>
        <section aria-labelledby="task-current-phase" className="min-w-0 space-y-3 rounded-lg border border-border p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <h2 id="task-current-phase" className="text-sm text-muted-foreground">{currentRun ? "当前阶段" : "所选会话阶段"}</h2>
              <p className="text-lg font-semibold">{phase ? phase.name : "尚未上报技能阶段"}</p>
              {metadata && <p className="text-sm text-muted-foreground">{metadata}</p>}
            </div>
            {execution?.action}
          </div>
          {detail && (
            <div key={detail.session.id} className="space-y-3">
              <p className="text-xs text-muted-foreground">
                采集与同步状态 · {sessionHealthLabels[detail.health] ?? detail.health} · 最近上传{" "}
                <time dateTime={detail.session.lastReceivedAt} className="font-mono">{stamp(detail.session.lastReceivedAt)}</time>
              </p>
              <SessionRuntimeEvidence session={detail.session} />
              <HarnessExecutionSummary detail={detail} />
              <details open className="space-y-2 text-sm">
                <summary className="cursor-pointer font-medium">阶段与门禁证据</summary>
                <HarnessExecutionOverview detail={detail} />
              </details>
              {detail.quality && <SessionQuality quality={detail.quality} />}
            </div>
          )}
        </section>
      </TabsContent>
      <TabsContent value="conversation" forceMount hidden={tab !== "conversation"}>
        <section aria-labelledby="task-native-conversation" className="min-w-0 space-y-4 rounded-lg border border-border p-4">
          <h2 id="task-native-conversation" className="sr-only">本机对话</h2>
          {(sessionsError || session.error) && <p role="alert" className="text-sm text-destructive">
            {(sessionsError ?? session.error)?.message}
          </p>}
          {(sessionsLoading || (sessionId && session.isPending)) && <p role="status" className="text-sm text-muted-foreground">正在读取本机对话…</p>}
          {!sessionsLoading && !sessionsError && !sessionId && <p className="text-sm text-muted-foreground">当前运行暂无本机对话。</p>}
          {sessionId && detail && !session.error && <SessionTranscript key={sessionId} followOutput companyId={companyId} id={sessionId}
            mode="conversation" deleted={!!detail.session.deletedAt} />}
        </section>
      </TabsContent>
    </Tabs>
  );
}

function SessionTranscript({ companyId, id, mode, deleted, followOutput = false, showScope = false, conversationScope = "all", setConversationScope }: {
  companyId: string;
  id: string;
  mode: "conversation" | "terminal";
  deleted: boolean;
  followOutput?: boolean;
  showScope?: boolean;
  conversationScope?: string;
  setConversationScope?: (scope: string) => void;
}) {
  const [following, setFollowing] = useState(true);
  const messages = useInfiniteQuery({
    queryKey: ["managed-messages", companyId, id, mode],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => managedSessionsApi.messages(companyId, id, pageParam, mode),
    getNextPageParam: last => last.next ?? undefined,
    enabled: !deleted,
    refetchInterval: following ? 5000 : false,
    refetchOnWindowFocus: following,
  });
  const items = messages.data?.pages.flatMap(page => page.items)
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.sequence - b.sequence) ?? [];
  const filtered = items.filter(content => mode === "terminal" ? content.manifest.kind === "terminal" :
    content.manifest.kind !== "terminal" && (conversationScope === "all" || isManagedDialogue(content.manifest)));
  function loadOlder() {
    if (messages.hasNextPage && !messages.isFetchingNextPage) void messages.fetchNextPage();
  }
  const records = (
    <div className="space-y-3">
      {messages.error && <p role="alert" className="text-sm text-destructive">{messages.error.message}</p>}
      {messages.isPending && <p role="status" className="text-sm text-muted-foreground">正在读取最新记录…</p>}
      {messages.hasNextPage && (
        <Button variant="outline" disabled={messages.isFetching} onClick={loadOlder}>
          {messages.isFetchingNextPage ? "正在加载…" : mode === "terminal" ? "加载更早日志" : "加载更早记录"}
        </Button>
      )}
      {messages.isSuccess && !filtered.length && <p className="text-sm text-muted-foreground">
        {mode === "terminal" ? "本次会话暂无终端日志。" : "当前范围暂无记录。"}
      </p>}
      {filtered.length > 0 && (
        <div role={mode === "terminal" ? "region" : undefined}
          aria-label={mode === "terminal" ? "终端输出" : "本机对话"}
          tabIndex={mode === "terminal" ? 0 : undefined}
          className={mode === "terminal"
            ? cn("min-w-0 rounded-md border border-border bg-muted p-3 font-mono text-sm", !followOutput && "max-h-96 overflow-auto")
            : "space-y-3"}>
          {filtered.map(content => <ContentView key={content.id} companyId={companyId} sessionId={id} content={content} />)}
        </div>
      )}
    </div>
  );
  return (
   <div className="space-y-3">
     {mode === "terminal" && !deleted && <p className="text-sm text-muted-foreground">
       席位终端采集的启动提示、命令输出和报错。终端画面重绘时，部分文字可能断行。
     </p>}
     {showScope && mode === "conversation" && (
       <label className="flex flex-wrap items-center gap-2 text-sm">
         记录范围
         <select aria-label="会话记录范围" value={conversationScope} onChange={e => setConversationScope?.(e.target.value)} className="rounded-md border border-border bg-background p-2">
           <option value="all">全部记录（含工具与子代理）</option>
           <option value="dialogue">仅人机问答（含选项答复）</option>
         </select>
         <span className="text-xs text-muted-foreground">已加载 {items.length} 条 · 当前范围 {filtered.length} 条</span>
       </label>
     )}
     {deleted ? <p className="text-sm text-muted-foreground">平台会话正文已删除。</p> : (
       followOutput && items.length ? (
         <div className="managed-transcript-window flex flex-col">
           <TaskMessageScroller label={mode === "terminal" ? "本机终端记录" : "本机对话记录"} className="right-0 pr-0 md:right-0 md:pr-0"
             contentKey={messages.data} onReachStart={loadOlder} onFollowChange={setFollowing}>
             {records}
           </TaskMessageScroller>
         </div>
       ) : records
     )}
   </div>
  );
}

function toolBodyText(kind: ManagedContent["manifest"]["kind"], text: string) {
  if (kind !== "tool_call" && kind !== "tool_result") return text;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    return text;
  }
}

function ContentView({ companyId, sessionId, content }: { companyId: string; sessionId: string; content: ManagedContent }) {
  const manifest = content.manifest;
  const terminal = manifest.kind === "terminal";
  const inline = manifest.kind === "user" || manifest.kind === "assistant";
  const [open, setOpen] = useState(isManagedDialogue(manifest));
  const body = useInfiniteQuery({
    queryKey: ["managed-body", companyId, sessionId, content.id, content.revision],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => managedSessionsApi.body(companyId, sessionId, content.id, pageParam),
    getNextPageParam: last => last.next ?? undefined,
    enabled: content.complete && (terminal ? manifest.parts > 0 : inline || open),
  });
  const text = body.data?.pages.map(page => page.parts.map(part => part.data).join("")).join("") ?? "";
  const revisionMismatch = body.data?.pages.some(page => page.revision !== content.revision);
  useEffect(() => { if (revisionMismatch) void body.refetch(); }, [revisionMismatch, body.refetch]);

  if (terminal) return (
    <div>
      {!revisionMismatch && text && <div className="whitespace-pre-wrap break-words">{text}</div>}
      {manifest.redacted && <p className="text-muted-foreground">敏感值已遮蔽</p>}
      {manifest.sourceTruncated && <p className="text-muted-foreground">此行在采集时已截断</p>}
      {manifest.unavailableReason && <p className="text-destructive">{manifest.unavailableReason}</p>}
      {!content.complete && !manifest.unavailableReason && <p className="text-muted-foreground">此行尚未完整上传。</p>}
      {body.isLoading && <p className="text-muted-foreground">正在读取此行…</p>}
      {body.error && <p role="alert" className="text-destructive">{body.error.message}</p>}
      {revisionMismatch && <p className="text-muted-foreground">正在刷新此行…</p>}
      {body.hasNextPage && <Button size="xs" variant="outline" disabled={body.isFetchingNextPage}
        onClick={() => void body.fetchNextPage()}>加载此行剩余内容</Button>}
    </div>
  );

  const label = managedInputLabel(manifest, revisionMismatch ? "" : text) ?? labels[manifest.kind] ?? manifest.kind;
  const heading = (
    <>
      <span className="font-medium">{label}{manifest.name && label !== manifest.name ? ` · ${manifest.name}` : ""}</span>
      <span className="ml-2 text-xs text-muted-foreground">
        {stamp(content.occurredAt)}{content.streamId !== "main" ? ` · ${content.streamId}` : ""}
        {manifest.redacted ? " · 已遮蔽敏感值" : ""}
        {manifest.sourceTruncated ? " · 来源已截断" : ""}
      </span>
    </>
  );
  const contentBody = (
    <div className="space-y-2">
      {manifest.unavailableReason && <p className="text-sm text-destructive">{manifest.unavailableReason}</p>}
      {!content.complete && !manifest.unavailableReason && <p className="text-sm text-muted-foreground">正文尚未完整上传。</p>}
      {body.isLoading && <p className="text-sm" role="status">正在读取正文…</p>}
      {body.error && <p role="alert" className="text-sm text-destructive">{body.error.message}</p>}
      {!revisionMismatch && text && (inline
        ? <p className="whitespace-pre-wrap break-words text-sm">{text}</p>
        : <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">{toolBodyText(manifest.kind, text)}</pre>)}
      {revisionMismatch && <p className="text-sm text-muted-foreground">正文已有新版本，正在刷新。</p>}
      {body.hasNextPage && <Button variant="outline" disabled={body.isFetchingNextPage} onClick={() => void body.fetchNextPage()}>加载完整正文的下一部分</Button>}
    </div>
  );

  if (inline) return (
    <article data-thread-anchor={content.id} className={manifest.kind === "user" ? "ml-auto w-fit max-w-full space-y-2 rounded-lg bg-muted px-4 py-3" : "space-y-2 py-2"}>
      <header className="text-sm">{heading}</header>
      {contentBody}
    </article>
  );
  return (
    <details data-thread-anchor={content.id} open={open} onToggle={event => setOpen(event.currentTarget.open)} className="space-y-2 rounded-md border border-border px-3 py-2">
      <summary className="cursor-pointer text-sm">{heading}</summary>
      {open && contentBody}
    </details>
  );
}
