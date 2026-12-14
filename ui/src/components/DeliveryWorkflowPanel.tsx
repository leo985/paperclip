import { SeatJiraReview } from "./SeatJiraReview";
import { AutomaticDeliveryStart } from "./AutomaticDeliveryStart";
import { deliveryReviewEntryStage } from "@/lib/delivery-review-entry";
import { deliveryTemplatesApi } from "@/api/delivery-templates";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import {
  DELIVERY_STAGE_LABELS,
  DELIVERY_REVIEW_LABELS,
  deliverySequenceLabel,
  deliveryRecordLabel,
  deliveryReviewDigest,
  seatReviewResultPassed,
  deliveryFormalReviewRequest,
  type DeliverySnapshot,
  type DeliveryStageRecord,
} from "@paperclipai/shared";
import { DeliveryExtensionResults } from "./DeliveryExtensions";
import { deliveryPlanPreviewQuery, deliveryWorkflowApi } from "@/api/delivery-workflows";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { DeliveryRepairControls } from "./DeliveryRepairControls";
import { DeliveryStageRecovery } from "./DeliveryStageRecovery";
const field =
  "w-full rounded-md border border-border bg-background p-2 text-sm";
const states: Record<string, string> = {
  pending: "等待前置交付",
  queued: "等待席位领取",
  running: "执行中",
  waiting: "等待人工决定",
  review: "交付待核验",
  done: "已核验交付",
  interrupted: "中断待处理",
  active: "自动交付中",
  blocked: "流程已阻塞",
  acceptance: "待正式验收",
  completed: "已登记正式验收",
  cancelled: "已取消",
};
export function DeliveryWorkflowPanel({
  companyId,
  snapshot,
  canManage,
  startRequested = false,
  initialReviewKey = "",
  viewPlanRequest,
}: {
  companyId: string;
  snapshot: DeliverySnapshot;
  canManage: boolean;
  startRequested?: boolean;
  initialReviewKey?: string;
  viewPlanRequest?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if ((startRequested || initialReviewKey) && canManage) setExpanded(true);
  }, [startRequested, initialReviewKey, canManage]);
  const workflows = useQuery({
    queryKey: ["delivery-workflows", companyId, snapshot.id],
    queryFn: () => deliveryWorkflowApi.list(companyId, snapshot.id),
    refetchInterval: 5000,
  });
  const template = useQuery({
    queryKey: ["delivery-template", companyId, snapshot.projectId],
    queryFn: () => deliveryTemplatesApi.get(companyId, snapshot.projectId),
  });
  const definition = template.data?.effective.definition;
  const requestedReview = snapshot.plan.items.find(item => item.key === initialReviewKey && item.parentKey);
  const requestedReviewStage = requestedReview && deliveryReviewEntryStage(requestedReview);
  const flow = workflows.data?.find(instance => instance.state !== "cancelled");
  const displayDefinition = flow?.config.template?.definition ?? definition;
  const canOpenPlan = canManage && (!flow || (flow.config.entryScope
    ? ["active", "acceptance"].includes(flow.state)
    : (snapshot.plan.mains?.length ?? 0) > 1 && (["active", "acceptance", "completed"].includes(flow.state) ||
      (flow.state === "blocked" && flow.message?.startsWith("来源输入已变化")))));
  const savedPlan = useQuery({
    ...deliveryPlanPreviewQuery(companyId, snapshot.id),
    enabled: canOpenPlan && workflows.isSuccess && !flow,
  });
  const canShowPlan = (canOpenPlan && workflows.isSuccess) || !!flow?.stages.length;
  const [planOpen, setPlanOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  function openPlan(from: HTMLElement | null) {
    opener.current = from;
    setPlanOpen(true);
  }
  useEffect(() => {
    if (viewPlanRequest !== undefined) openPlan(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }, [viewPlanRequest]);
  const checkingPlan = !flow && (savedPlan.isPending || (savedPlan.isFetching && !savedPlan.data));
  const planLookupFailed = !flow && savedPlan.isError && !savedPlan.data;
  const planLabel = flow || savedPlan.data ? "查看计划"
    : checkingPlan ? "正在读取交付计划…"
      : planLookupFailed ? "重试读取交付计划" : "生成交付计划";
  const sharedAnalysisDone = !flow?.stages.some(stage => stage.stage === "analysis" && stage.state !== "done");
  const inScopeMains = (snapshot.plan.mains ?? []).filter(main => !flow?.config.entryScope?.ignoredParentKeys?.includes(main.key));
  const verifiedMains = sharedAnalysisDone ? inScopeMains.filter(main =>
    flow?.config.entryScope?.branches[main.key] &&
    !flow.stages.some(stage => stage.parentKey === main.key && stage.state !== "done"),
  ).length : 0;
  return (
    <section
      className="space-y-4 rounded-lg border border-border p-4"
      aria-label="条目自动交付"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold">{requestedReviewStage ? `${DELIVERY_REVIEW_LABELS[requestedReviewStage]}交付计划` : "交付计划"}</h2>
          <details className="text-sm text-muted-foreground"><summary className="cursor-pointer">查看交付流程</summary><p>
            {displayDefinition
              ? Object.entries(displayDefinition.stages)
                  .filter(([, v]) => v.enabled)
                  .map(
                    ([k, v]) =>
                      deliverySequenceLabel(k as DeliveryStageRecord["stage"],v) +
                      (v.review !== "none" && (v.taskSequence !== "work_then_review" || k === "coding") ? " → 人工核验" : ""),
                  )
                  .join(" → ") + " → 正式验收"
              : "正在读取交付模板…"}
          </p></details>
        </div>
        {canShowPlan && (
          <Button
            variant="outline"
            ref={trigger}
            aria-haspopup={flow || savedPlan.data ? "dialog" : undefined}
            disabled={!expanded && checkingPlan}
            onClick={event => {
              if (!expanded && (flow || savedPlan.data)) openPlan(event.currentTarget);
              else if (!expanded && planLookupFailed) void savedPlan.refetch();
              else setExpanded(!expanded);
            }}
          >
            {expanded ? "收起计划" : planLabel}
          </Button>
        )}
      </div>
      {flow && <p className="text-xs text-muted-foreground">实例：{flow.id} · 节点按前置条件激活，未到达节点不生成可处理待办。</p>}
      {!!flow?.config.entryScope?.ignoredParentKeys?.length && (
        <p className="text-sm text-muted-foreground">已排除出交付和验收范围 · {flow.config.entryScope.ignoredParentKeys.join("、")}</p>
      )}
      <p className="text-sm">
        <Link className="underline" to="/delivery-chain">
          交付链设置
        </Link>{" "}
        · {flow?.config.template?.definition.name ?? definition?.name} · v
        {flow?.config.template?.revision ?? template.data?.effective.revision}
      </p>
      {initialReviewKey && <div className="space-y-2 rounded-md border border-border p-3 text-sm" aria-label="所选评审执行配置">
        {!requestedReviewStage ? <p role="alert">该工单不是当前条目中的设计、代码或用例评审子单，请重新选择。</p> : <>
          <p className="font-medium">当前评审：{initialReviewKey}{requestedReview?.assignee ? ` · ${requestedReview.assignee}` : ""}</p>
          {flow ? flow.stages.some(stage => stage.jiraKey === initialReviewKey) ? <>{flow.stages.filter(stage => stage.jiraKey === initialReviewKey).map(stage => <Link key={stage.taskId} className="underline" to={`/issues/${stage.taskId}`}>查看已有评审任务与处理记录</Link>)}<p>已有评审沿用当前流程，不重复创建或派发。</p></> : <p role="alert">当前交付实例未绑定该评审单。请同步最新来源，并在主工单计划中核对是否可以纳入。</p> : !definition ? <p role="status">正在核对项目评审配置…</p> : !definition.stages[requestedReviewStage].enabled || definition.stages[requestedReviewStage].taskSequence !== "work_then_review" ? <p role="alert">项目模板尚未启用该阶段的独立评审工单。请在交付链设置中核对项目固有流程，再启动新实例；本次不会自动修改模板。</p> : <p>按 Jira 类型自动识别评审单，等待同一主工单下对应阶段的全部工作子单完成。已完成工单自动核验并复用成果。</p>}
        </>}
      </div>}
      {template.isError && (
        <p role="alert">模板读取失败：{template.error.message}</p>
      )}
      {workflows.isPending ? (
        <p role="status">正在读取交付流程…</p>
      ) : workflows.isError ? (
        <p role="alert">
          读取失败：{workflows.error.message}
          <Button variant="ghost" onClick={() => void workflows.refetch()}>
            重试
          </Button>
        </p>
      ) : flow ? (
        <>
          <p className="font-medium">
            {flow.state === "active" && verifiedMains ? "部分交付" : states[flow.state] ?? flow.state}
            {flow.config.entryScope && " · " + verifiedMains + " / " + inScopeMains.length + " 个主工单完成核验"}
          </p>
          {canManage && !["completed", "cancelled"].includes(flow.state) && (
            <Cancel
              companyId={companyId}
              flowId={flow.id}
              refresh={() => void workflows.refetch()}
            />
          )}
          {flow.message && (
            <p role="status" className="text-sm">
              {flow.message}
            </p>
          )}
          {canManage && (
            <DeliveryRepairControls
              companyId={companyId}
              workflow={flow}
              onChanged={() => void workflows.refetch()}
            />
          )}
          <ol className="space-y-3">
            {flow.stages.map((s) => (
              <li
                key={s.taskId}
                id={`delivery-node-${s.taskId}`}
                className="space-y-2 rounded-md border border-border p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="font-medium">
                    {s.parentKey && flow.config.entryScope && s.parentKey + " · "}{deliveryRecordLabel(s)}{" "}
                    · {s.recoveryStatus === "reconciliation_required" ? "旧运行结果待核验" : s.historicalVerification && s.state === "review" ? "历史交付待核验" : s.executionMode === "human" && s.state === "review" ? s.reviewWorkKeys ? "待人工评审" : "待人工办理" : s.state === "review" && !s.review && s.seatReviewConfirmation && seatReviewResultPassed(s) ? "待确认席位评审结果" : states[s.state]}
                  </p>
                  <Link
                    className="text-sm underline"
                    to={
                      s.stage === "analysis" && !s.priorCompletion
                        ? `/analysis-executions?executionId=${s.taskId}&projectId=${flow.projectId}`
                        : `/issues/${s.taskId}`
                    }
                  >
                    {s.stage === "analysis" && !s.priorCompletion
                      ? "分析、决定与正式发布"
                      : s.independentNode ? "打开办理任务" : "执行记录与完整对话"}
                  </Link>
                </div>
                <p className="text-xs text-muted-foreground">工单：{s.independentNode ? "平台独立办理任务" : s.jiraKey ?? "条目级分析"} · 前置：{s.dependsOn?.length ? s.dependsOn.map(id => {
                  const upstream = flow.stages.find(node => node.taskId === id);
                  return upstream?.jiraKey ?? (upstream ? deliveryRecordLabel(upstream) : "待核对");
                }).join("、") : "流程起点"}{s.executionMode==="human"&&!s.historicalVerification?s.reviewWorkKeys?" · 由负责人完成正式评审并登记结论":" · 由负责人完成人工工作单并登记交付":""}</p>
                {!s.branchBlocked && s.startMode === "confirmation" &&
                  !s.startApprovedBy &&
                  !s.runId &&
                  (s.dependsOn ?? []).every((id) =>
                    flow.stages.some(
                      (up) => up.taskId === id && up.state === "done",
                    ),
                  ) && (
                    <ConfirmStart
                      companyId={companyId}
                      flowId={flow.id}
                      stage={s}
                      refresh={() => void workflows.refetch()}
                    />
                  )}
                {!s.priorCompletion && !s.deferredPriorCompletion && <p className="text-sm">{s.historicalVerification ? "人工核验历史交付" : s.executionMode === "human" ? "执行方式：人工" : "执行方式：Agent"}{s.executionMode==="human"?` · 负责人 ${s.reviewerUserId}`:""}</p>}
                {s.priorCompletion && <div className="space-y-2 text-sm"><p>启动前已完成 · 版本 {s.priorCompletion.version} · 确认人 {s.priorCompletion.by}</p>{s.priorCompletion.jiraEvidence?.reviewResult && <p>Jira 结果描述：{s.priorCompletion.jiraEvidence.reviewResult}</p>}{s.priorCompletion.jiraEvidence?.testResult && <p>Jira 结果描述：{s.priorCompletion.jiraEvidence.testResult}</p>}{s.priorCompletion.passedTests !== undefined && <p>功能测试全部通过：{s.priorCompletion.passedTests} 项</p>}{s.priorCompletion.artifactReferences.map(url=><p key={url}><a className="underline" href={url} target="_blank" rel="noreferrer">已有成果</a></p>)}<a className="underline" href={s.priorCompletion.reviewReference} target="_blank" rel="noreferrer">正式评审／完成依据</a></div>}
                {s.manualDelivery && <div className="space-y-2 text-sm"><p>人工交付版本：{s.manualDelivery.version}</p>{s.manualDelivery.artifactReferences.map(url=><p key={url}><a className="underline" href={url} target="_blank" rel="noreferrer">正式交付材料</a></p>)}</div>}
                {s.jiraKey && <p className="text-sm">{s.jiraKey}</p>}
                {s.message && !(s.state === "waiting" && s.question && deliveryFormalReviewRequest(s, s.question.text)) &&
                  <p className="text-sm">{s.message}</p>}
                {!!s.repairHistory?.length && (
                  <details className="text-sm">
                    <summary>
                      修复历史与原失败证据（{s.repairHistory.length} 轮）
                    </summary>
                    {s.repairHistory.map((cycle) => (
                      <p key={cycle.attempt} className="break-all">
                        第 {cycle.attempt} 轮 ·{" "}
                        <Link
                          className="underline"
                          to={`/issues/${cycle.taskId}`}
                        >
                          原失败测试与记录
                        </Link>{" "}
                        · {cycle.receiptDigest} · 修复 {cycle.defectKey} / 评审{" "}
                        {cycle.reviewKey} / 重测 {cycle.retestKey}
                      </p>
                    ))}
                  </details>
                )}
                {s.receipt && (
                  <div className="text-sm">
                    <a
                      className="underline"
                      href={s.receipt.jiraReference}
                      target="_blank"
                      rel="noreferrer"
                    >
                      查看 Jira 正式交付物
                    </a>
                    <p>
                      产物 {s.receipt.artifacts.length} 个 · Tracker 回执{" "}
                      {s.receipt.trackerReceiptId}
                    </p>
                    {s.stage === "functional-test" &&
                      (s.receipt.testResults ? (
                        <p>
                          被测版本 {s.receipt.testResults.testedVersion} · 用例{" "}
                          {s.receipt.testResults.total}：通过{" "}
                          {s.receipt.testResults.passed} / 失败{" "}
                          {s.receipt.testResults.failed} / 阻塞{" "}
                          {s.receipt.testResults.blocked} / 跳过{" "}
                          {s.receipt.testResults.skipped}
                          。结果来自原生逐条记录，正式验收仍需单独核验。
                        </p>
                      ) : (
                        <p>
                          缺少可对账的测试结果，不能从报告交付推定测试通过。
                        </p>
                      ))}
                    <details>
                      <summary>当前交付指纹与产物</summary>
                      <p className="break-all font-mono text-xs">
                        {s.receiptDigest}
                      </p>
                      {s.receipt.artifacts.map((a) => (
                        <p key={a.path} className="break-all text-xs">
                          {a.downloadUrl ? (
                            <a
                              className="underline"
                              href={a.downloadUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              下载 {a.path}
                            </a>
                          ) : (
                            <span>
                              {a.path}（仅有指纹索引，暂无已核验下载链接）
                            </span>
                          )}{" "}
                          · {a.sha256}
                        </p>
                      ))}
                    </details>
                  </div>
                )}
                {!!s.formalReviewHistory?.length && <details className="text-sm" open>
                  <summary>本节点审签记录</summary>
                  {s.formalReviewHistory.map(result => <p key={result.digest}>
                    {result.decision === "approve" ? "通过" : "退回"} · {result.note} ·{" "}
                    <a className="underline" href={result.reference} target="_blank" rel="noreferrer">查看 Jira 同步记录</a>
                  </p>)}
                </details>}
                {s.question && !s.question.answer && s.state === "waiting" && (
                  <WorkflowAction
                    companyId={companyId}
                    flowId={flow.id}
                    stage={s}
                    action="answer"
                    refresh={() => void workflows.refetch()}
                  />
                )}
                {!s.branchBlocked && s.state === "review" &&
                  (s.requiresReview ??
                    ["design", "test-cases"].includes(s.stage)) &&
                  deliveryReviewDigest(s) &&
                  (!s.seatReviewConfirmation || seatReviewResultPassed(s)) &&
                  !s.review && (
                    <WorkflowAction
                      key={deliveryReviewDigest(s) ?? s.taskId}
                      companyId={companyId}
                      flowId={flow.id}
                      stage={s}
                      action="review"
                      automaticRework={!s.independentNode && flow.config.template?.definition.stages[s.stage].rejectionHandling === "automatic_rework"}
                      refresh={() => void workflows.refetch()}
                    />
                  )}
                {!!s.reworkHistory?.length && <details className="text-sm">
                  <summary>返工与评审记录（{s.reworkHistory.length} 轮）</summary>
                  {s.reworkHistory.map(r=><div key={r.round} className="space-y-2 border-t border-border py-2">
                    <p>第 {r.round} 轮 · {r.rejection.at} · {r.rejection.by}</p>
                    <p>{r.kind === "scope_change" ? "范围变更" : r.kind === "upstream_design" ? "编码反馈设计问题" : "修改要求"}：{r.rejection.note}</p>
                    <a className="underline" href={r.rejection.reference} target="_blank" rel="noreferrer">{r.kind === "scope_change" ? "查看来源主工单" : r.kind === "upstream_design" ? "查看反馈工单" : "查看退回结论"}</a>
                    {r.previous.manualDelivery && <><p>退回版本：{r.previous.manualDelivery.version}</p>{r.previous.manualDelivery.artifactReferences.map(url=><p key={url}><a className="underline" href={url} target="_blank" rel="noreferrer">原交付材料</a></p>)}</>}
                    {r.previous.receipt?.artifacts.map(a=><p key={a.path}>{a.downloadUrl ? <a className="underline" href={a.downloadUrl} target="_blank" rel="noreferrer">{a.path}</a>:a.path} · {a.sha256}</p>)}
                    {r.previous.review && <p>原评审结论：{r.previous.review.decision === "approve" ? "通过（已失效）" : "退回"} · {r.previous.review.note}</p>}
                  </div>)}
                </details>}
                {(flow.state === "blocked" || s.branchBlocked) && s.review?.decision === "reject" && <Rework companyId={companyId} flowId={flow.id} stage={s} refresh={()=>void workflows.refetch()} />}
                {s.review && (
                  <p className="text-sm">
                    {s.review.decision === "approve"
                      ? "本版本正式评审结论已核验"
                      : "本版本评审退回"}{" "}
                    · {s.review.note} ·{" "}
                    <a
                      className="underline"
                      href={s.review.reference}
                      target="_blank"
                      rel="noreferrer"
                    >
                      查看结论
                    </a>
                  </p>
                )}
                {flow.state === "active" && (s.state === "interrupted" || s.recoveryStatus === "reconciliation_required") &&
                  s.stage !== "analysis" &&
                  canManage && (
                    <DeliveryStageRecovery
                      companyId={companyId}
                      flowId={flow.id}
                      taskId={s.taskId}
                      resumeCount={s.resumeCount ?? 0}
                      recoveryStatus={s.recoveryStatus}
                      manualStopRunId={s.recoveryManualStopRunId}
                      manuallyConfirmedRunId={s.recoveryManuallyConfirmedRunId}
                      reconciliationRunId={s.recoveryReconciliationRunId}
                      refresh={() => workflows.refetch()}
                    />
                  )}
              </li>
            ))}
          </ol>
          {!!flow.config.template?.definition.extensions?.length &&
            <DeliveryExtensionResults companyId={companyId} workflowId={flow.id} canManage={canManage}/>}
          {flow.state === "acceptance" && canManage && (flow.config.entryScope || (snapshot.plan.mains?.length ?? 0) < 2) && (
            <WorkflowAction
              companyId={companyId}
              flowId={flow.id}
              fingerprint={flow.config.extensionAcceptanceDigest ?? flow.config.entryScope?.acceptanceDigest ?? flow.fingerprint}
              action="accept"
              refresh={() => void workflows.refetch()}
            />
          )}
          {flow.acceptance && <p className="text-sm">
            验收结论 · {flow.acceptance.note}{" "}
            {flow.acceptance.reference !== "#delivery-workflow" &&
              <a className="underline" href={flow.acceptance.reference} target="_blank" rel="noreferrer">查看验收依据</a>}
          </p>}
        </>
      ) : !expanded ? (
        <p className="text-sm text-muted-foreground">
          尚未启动。{savedPlan.data && "查看交付计划后，授权启动。"}
        </p>
      ) : null}
      {expanded && canShowPlan && !planOpen && (
        <AutomaticDeliveryStart key={snapshot.id} companyId={companyId} snapshot={snapshot} environmentReference={flow?.config.environmentReference} workflow={flow} readOnly={!canOpenPlan} />
      )}
      <Dialog open={planOpen} onOpenChange={setPlanOpen}>
        <DialogContent aria-describedby={undefined}
          className="flex max-h-(--sz-85vh) flex-col overflow-hidden sm:max-w-(--pct-90)"
          onCloseAutoFocus={event => {
            event.preventDefault();
            const target = opener.current?.isConnected && opener.current !== document.body ? opener.current : trigger.current;
            target?.focus({ preventScroll: true });
          }}>
          <DialogTitle>交付计划 · {snapshot.demandNo}</DialogTitle>
          <div className="min-h-0 overflow-auto overscroll-contain">
            {canShowPlan ? <AutomaticDeliveryStart companyId={companyId} snapshot={snapshot} environmentReference={flow?.config.environmentReference}
              workflow={flow} readOnly={!canOpenPlan} generateIfMissing={false} /> :
              <p className="text-sm text-muted-foreground">暂无可查看的交付计划。</p>}
          </div>
        </DialogContent>
      </Dialog>

    </section>
  );
}
function InlineFormalReview({companyId, flowId, stage, refresh}: {
  companyId: string; flowId: string; stage: DeliveryStageRecord; refresh: () => void;
}) {
  const draft = stage.question?.pendingFormalReview;
  const [decision, setDecision] = useState<string>(draft?.decision ?? "");
  const [note, setNote] = useState(draft?.note ?? "");
  const submit = useMutation({
    mutationFn: (importExisting: boolean) => deliveryWorkflowApi.answer(companyId, flowId, {
      taskId: stage.taskId, digest: stage.question!.digest,
      formalReview: importExisting ? {importExisting:true} : {decision,note},
    }),
    onSuccess: refresh,
  });
  const request = deliveryFormalReviewRequest(stage, stage.question!.text)!;
  return <form className="space-y-3 rounded-md border border-border p-3" onSubmit={event=>{
    event.preventDefault();
    submit.mutate(false);
  }}>
    <p className="font-medium">评审 {stage.jiraKey}</p>
    <p className="text-sm text-muted-foreground">本轮产物 {request.artifactName}</p>
    <details className="text-sm"><summary>查看产物版本</summary><p className="break-all">{request.artifactSha256}</p></details>
    <label className="block">评审结论
      <select className={field} value={decision} onChange={e=>setDecision(e.target.value)} required>
        <option value="" disabled>请选择</option>
        <option value="approve">通过</option><option value="reject">退回修改</option>
      </select>
    </label>
    <label className="block">评审意见
      <textarea className={field} value={note} onChange={e=>setNote(e.target.value)} maxLength={2000} required />
    </label>
    {draft && <p role="status">评审意见已保存在 Paperclip，等待同步。</p>}
    {submit.isError && <p role="alert">{submit.error.message}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={submit.isPending}>提交评审并同步 Jira</Button>
      <Button type="button" variant="outline" disabled={submit.isPending} onClick={()=>submit.mutate(true)}>同步已有 Jira 结论</Button>
    </div>
  </form>;
}

function WorkflowAction({
  companyId,
  flowId,
  stage,
  fingerprint,
  action,
  automaticRework = false,
  refresh,
}: {
  companyId: string;
  flowId: string;
  stage?: DeliveryStageRecord;
  fingerprint?: string;
  action: "review" | "accept" | "answer";
  automaticRework?: boolean;
  refresh: () => void;
}) {
  const [note, setNote] = useState(""),
    [decision, setDecision] = useState("approve");
  const manualWork=action==="review"&&stage?.executionMode==="human"&&!stage.reviewWorkKeys;
  const historical = action === "review" && stage?.historicalVerification;
  const confirmSeatReview = action === "review" && stage?.seatReviewConfirmation;
  const [version,setVersion]=useState(""),[materials,setMaterials]=useState(""),[passed,setPassed]=useState("");
  const m = useMutation({
    mutationFn: () =>
      action === "answer"
        ? deliveryWorkflowApi.answer(companyId, flowId, {
            taskId: stage!.taskId,
            digest: stage!.question!.digest,
            answer: note,
          })
        : action === "review"
          ? deliveryWorkflowApi.review(companyId, flowId, {
              taskId: stage!.taskId,
              digest: deliveryReviewDigest(stage!),
              ...(manualWork&&decision==="approve"?{manualDelivery:{version,artifactReferences:materials.split(/\n/).map(x=>x.trim()).filter(Boolean),...(stage?.stage==="functional-test"?{testResults:{total:Number(passed),passed:Number(passed),failed:0,blocked:0,skipped:0}}:{})}}:{}),
              decision,
              note,
            })
          : deliveryWorkflowApi.accept(companyId, flowId, {
              fingerprint,
              note,
            }),
    onSuccess: () => {
      setNote("");
      refresh();
    },
  });
  if (action === "answer" && stage?.question && deliveryFormalReviewRequest(stage, stage.question.text)) {
    return <InlineFormalReview key={stage.question.digest} companyId={companyId} flowId={flowId} stage={stage} refresh={refresh} />;
  }
  if (action === "review" && stage?.seatId && stage.executionMode === "human" && stage.reviewWorkKeys?.length && !historical) {
    return <SeatJiraReview key={deliveryReviewDigest(stage)} companyId={companyId} flowId={flowId} stage={stage} refresh={refresh} />;
  }
  return (
    <form
      className="space-y-3 rounded-md border border-border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        m.mutate();
      }}
    >
      <p className="font-medium">
        {action === "answer"
          ? stage?.question?.text
          : action === "review"
            ? historical ? "核验历史交付" : manualWork ? "登记人工工作单交付" : confirmSeatReview ? "确认席位评审结果" : "核验本版本正式评审结论"
            : "登记正式验收结论"}
      </p>
      {confirmSeatReview && <p className="text-sm text-muted-foreground">
        席位评审结论为通过。请查看当前版本的评审材料后确认或退回。
      </p>}
      {historical && <p className="text-sm text-muted-foreground">
        提交后，平台会核验当前来源工单的历史交付记录。
      </p>}
      {manualWork&&decision==="approve"&&<div className="space-y-2">
        <Input required aria-label="人工交付版本" placeholder="交付版本／提交号／被测构建" value={version} onChange={e=>setVersion(e.target.value)} />
        <textarea required aria-label="人工交付材料" className={field} placeholder="正式交付材料链接，每行一条；请包含交付产物和相关版本说明" value={materials} onChange={e=>setMaterials(e.target.value)} />
        {stage?.stage==="functional-test"&&<><p className="text-sm">{historical ? "测试执行报告须包含逐条记录。全部用例通过后登记被测版本、报告链接和通过数量。" : "仅全部用例通过时登记完成；失败、阻塞或跳过请退回，测试执行报告须包含逐条记录。"}</p><Input required type="number" min="1" max="1000000" aria-label="人工测试通过用例数" value={passed} onChange={e=>setPassed(e.target.value)} placeholder="全部通过用例数" /></>}
      </div>}
      {action === "review" && !historical && (
        <select
          aria-label={manualWork ? "人工办理结果" : "评审结论"}
          className={field}
          value={decision}
          onChange={(e) => setDecision(e.target.value)}
        >
          <option value="approve">{manualWork ? "提交本次交付" : confirmSeatReview ? "确认通过并放行" : "当前版本通过"}</option>
          <option value="reject">{manualWork ? "交付需修改，登记返工要求" : automaticRework ? "退回原执行人修改并重新送审" : "退回并暂停，手动确认后返工"}</option>
        </select>
      )}
      <textarea
        className={field}
        aria-label={action === "answer" ? "人工答复" : "核验说明"}
        required
        maxLength={action === "answer" ? 4000 : 2000}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={
          action === "answer"
            ? "仅回答当前问题，不填写密钥"
            : decision === "reject" ? "填写具体问题、修改要求和重新验收标准" : "说明正式结论、评审版本与核验情况"
        }
      />
      {m.isError && <p role="alert">{m.error.message}</p>}
      <Button type="submit" disabled={m.isPending}>
        {m.isPending
          ? "提交中…"
          : action === "answer"
            ? "答复并续传本机会话"
            : action === "review"
              ? historical ? "登记核验结果" : manualWork ? "登记人工交付完成" : confirmSeatReview ? "提交确认结果" : "登记评审结论"
              : "登记验收完成"}
      </Button>
    </form>
  );
}

function Cancel({
  companyId,
  flowId,
  refresh,
}: {
  companyId: string;
  flowId: string;
  refresh: () => void;
}) {
  const m = useMutation({
    mutationFn: () => deliveryWorkflowApi.cancel(companyId, flowId),
    onSuccess: refresh,
  });
  return (
    <div>
      <Button
        variant="outline"
        disabled={m.isPending}
        onClick={() => m.mutate()}
      >
        停止本条目后续派发与当前执行
      </Button>
      {m.isError && <p role="alert">{m.error.message}</p>}
    </div>
  );
}

function ConfirmStart({
  companyId,
  flowId,
  stage,
  refresh,
}: {
  companyId: string;
  flowId: string;
  stage: DeliveryStageRecord;
  refresh: () => void;
}) {
  const m = useMutation({
    mutationFn: () =>
      deliveryWorkflowApi.confirmStart(companyId, flowId, {
        taskId: stage.taskId,
        inputDigest: stage.inputDigest,
      }),
    onSuccess: refresh,
  });
  return (
    <div>
      <Button
        variant="outline"
        disabled={m.isPending}
        onClick={() => m.mutate()}
      >
        确认启动本阶段
      </Button>
      {m.isError && <p role="alert">{m.error.message}</p>}
    </div>
  );
}

function Rework({companyId,flowId,stage,refresh}:{companyId:string;flowId:string;stage:DeliveryStageRecord;refresh:()=>void}) {
  const mutation=useMutation({mutationFn:()=>deliveryWorkflowApi.rework(companyId,flowId,{taskId:stage.taskId,digest:deliveryReviewDigest(stage)}),onSuccess:refresh});
  return <div className="space-y-2"><Button type="button" disabled={mutation.isPending} onClick={()=>mutation.mutate()}>{mutation.isPending?"提交中…":"按退回意见发起返工"}</Button>{mutation.isError&&<p role="alert">{mutation.error.message}</p>}</div>;
}
