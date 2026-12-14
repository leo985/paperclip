import { useState } from "react";
import type { Issue } from "@paperclipai/shared";
import { useManagementAccess } from "../hooks/useManagementAccess";
import { issuesApi } from "../api/issues";
import { heartbeatsApi } from "../api/heartbeats";
import { SeatDispatchFailureDetails, SeatStartupProgress } from "./SeatStartupProgress";
import { SeatWaitingGuidance } from "./SeatWaitingGuidance";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dsp7SeatsApi } from "../api/dsp7-seats";
import { Button } from "./ui/button";
import { executionMessage } from "../lib/dsp7-execution";
import { queryKeys } from "../lib/queryKeys";
import { Link } from "../lib/router";
import { JiraIntakeSourceStatus, useJiraIntakeSource } from "./JiraIntakeSourceStatus";

/** Execution state remains attached to the original Jira intake task. */
export function Dsp7ExecutionStatus({ issue, quickView = false }: {
  issue: Pick<Issue, "id" | "companyId"> & Partial<Pick<Issue, "identifier" | "description" | "status" | "unblockDescriptor" | "executionBlocker" | "blockedBy">>;
  quickView?: boolean;
}) {
  let seatId = "";
  try { seatId = JSON.parse(issue.description?.match(/<!-- DSP7-JIRA-INTAKE (.*?) -->/)?.[1] ?? "{}").seat_id ?? ""; } catch { /* No execution controls for invalid metadata. */ }
  const client = useQueryClient();
  const { canManage, loading: accessLoading } = useManagementAccess();
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const state = useQuery({ queryKey: ["platform-dispatch", issue.companyId, seatId, issue.id], queryFn: () => dsp7SeatsApi.dispatchStatus(issue.companyId, seatId, issue.id), enabled: Boolean(seatId), refetchInterval: 3000, retry: false });
  const resume = useMutation({ mutationFn: () => dsp7SeatsApi.platformDispatch(issue.companyId, seatId, issue.id, "resume"), onSuccess: () => { void state.refetch(); void client.invalidateQueries({ queryKey: ["issues"] }); } });
  const restart = useMutation({ mutationFn: () => dsp7SeatsApi.platformDispatch(issue.companyId, seatId, issue.id, "restart"), onSuccess: () => { void state.refetch(); void client.invalidateQueries({ queryKey: ["issues"] }); } });
  const source = useJiraIntakeSource(issue.companyId, seatId, issue.id);
  const dispatch = useMutation({ mutationFn: () => dsp7SeatsApi.platformDispatch(issue.companyId, seatId, issue.id), onSuccess: () => { void state.refetch(); void client.invalidateQueries({ queryKey: ["issues"] }); } });
  const revoke = useMutation({
    mutationFn: () => issuesApi.update(issue.id, { status: "cancelled" }),
    onSuccess: async () => {
      setConfirmRevoke(false);
      await Promise.all([state.refetch(), client.invalidateQueries({ queryKey: ["issues"] })]);
    },
  });
  const phase = state.data?.phase;
  const showBlocker = quickView && (phase
    ? ["blocked", "interrupted", "startup_failed"].includes(phase)
    : issue.status === "blocked");
  const blocker = showBlocker ? issue.executionBlocker : null;
  const blockerRunId = blocker?.runId;
  const blockerRun = useQuery({
    queryKey: queryKeys.runDetail(blockerRunId ?? ""),
    queryFn: ({ signal }) => heartbeatsApi.get(blockerRunId!, { signal }),
    enabled: Boolean(blockerRunId),
    retry: false,
  });
  const message = executionMessage(state.data?.message);
  const labels: Record<string, string> = { startup_failed: "启动失败", registered_only: "待派单", preparing: "准备接入", waiting_online: "等待席位上线", queued: "排队中", command_pending: "等待本机领取", opening_terminal: "打开本机终端", starting: "正在启动", ready_to_start: "等待启动", running: "执行中", waiting_decision: "等待人工处理", blocked: "接入或执行受阻", done: "已完成", cancelled: "已取消", dispatch_cancelled: "已取消派单" };
  let intakeFailed = false;
  let intakeFailureMessage = "";
  try { const receipt = JSON.parse(issue.description?.match(/<!-- DSP7-INTAKE-RESULT (.*?) -->/)?.[1] ?? "{}"); intakeFailed = receipt.status === "blocked"; if (intakeFailed && typeof receipt.message === "string") intakeFailureMessage = receipt.message; } catch { /* Invalid receipts never enable retry. */ }
  const dependencies = showBlocker ? issue.blockedBy?.filter(task => !["done", "cancelled"].includes(task.status)) ?? [] : [];
  const run = blockerRun.data;
  const stoppedByOperator = run?.status === "cancelled" && run.resultJson?.cancelledByActorType === "user";
  const needsReconciliation = blocker?.cause === "legacy_execution_requires_reconciliation";
  const reason = message.text || executionMessage(issue.unblockDescriptor?.action).text
    || (stoppedByOperator ? "本轮执行已由操作员中断。" : run?.error)
    || intakeFailureMessage
    || (phase === "startup_failed" ? state.data?.failure?.reason : null)
    || (dependencies.length ? "前置工单尚未完成。" : null)
    || (needsReconciliation ? "上一轮执行结果待核对。" : null)
    || (blocker?.nextAction ? "当前执行需要人工核对。" : null)
    || (seatId && state.isPending ? "正在读取执行记录…" : "工单已标记为阻塞，平台暂无具体原因记录。");
  const recoveryCondition = (phase === "interrupted" ? state.data?.resumeBlockedReason : state.data?.retryStartupBlockedReason)
    || (needsReconciliation ? "平台已停止自动恢复。恢复前请核对上一轮执行结果，确认哪些操作已经完成。" : blocker?.nextAction)
    || (phase === "interrupted" && state.data?.canResume ? "可手动恢复，启动前会重新核验 Jira、旧进程停止证明和执行锁。" : null)
    || (dependencies.length ? "请先处理下列前置工单。" : null)
    || "请在任务详情核对执行记录和恢复条件。";
  const blockerSummary = showBlocker && <section className="space-y-2 rounded-lg border border-destructive bg-background p-3 text-sm" aria-label="阻塞原因与恢复条件" role="status">
    <h3 className="font-semibold text-destructive">{phase === "startup_failed" ? "启动失败原因" : "当前阻塞原因"}</h3>
    <p className="whitespace-pre-wrap break-words">{reason}</p>
    <div className="space-y-1">
      <h4 className="font-medium">恢复条件</h4>
      <p className="whitespace-pre-wrap break-words">{recoveryCondition}</p>
    </div>
    {dependencies.length > 0 && <ul className="space-y-1">
      {dependencies.map(task => <li key={task.id}><Link className="underline" to={`/issues/${task.identifier ?? task.id}`}>{task.identifier ? `${task.identifier} · ` : ""}{task.title}</Link></li>)}
    </ul>}
    {blocker?.agentId && blockerRunId && <Link className="inline-block underline" to={`/agents/${blocker.agentId}/runs/${blockerRunId}`}>查看本轮执行记录</Link>}
  </section>;
  if (!seatId) return blockerSummary || null;
  const canDispatch = state.data && (!state.data.authorized || state.data.phase === "startup_failed" || (state.data.phase === "blocked" && intakeFailed)) && !["done", "cancelled", "running", "waiting_decision", "interrupted", "reconnecting"].includes(state.data.phase);
  const canRevoke = !accessLoading && canManage && state.data && !["done", "cancelled"].includes(state.data.phase);
  const actionPending = dispatch.isPending || resume.isPending || restart.isPending || revoke.isPending;
  return <>{blockerSummary}<section className="space-y-2 rounded-lg border border-border bg-muted p-3 text-sm" role="status">
    <JiraIntakeSourceStatus companyId={issue.companyId} seatId={seatId} taskId={issue.id} />
    <p className="font-medium">平台执行：{state.data?.phase === "retry_pending" ? "准备自动重试（最多一次）" : state.data?.phase === "interrupted" ? "执行已中断" : state.data?.phase === "reconnecting" ? "本机终端已断开，等待重连" : labels[state.data?.phase ?? ""] ?? "正在读取"}</p>
    {!showBlocker && <p>{message.text || (state.data?.phase === "blocked" ? intakeFailureMessage : "")}</p>}
    <SeatDispatchFailureDetails failure={state.data?.failure} seatId={seatId} />
    {state.data?.phase === "waiting_decision" && <SeatWaitingGuidance companyId={issue.companyId} taskId={issue.id} seatId={seatId} />}
    {state.data?.startup && (showBlocker
      ? <details className="space-y-2"><summary className="cursor-pointer text-muted-foreground">查看本轮启动记录</summary><SeatStartupProgress progress={state.data.startup} /></details>
      : <SeatStartupProgress progress={state.data.startup} />)}
    {canDispatch && <Button disabled={actionPending || (state.data?.phase === "startup_failed" && !state.data.canRetryStartup) || source.isError || !source.data?.eligible} onClick={() => dispatch.mutate()}>{dispatch.isPending ? "正在核验并派单…" : state.data?.phase === "startup_failed" ? "重试启动" : state.data?.phase === "blocked" ? "修复后重新派单" : "派单并执行"}</Button>}
    {!showBlocker && state.data?.phase === "startup_failed" && state.data.retryStartupBlockedReason && <p className="text-muted-foreground">{state.data.retryStartupBlockedReason}</p>}
    {state.error && <p role="alert" className="text-destructive">{state.error.message}</p>}
    {dispatch.error && <p role="alert" className="text-destructive">{dispatch.error.message}</p>}
    {state.data?.phase === "interrupted" && !state.data.canResume && state.data.resumeBlockedReason && <p className="text-muted-foreground">{state.data.resumeBlockedReason}</p>}
    {resume.error && <p role="alert" className="text-destructive">{resume.error.message}</p>}
    {canManage && state.data?.phase === "cancelled" && issue.description?.includes("DSP7-PILOT:") && <Button disabled={actionPending || source.isError || !source.data?.eligible} onClick={() => restart.mutate()}>{restart.isPending ? "正在重新派发…" : "重新派发原任务"}</Button>}
    {restart.error && <p role="alert" className="text-destructive">{restart.error.message}</p>}
    {!confirmRevoke && (canRevoke || phase === "interrupted") && <div className="flex flex-wrap items-center gap-2">
      {canRevoke && <Button type="button" variant="outline" disabled={actionPending} onClick={() => { revoke.reset(); setConfirmRevoke(true); }}>撤销本次执行</Button>}
      {phase === "interrupted" && <Button type="button" disabled={actionPending || !state.data?.canResume} onClick={() => resume.mutate()}>{resume.isPending ? "正在核验…" : "继续执行"}</Button>}
    </div>}
    {canRevoke && confirmRevoke && <div className="space-y-2 rounded-md border border-border p-3">
      <p>撤销 {issue.identifier ?? "当前任务"} 的本次平台执行？系统将按现有取消流程处理活动运行，并在席位下次同步后移除该任务的待办和后续提醒。执行记录保留，Jira 工单不变。</p>
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" disabled={revoke.isPending} onClick={() => setConfirmRevoke(false)}>返回</Button>
        <Button type="button" variant="destructive" disabled={actionPending} onClick={() => revoke.mutate()}>{revoke.isPending ? "正在撤销…" : "确认撤销"}</Button>
      </div>
    </div>}
    {revoke.error && <p role="alert" className="text-destructive">撤销失败：{revoke.error.message}</p>}
    {state.data?.phase === "cancelled" && <p className="text-muted-foreground">本次平台执行已取消，席位下次同步后移除该任务的待办和后续提醒。Jira 工单和执行记录保留。</p>}
    {message.runId && <details className="space-y-2 text-xs text-muted-foreground"><summary className="cursor-pointer">技术详情</summary><p className="break-all">运行编号：<code className="font-mono">{message.runId}</code></p></details>}
  </section></>;
}
