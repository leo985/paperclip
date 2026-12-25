import { seatReviewOptions, jiraReviewDetails, syncDeliveryJiraReview, syncFormalDeliveryComment, deliveryQuestionReply } from "../services/delivery-jira-review-sync.js";
import { deliveryRepairCandidates } from "../services/delivery-entry-scope.js";
import { readDeliveryWorkflowInbox, deliveryWorkflowForTask, deliveryWorkflowParticipant, deliveryWorkflowHref, deliveryWorkflowActions } from "../services/delivery-workflow-actions.js";
import { startAutomaticDeliveryWorkflow } from "../services/delivery-automatic-plan.js";
import { generateAndSaveDeliveryPlan, getSavedDeliveryPlan } from "../services/delivery-plan-previews.js";
import { deliveryJiraCredentials, readDeliveryJiraAssignments, deliverySeatMatchesAssignee } from "../services/delivery-seat-assignment.js";
import {
  readyDeliveryStages,
  deliveryAncestors,
  deliveryDependentClosure,
  isHistoricalDelivery,
  pendingDesignReworkTaskIds,
} from "../services/delivery-graph.js";
import { assertTemplateReviewer } from "../services/delivery-templates.js";
import { recordSeatStopIntent } from "../services/seat-execution-stop.js";
import { DELIVERY_MANUAL_STOP_ACTION, deliveryManualStopConfirmed } from "../services/seat-concurrency.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { markExecutionReconciliation, validateExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  analysisExecutions,
  deliverySnapshots,
  deliveryWorkflows,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  seatExecutionPermits,
  type Db,
} from "@paperclipai/db";
import { z } from "zod";
import {
  DELIVERY_STAGE_MAX_RESUMES,
  type DeliveryStageRecord,
  deliveryWorkflowStartSchema,
  deliveryAutomaticPlanSchema,
  deliveryAutomaticStartSchema,
  deliveryReviewDigest,
  seatReviewResultPassed,
  deliveryFormalReviewRequest,
  deliveryRepairStartSchema,
  deliveryStageReceiptSchema,
  deliveryDesignReworkRequestSchema,
} from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { isSeatManager, seatOwnerId } from "./dsp7-seat-owners.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { containsCredential } from "../services/managed-sessions.js";
import {
  evaluateDeliveryAcceptance,
  assertDeliveryRun,
  deliveryDesignReworkTargets,
  assertWorkflowSource,
  startDeliveryWorkflow,
  startDeliveryRepair,
  workflowAudit,
  deliveryDigest,
  validateStageReceipt,
  publishedAnalysisVersion,
  assertHumanReviewScope,
  assertHistoricalVerificationSource,
  stageKind,
} from "../services/delivery-workflows.js";
import { resolveHarnessRoute } from "../services/harness-execution-routing.js";
const pendingAnswerMessage = "已保存答复，等待原席位领取";
const answeredQuestionMessage = "原席位已领取答复，等待上报进展";
const uuid = z.string().uuid();

async function readRecoveryRuns(db: Db, companyId: string, runIds: string[]) {
  const query = db
    .select({
      run: {
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        finishedAt: heartbeatRuns.finishedAt,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        executionStage: heartbeatRuns.executionStage,
        processPid: heartbeatRuns.processPid,
        processGroupId: heartbeatRuns.processGroupId,
        processStartedAt: heartbeatRuns.processStartedAt,
        externalRunId: heartbeatRuns.externalRunId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      },
      permit: {
        agentId: seatExecutionPermits.agentId,
        taskId: seatExecutionPermits.taskId,
        treeStopVerifiedAt: seatExecutionPermits.treeStopVerifiedAt,
      },
      manuallyConfirmed: deliveryManualStopConfirmed(heartbeatRuns.companyId, heartbeatRuns.agentId, heartbeatRuns.id),
    })
    .from(heartbeatRuns)
    .leftJoin(seatExecutionPermits, and(
      eq(seatExecutionPermits.runId, heartbeatRuns.id),
      eq(seatExecutionPermits.companyId, heartbeatRuns.companyId),
    ))
    .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds)));
  const rows = runIds.length ? await query : [];
  return new Map(rows.map(row => [row.run.id, row]));
}

type RecoveryRuns = Awaited<ReturnType<typeof readRecoveryRuns>>;

function finishedRecoveryRun(stage: DeliveryStageRecord, workflowId: string, runs: RecoveryRuns) {
  const row = stage.runId ? runs.get(stage.runId) : undefined;
  if (!row) return;
  const { run, permit } = row;
  if (run.finishedAt && !["running", "queued", "scheduled_retry"].includes(run.status) &&
      run.agentId === stage.seatId && run.contextSnapshot?.issueId === stage.taskId &&
      run.contextSnapshot?.deliveryWorkflowId === workflowId && run.contextSnapshot?.deliveryDispatchId === stage.dispatchId &&
      (!permit || (permit.agentId === stage.seatId && permit.taskId === stage.taskId))) return row;
}

function recoveryReadiness(stage: DeliveryStageRecord, workflowId: string, runs: RecoveryRuns) {
  if (!stage.runId) return "ready";
  const row = finishedRecoveryRun(stage, workflowId, runs);
  if (!row) return "awaiting_stop";
  const { run, permit } = row;
  if (row.manuallyConfirmed || permit?.treeStopVerifiedAt) return "ready";
  if (permit) return "awaiting_stop";
  return run.status === "failed" && run.errorCode === "setup_failed" && run.executionStage === "preparing" &&
    run.processPid === null && run.processGroupId === null && run.processStartedAt === null && run.externalRunId === null
    ? "failed_before_execution" : "awaiting_stop";
}

function canConfirmRecoveryStop(source: ReturnType<typeof finishedRecoveryRun>) {
  return source && ["cancelled", "failed", "interrupted", "timed_out"].includes(source.run.status);
}

function recoveryStatus(stage: DeliveryStageRecord, workflowId: string, runs: Awaited<ReturnType<typeof readRecoveryRuns>>): DeliveryStageRecord["recoveryStatus"] {
  if ((stage.resumeCount ?? 0) >= DELIVERY_STAGE_MAX_RESUMES) return "limit_reached";
  return recoveryReadiness(stage, workflowId, runs) === "awaiting_stop" ? "awaiting_stop" : "ready";
}

function canReuseRecoveryDispatch(stage: DeliveryStageRecord) {
  return !stage.runId && (stage.state === "queued" ||
    (stage.state === "pending" && (stage.resumeCount ?? 0) > 0));
}

function isRecoveryCandidate(stage: DeliveryStageRecord) {
  return stage.stage !== "analysis" && stage.executionMode !== "human" && !stage.branchBlocked &&
    (stage.state === "interrupted" || (!stage.runId && ["pending", "queued"].includes(stage.state)));
}

function hasReconciliationStopProof(stage: DeliveryStageRecord, workflowId: string, runId: string, runs: Awaited<ReturnType<typeof readRecoveryRuns>>) {
  const source = runs.get(runId);
  const sourceDispatchId = source?.run.contextSnapshot?.deliveryDispatchId;
  if (typeof sourceDispatchId !== "string" || (stage.runId && stage.runId !== runId) ||
      (stage.runId && sourceDispatchId !== stage.dispatchId)) return false;
  return recoveryReadiness({ ...stage, runId, dispatchId: sourceDispatchId }, workflowId, runs) === "ready";
}

const recoveryDecision = z.object({
  runId: uuid,
  outcomeEvidence: z.string().trim().min(20).max(2000),
}).strict();

const reference = z
  .string()
  .url()
  .max(2000)
  .refine((v) => {
    const u = new URL(v);
    return (
      ["http:", "https:"].includes(u.protocol) && !u.username && !u.password
    );
  });
import { listExtensionRuns, retryExtension } from "../services/delivery-extension-runs.js";
export function deliveryWorkflowRoutes(db: Db) {
  const router = Router(),
    base = "/companies/:companyId/delivery-workflows";
  function board(req: Request, manage = false) {
    const c = String(req.params.companyId);
    assertBoard(req);
    assertCompanyAccess(req, c);
    if (manage && !isSeatManager(req, c)) throw forbidden("需要组织管理员权限");
    return c;
  }
  async function projectRecovery(companyId: string, workflowId: string, stage: DeliveryStageRecord): Promise<DeliveryStageRecord> {
    if (!isRecoveryCandidate(stage)) return stage;
    const blocker = await getExecutionBlocker(db, companyId, stage.taskId);
    const runIds = [stage.runId, blocker?.runId].filter((id): id is string => !!id);
    const runs = await readRecoveryRuns(db, companyId, runIds);
    const source = finishedRecoveryRun(stage, workflowId, runs);
    const manualStop: Pick<DeliveryStageRecord, "recoveryManualStopRunId" | "recoveryManuallyConfirmedRunId"> = {};
    if (source?.manuallyConfirmed) manualStop.recoveryManuallyConfirmedRunId = source.run.id;
    else if (source && canConfirmRecoveryStop(source) && stage.state === "interrupted" &&
        (stage.resumeCount ?? 0) < DELIVERY_STAGE_MAX_RESUMES &&
        recoveryReadiness(stage, workflowId, runs) === "awaiting_stop") {
      manualStop.recoveryManualStopRunId = source.run.id;
    }
    if (blocker) {
      const runId = blocker.runId;
      const canReconcile = blocker.cause === "legacy_execution_requires_reconciliation" &&
        blocker.recoveryActionId && runId &&
        (canReuseRecoveryDispatch(stage) || (stage.state === "interrupted" && (stage.resumeCount ?? 0) < DELIVERY_STAGE_MAX_RESUMES)) &&
        hasReconciliationStopProof(stage, workflowId, runId, runs) &&
        !!(await readDeliveryRecoveryAction(db, companyId, stage.taskId, blocker.recoveryActionId));
      return { ...stage, ...manualStop, recoveryStatus: "reconciliation_required",
        message: blocker.cause === "legacy_execution_requires_reconciliation"
          ? "旧运行结果待核验。平台已暂停派发。"
          : "执行保护已暂停派发，请核对任务的当前执行记录。",
        ...(canReconcile ? { recoveryReconciliationRunId: runId } : {}),
      };
    }
    if (stage.state !== "interrupted") return stage;
    return { ...stage, ...manualStop, recoveryStatus: recoveryStatus(stage, workflowId, runs) };
  }
  async function readDeliveryRecoveryAction(store: Db, companyId: string, taskId: string, actionId: string, lock = false) {
    const query = store.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.id, actionId),
      eq(issueRecoveryActions.sourceIssueId, taskId),
      eq(issueRecoveryActions.status, "resolved"),
      eq(issueRecoveryActions.cause, "legacy_execution_requires_reconciliation"),
      sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
    ));
    const [action] = await (lock ? query.for("update") : query);
    return action;
  }
  async function record(req: Request) {
    const c = board(req);
    if (!uuid.safeParse(req.params.workflowId).success)
      throw badRequest("流程编号无效");
    const [f] = await db
      .select()
      .from(deliveryWorkflows)
      .where(
        and(
          eq(deliveryWorkflows.companyId, c),
          eq(deliveryWorkflows.id, String(req.params.workflowId)),
        ),
      );
    if (
      !f ||
      (!isSeatManager(req, c) &&
        !f.stages.some(
          (s) =>
            s.ownerUserId === req.actor.userId ||
            s.reviewerUserId === req.actor.userId,
        ))
    )
      throw notFound("交付流程不存在或未获授权");
    return f;
  }
  router.get(base + "/seats", async (req, res) => {
    const c = board(req);
    const rows = await db.select().from(agents).where(eq(agents.companyId, c));
    let source: typeof deliverySnapshots.$inferSelect | undefined;
    if(req.query.snapshotId!==undefined){
      const parsed=uuid.safeParse(req.query.snapshotId);if(!parsed.success)throw badRequest("请选择条目版本");
      [source]=await db.select().from(deliverySnapshots).where(and(eq(deliverySnapshots.companyId,c),eq(deliverySnapshots.id,parsed.data)));
      if(!source)throw notFound("条目版本不存在");
    }
    let keys=source?.plan.items.filter(i=>i.parentKey).map(i=>i.key)??[];
    if(req.query.jiraKeys!==undefined){
      if(!source || typeof req.query.jiraKeys!=="string")throw badRequest("请选择条目及待匹配工单");
      keys=req.query.jiraKeys.split(",").filter(Boolean);
      if(keys.length>3||keys.some(key=>!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)))throw badRequest("修复链最多查询三张有效工单");
    }
    const assignments=source ? await readDeliveryJiraAssignments(db,c,source.projectId,keys) : new Map();

    res.json(
      rows
        .filter(
          (a) =>
            a.adapterConfig.dsp7Transport === "outbound" &&
            seatOwnerId(a.adapterConfig.dsp7Seat as Record<string, unknown>),
        )
        .map((a) => {
          const presence = a.adapterConfig.dsp7SeatPresence as
            | { lastSeenAt?: string; capabilities?: string[] }
            | undefined;
          const domains = ["analysis", "development", "qa"].flatMap((kind) => {
            try {
              const route = resolveHarnessRoute(a, {
                runId: a.id,
                taskId: a.id,
                kind: kind as "analysis" | "development" | "qa",
                required: true,
              });
              return route ? [{ kind, roles: route.capability.roles }] : [];
            } catch {
              return [];
            }
          });
          return {
            id: a.id,
            name: a.name,
            dispatchProjectId: (a.adapterConfig.dsp7JiraDispatch as { projectId?: string } | undefined)?.projectId,
            ...(source ? {jiraKeys:[...assignments.entries()].filter(([,assignment])=>deliverySeatMatchesAssignee(a,source!.projectId,assignment)).map(([key])=>key)} : {}),
            domains,
            online:
              !!presence?.lastSeenAt &&
              Date.now() - Date.parse(presence.lastSeenAt) < 90000,
            clientReady: !!presence?.capabilities?.includes("delivery-flow-v1"),
            orderedReviewReady: !!presence?.capabilities?.includes("delivery-work-review-v1"),
          };
        }),
    );
  });
  router.get(base, async (req, res) => {
    const c = board(req);
    const snapshotId = uuid.safeParse(req.query.snapshotId);
    if (!snapshotId.success) throw badRequest("请选择条目版本");
    const [snapshot] = await db
      .select()
      .from(deliverySnapshots)
      .where(
        and(
          eq(deliverySnapshots.companyId, c),
          eq(deliverySnapshots.id, snapshotId.data),
        ),
      );
    if (!snapshot) throw notFound("条目不存在");
    const rows = await db
      .select()
      .from(deliveryWorkflows)
      .where(
        and(
          eq(deliveryWorkflows.companyId, c),
          eq(deliveryWorkflows.projectId, snapshot.projectId),
          eq(deliveryWorkflows.demandNo, snapshot.demandNo),
        ),
      );
    res.setHeader("Cache-Control", "no-store");
    const visible = rows.filter(
        (f) =>
          isSeatManager(req, c) ||
          f.stages.some(
            (s) =>
              s.ownerUserId === req.actor.userId ||
              s.reviewerUserId === req.actor.userId,
          ),
    );
    res.json(await Promise.all(visible.map(async flow => ({
      ...flow,
      stages: flow.state === "active" ? await Promise.all(flow.stages.map(stage => projectRecovery(c, flow.id, stage))) : flow.stages,
    }))));
  });
  router.get(base + "/pending-actions", async (req,res)=>{
    const c=board(req),manager=isSeatManager(req,c);
    const scope=req.query.scope??"mine";
    if(scope!=="mine"&&scope!=="company")throw badRequest("待办范围无效");
    if(scope==="company"&&!manager)throw forbidden("需要组织管理员权限");
    res.setHeader("Cache-Control","no-store");
    res.json(await readDeliveryWorkflowInbox(db,c,req.actor.userId??"local-board",scope==="company",manager));
  });
  router.get(base + "/for-task/:taskId", async(req,res)=>{
    const c=board(req);if(!uuid.safeParse(req.params.taskId).success)throw badRequest("任务编号无效");
    const flow=await deliveryWorkflowForTask(db,c,String(req.params.taskId));
    const manager=isSeatManager(req,c);
    if(flow&&!manager&&!deliveryWorkflowParticipant(flow,req.actor.userId??"local-board"))throw notFound("交付流程不存在或未获授权");
    const stage=flow?.stages.find(s=>s.taskId===req.params.taskId);
    res.setHeader("Cache-Control","no-store");
    if (!flow || !stage) { res.json(null); return; }
    const projected = flow.state === "active" ? await projectRecovery(c, flow.id, stage) : stage;
    const canRecover = manager && !!projected.recoveryStatus;
    res.json({workflowId:flow.id,demandNo:flow.demandNo,state:flow.state,stage:projected,canRecover,href:deliveryWorkflowHref(flow,stage.taskId),actions:deliveryWorkflowActions(flow).filter(a=>a.taskId===stage.taskId&&a.ownerUserId===(req.actor.userId??"local-board")&&(manager||!["accept","recovery"].includes(a.kind)))});
  });
  router.get(base + "/plan", async (req, res) => {
    const c = board(req, true);
    const snapshotId = uuid.safeParse(req.query.snapshotId);
    if (!snapshotId.success) throw badRequest("请选择条目版本");
    res.setHeader("Cache-Control", "no-store");
    res.json(await getSavedDeliveryPlan(db, c, snapshotId.data));
  });
  router.get(base + "/:workflowId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const flow = await record(req);
    res.json(flow.state === "active" ? {
      ...flow, stages: await Promise.all(flow.stages.map(stage => projectRecovery(flow.companyId, flow.id, stage))),
    } : flow);
  });
  router.post(base + "/plan", async (req, res) => {
    const c = board(req, true);
    const p = deliveryAutomaticPlanSchema.safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data))) throw badRequest("自动计划参数无效或包含凭据");
    res.setHeader("Cache-Control", "no-store");
    res.json((await generateAndSaveDeliveryPlan(db, c, req.actor.userId ?? "local-board", p.data)).plan);
  });
  router.post(base + "/plan/initial", async (req, res) => {
    const c = board(req, true);
    const p = deliveryAutomaticPlanSchema.safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data))) throw badRequest("自动计划参数无效或包含凭据");
    res.setHeader("Cache-Control", "no-store");
    res.json(await generateAndSaveDeliveryPlan(db, c, req.actor.userId ?? "local-board", p.data, true));
  });
  router.post(base + "/automatic-start", async (req, res) => {
    const c = board(req, true);
    const p = deliveryAutomaticStartSchema.safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data))) throw badRequest("请查看计划并明确授权启动，参数不能包含凭据");
    res.status(201).json(await startAutomaticDeliveryWorkflow(db, c, req.actor.userId ?? "local-board", p.data));
  });
  router.post(base, async (req, res) => {
    const c = board(req, true);
    const p = deliveryWorkflowStartSchema.safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest(
        "请按模板配置真实工作单、评审关联和执行席位；测试阶段需提供环境引用，不能包含凭据",
      );
    res
      .status(201)
      .json(
        await startDeliveryWorkflow(
          db,
          c,
          req.actor.userId ?? "local-board",
          p.data,
        ),
      );
  });
  router.post(base + "/:workflowId/answer", async (req, res) => {
    const f = await record(req);
    const p = z
      .object({
        taskId: uuid,
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        answer: z.string().trim().min(1).max(4000).optional(),
        formalReview: z.union([
          z.object({decision:z.enum(["approve","reject"]),note:z.string().trim().min(1).max(2000)}).strict(),
          z.object({importExisting:z.literal(true)}).strict(),
        ]).optional(),
      })
      .strict()
      .refine(value => !!value.answer !== !!value.formalReview)
      .safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest("请填写当前问题的答复，不要填写凭据");
    const syncError = await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      const s = fresh.stages.find((s) => s.taskId === p.data.taskId);
      if (
        fresh.state !== "active" ||
        !s?.question ||
        s.question.digest !== p.data.digest ||
        s.question.answer ||
        s.state !== "waiting"
      )
        throw conflict("问题版本已变化或已答复");
      if (
        !isSeatManager(req, f.companyId) &&
        s.ownerUserId !== req.actor.userId
      )
        throw forbidden("需要席位负责人或管理员答复");
      const scope = await assertDeliveryRun(
        tx as unknown as Db,
        f.companyId,
        s.seatId,
        s.runId!,
      );
      if (scope.run.status !== "running")
        throw conflict("会话已结束，请刷新后处理当前阶段");
      const formalRequest = deliveryFormalReviewRequest(s, s.question.text);
      if (formalRequest && !p.data.formalReview)
        throw badRequest("请通过本节点的审签表单提交或同步已有结论");
      let formalReview: NonNullable<DeliveryStageRecord["formalReviewHistory"]>[number] | undefined;
      if (p.data.formalReview) {
        if (!formalRequest || !req.actor.userId || s.ownerUserId !== req.actor.userId)
          throw forbidden("仅当前评审席位负责人可以提交正式结论");
        let result: Awaited<ReturnType<typeof syncFormalDeliveryComment>>;
        try {
          result = await syncFormalDeliveryComment(tx as unknown as Db, fresh.companyId, fresh.projectId, s,
            req.actor.userId, formalRequest, s.question.digest, p.data.formalReview);
        } catch (error) {
          if (!(error instanceof HttpError) || !("decision" in p.data.formalReview)) throw error;
          s.question.pendingFormalReview = {...p.data.formalReview,by:req.actor.userId,at:new Date().toISOString()};
          await tx.update(deliveryWorkflows).set({stages:fresh.stages,updatedAt:new Date()}).where(eq(deliveryWorkflows.id,f.id));
          await workflowAudit(tx as unknown as Db,f.companyId,req.actor.userId,"delivery.formal_review.saved_pending_sync",f.id,
            {taskId:s.taskId,digest:s.question.digest,decision:p.data.formalReview.decision});
          return error;
        }
        if (containsCredential(result.note)) throw badRequest("Jira 评审评论可能包含凭据，请先处理原评论");
        formalReview = {decision:result.decision,note:result.note,reference:result.reference,digest:s.question.digest,
          by:req.actor.userId,at:new Date().toISOString()};
        s.formalReviewHistory = [...(s.formalReviewHistory ?? []),formalReview];
      }
      s.question = {
        ...s.question,
        answer: formalReview?.reference ?? p.data.answer!,
        receivedByRunId: null,
        by: req.actor.userId ?? "local-board",
        at: new Date().toISOString(),
      };
      delete s.question.pendingFormalReview;
      s.state = "waiting";
      s.message = pendingAnswerMessage;
      await tx
        .update(deliveryWorkflows)
        .set({ stages: fresh.stages, message: s.message, updatedAt: new Date() })
        .where(eq(deliveryWorkflows.id, f.id));
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        s.question.by!,
        "delivery.question.answered",
        f.id,
        {
          taskId: s.taskId,
          digest: p.data.digest,
          question: s.question.text,
          answer: s.question.answer,
          ...(formalReview ? {formalReview, method:"seat-jira-comment-sync"} : {}),
          runId: s.runId,
        },
      );
    });
    if (syncError) throw syncError;
    res.json({ received: true });
  });
  router.get(base + "/:workflowId/review-options", async (req, res) => {
    const f = await record(req);
    const query = z.object({ taskId: uuid, q: z.string().trim().max(100).default("") }).safeParse(req.query);
    if (!query.success) throw badRequest("评审任务或搜索词无效");
    const stage = f.stages.find(s => s.taskId === query.data.taskId);
    if (f.state !== "active" || stage?.state !== "review" || stage.executionMode !== "human" ||
        !stage.reviewWorkKeys?.length || !stage.seatId || stage.historicalVerification ||
        !req.actor.userId || req.actor.userId !== stage.reviewerUserId) throw forbidden("请由当前指定评审人查看 Jira 评审选项");
    res.set("Cache-Control", "no-store");
    res.json(await seatReviewOptions(db, f.companyId, f.projectId, stage, req.actor.userId, query.data.q));
  });
  router.post(base + "/:workflowId/review", async (req, res) => {
    const f = await record(req),
      p = z
        .object({
          taskId: uuid,
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          decision: z.enum(["approve", "reject"]),
          reference: reference.optional(),
          jiraReview: jiraReviewDetails.optional(),
          note: z.string().trim().min(1).max(2000),
          manualDelivery: z.object({
            version: z.string().trim().min(1).max(500),
            artifactReferences: z.array(reference).min(1).max(20),
            testResults: z.object({total:z.number().int().positive().max(1000000),passed:z.number().int().nonnegative(),failed:z.number().int().nonnegative(),blocked:z.number().int().nonnegative(),skipped:z.number().int().nonnegative()}).strict().optional(),
          }).strict().optional(),
        })
        .strict()
        .safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest("请填写当前版本的评审结果和说明");
    await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      const s = fresh.stages.find((s) => s.taskId === p.data.taskId);
      // A lost HTTP response can arrive after both Jira and this transaction committed.
      if (p.data.jiraReview && s?.executionMode === "human" && s.review?.by === req.actor.userId &&
          s.reviewerUserId === req.actor.userId && s.review?.digest === p.data.digest &&
          s.review.decision === p.data.decision && s.review.note === p.data.note) return;
      if (
        fresh.state !== "active" ||
        !s ||
        s.state !== "review" ||
        deliveryReviewDigest(s) !== p.data.digest ||
        s.review
      )
        throw conflict("当前交付版本或评审状态已变化，请刷新");
      if (fresh.config.template) {
        if (
          !s.requiresReview ||
          s.reviewerUserId !== (req.actor.userId ?? "local-board")
        )
          throw forbidden("请由模板指定的审核人处理");
        await assertTemplateReviewer(
          tx as unknown as Db,
          f.companyId,
          s.reviewerUserId,
        );
      } else if (
        !isSeatManager(req, f.companyId) &&
        s.ownerUserId !== req.actor.userId
      )
        throw forbidden("只有该席位负责人或管理员可以核验评审");
      let formalReference = p.data.reference;
      if (s.seatReviewConfirmation) {
        if (!seatReviewResultPassed(s)) throw conflict("当前席位评审尚未提交通过结论");
        if (p.data.manualDelivery || p.data.jiraReview)
          throw badRequest("请确认当前席位评审结果");
        formalReference = s.receipt!.jiraReference;
      }
      if (p.data.jiraReview && (s.executionMode !== "human" || !s.reviewWorkKeys?.length || !s.seatId || s.historicalVerification || p.data.manualDelivery || formalReference))
        throw badRequest("仅当前人工独立评审席位可以同步 Jira");
      if (s.executionMode === "human") {
        if (s.reviewWorkKeys?.length && s.seatId && !s.historicalVerification && !p.data.jiraReview && !formalReference)
          throw badRequest("请使用独立评审表单同步正式结论");
        const latest = await assertHumanReviewScope(tx as unknown as Db,fresh,s);
        if (p.data.jiraReview)
          formalReference = await syncDeliveryJiraReview(tx as unknown as Db,f.companyId,f.projectId,s,req.actor.userId!,p.data.decision,p.data.note,p.data.digest,p.data.jiraReview);
        if (s.independentNode) {
          formalReference ??= "/issues/" + s.taskId;
        } else if (!formalReference) {
          if (!s.jiraKey) throw conflict("人工交付节点缺少来源工单");
          const {origin} = await deliveryJiraCredentials(tx as unknown as Db, f.companyId, f.projectId);
          formalReference = origin + "/browse/" + s.jiraKey;
        }
        const formal = s.independentNode ? null : new URL(formalReference);
        if (formal && formal.pathname !== "/browse/" + s.jiraKey)
          throw conflict("请引用当前真实评审工单的正式结论链接");
        if (s.historicalVerification) {
          if (p.data.decision !== "approve")
            throw conflict("历史交付只登记已核验的正式结论");
          await assertHistoricalVerificationSource(tx as unknown as Db, fresh, s, latest, formal!);
        }
        if(p.data.decision==="approve") {
          if (!s.reviewWorkKeys) {
            if (!p.data.manualDelivery) throw badRequest("人工工作单须填写交付版本和正式材料链接");
            const previous=s.reworkHistory?.flatMap(r=>r.previous.manualDelivery?[r.previous.manualDelivery]:[])??[];
            if(previous.some(old=>old.version===p.data.manualDelivery!.version))throw conflict("返工后请登记新交付版本，不能沿用退回版本");
            const result=p.data.manualDelivery.testResults;
            if(s.stage==="functional-test" && (!result || result.total!==result.passed+result.failed+result.blocked+result.skipped || result.passed!==result.total)) throw conflict("人工功能测试须登记可对账的全部通过结果；失败、阻塞或跳过时不能放行");
            if(s.stage!=="functional-test" && result) throw badRequest("仅功能测试可登记测试结果");
            s.manualDelivery=p.data.manualDelivery;
          } else if(p.data.manualDelivery) throw badRequest("评审节点仅登记正式评审结论");
          s.state="done";
          await tx.update(issues).set({status:"done",completedAt:new Date(),updatedAt:new Date()}).where(and(eq(issues.id,s.taskId),eq(issues.companyId,f.companyId)));
        }
      } else {
        await assertDeliveryRun(tx as unknown as Db,f.companyId,s.seatId,s.runId!);
        formalReference ??= "/issues/" + s.taskId;
      }
      s.review = {
        decision: p.data.decision, digest: p.data.digest, reference: formalReference!, note: p.data.note,
        by: req.actor.userId ?? "local-board",
        at: new Date().toISOString(),
      };
      const automaticRework = !s.independentNode && fresh.config.template?.definition.stages[s.stage].rejectionHandling === "automatic_rework";
      const pauses = p.data.decision === "reject" && !automaticRework;
      if (pauses && fresh.config.entryScope && s.parentKey) s.branchBlocked = true;
      await tx
        .update(deliveryWorkflows)
        .set({
          stages: fresh.stages,
          state: pauses && !s.branchBlocked ? "blocked" : "active",
          message:
            p.data.decision === "reject"
              ? (automaticRework ? "评审退回，等待调度原执行人修改：" : "评审退回，已暂停，等待手动发起返工：") + p.data.note
              : "当前版本评审已核验，等待推进",
          updatedAt: new Date(),
        })
        .where(eq(deliveryWorkflows.id, f.id));
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        req.actor.userId ?? "local-board",
        "delivery.stage.reviewed",
        f.id,
        { ...p.data, reference: formalReference, method: s.seatReviewConfirmation ? "seat-review-confirmation" : p.data.jiraReview ? "seat-jira-sync" : p.data.reference ? "manual-attestation" : "paperclip", automaticReadback: !!p.data.jiraReview },
      );
    });
    res.json({ received: true });
  });
  router.post(base + "/:workflowId/rework", async (req, res) => {
    const f = await record(req);
    const parsed=z.object({taskId:uuid,digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(req.body);
    if(!parsed.success)throw badRequest("请指定当前退回的评审版本");
    await db.transaction(async tx=>{
      const [fresh]=await tx.select().from(deliveryWorkflows).where(and(eq(deliveryWorkflows.id,f.id),eq(deliveryWorkflows.companyId,f.companyId))).for("update");
      const stage=fresh.stages.find(s=>s.taskId===parsed.data.taskId);
      if((fresh.state!=="blocked" && !(fresh.state === "active" && stage?.branchBlocked))||stage?.review?.decision!=="reject"||deliveryReviewDigest(stage)!==parsed.data.digest)throw conflict("退回状态或版本已变化，请刷新");
      if(!isSeatManager(req,f.companyId)&&stage.review.by!==req.actor.userId)throw forbidden("请由原评审人或组织管理员发起返工");
      await assertWorkflowSource(tx as unknown as Db,fresh,stage);
      if(stage.reviewerUserId)await assertTemplateReviewer(tx as unknown as Db,f.companyId,stage.reviewerUserId);
      delete stage.branchBlocked;
      await tx.update(deliveryWorkflows).set({stages:fresh.stages,state:"active",message:"已确认返工，等待旧进程停止核验后派回原执行人",updatedAt:new Date()}).where(eq(deliveryWorkflows.id,f.id));
      await workflowAudit(tx as unknown as Db,f.companyId,req.actor.userId??"local-board","delivery.review.rework.requested",f.id,parsed.data);
    });
    res.json({received:true});
  });
  router.get(base + "/:workflowId/extensions", async (req, res) => {
    const flow = await record(req);
    res.json(await listExtensionRuns(db, flow));
  });
  router.post(base + "/:workflowId/extensions/:runId/retry", async (req, res) => {
    const flow = await record(req);
    board(req, true);
    const input = z.object({ requestId: z.string().uuid(), expectedInputDigest: z.string().regex(/^[a-f0-9]{64}$/),
      reason: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
    if (!input.success || !uuid.safeParse(req.params.runId).success || containsCredential(input.data.reason)) throw badRequest("重检请求无效");
    await retryExtension(db, flow.companyId, flow.id, String(req.params.runId), req.actor.userId ?? "local-board", input.data);
    res.json({ received: true });
  });
  router.post(base + "/:workflowId/accept", async (req, res) => {
    const f = await record(req);
    board(req, true);
    const p = z
      .object({
        reference: reference.optional(),
        note: z.string().trim().min(1).max(2000),
        fingerprint: z.string(),
      })
      .strict()
      .safeParse(req.body);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest("请提供正式验收结论");
    await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      if (
        fresh.state !== "acceptance" ||
        (fresh.config.extensionAcceptanceDigest ?? (fresh.config.entryScope ? fresh.config.entryScope.acceptanceDigest : fresh.fingerprint)) !== p.data.fingerprint ||
        fresh.stages.some((s) => s.state !== "done")
      )
        throw conflict("尚未满足验收条件或输入已变化");
      await assertWorkflowSource(tx as unknown as Db, fresh, undefined, true);
      const gate = await evaluateDeliveryAcceptance(tx as unknown as Db, fresh, false);
      if (gate.reason || gate.digest !== fresh.config.extensionAcceptanceDigest) throw conflict(gate.reason ?? "扩展检查结果已变化，请刷新");
      const acceptance = {
        ...(gate.digest ? { extensionDigest: gate.digest } : {}),
        reference: p.data.reference ?? "#delivery-workflow",
        note: p.data.note,
        by: req.actor.userId ?? "local-board",
        at: new Date().toISOString(),
      };
      await tx
        .update(deliveryWorkflows)
        .set({
          state: "completed",
          acceptance,
          message: "已登记正式验收结论",
          updatedAt: new Date(),
        })
        .where(eq(deliveryWorkflows.id, f.id));
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        acceptance.by,
        "delivery.workflow.accepted",
        f.id,
        { ...acceptance, method: p.data.reference ? "manual-attestation" : "paperclip" },
      );
    });
    res.json({ received: true });
  });
  router.post(base + "/:workflowId/cancel", async (req, res) => {
    const f = await record(req);
    board(req, true);
    const runs: Array<{ runId: string; seatId: string; taskId: string }> = [];
    await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      if (["completed", "cancelled"].includes(fresh.state))
        throw conflict("流程已结束");
      for (const stage of fresh.stages) {
        if (stage.state === "done") continue;
        let runId = stage.runId;
        if (stage.stage === "analysis") {
          const [a] = await tx
            .select()
            .from(analysisExecutions)
            .where(eq(analysisExecutions.id, stage.taskId));
          runId = a.activeRunId;
        }
        if (runId) {
          const [agent] = await tx
            .select()
            .from(agents)
            .where(
              and(
                eq(agents.id, stage.seatId),
                eq(agents.companyId, f.companyId),
              ),
            );
          await recordSeatStopIntent(
            tx as unknown as Db,
            agent,
            runId,
            stage.taskId,
          );
          runs.push({ runId, seatId: stage.seatId, taskId: stage.taskId });
        }
        await tx
          .update(issues)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(issues.id, stage.taskId));
      }
      await tx
        .update(deliveryWorkflows)
        .set({
          state: "cancelled",
          message: "已停止后续派发；本机退出以进程树回执为准",
          updatedAt: new Date(),
        })
        .where(eq(deliveryWorkflows.id, f.id));
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        req.actor.userId ?? "local-board",
        "delivery.workflow.cancelled",
        f.id,
        { runs },
      );
    });
    for (const run of runs)
      await heartbeatService(db).cancelRun(
        run.runId,
        "Delivery workflow cancelled",
        { resultJson: { cancelledByActorType: "user" } },
      );
    res.json({ received: true, executionStopVerified: false });
  });
  router.post(base + "/:workflowId/automatic-repair/recheck", async (req,res)=>{
    const f=await record(req);board(req,true);
    const parsed=z.object({expectedReceiptDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(req.body);
    if(!parsed.success) throw badRequest("请指定当前失败版本");
    await db.transaction(async tx=>{
      const [fresh]=await tx.select().from(deliveryWorkflows).where(and(eq(deliveryWorkflows.companyId,f.companyId),eq(deliveryWorkflows.id,f.id))).for("update");
      const failed=deliveryRepairCandidates(fresh.stages, !!fresh.config.entryScope).find(s=>s.receiptDigest===parsed.data.expectedReceiptDigest);
      if(fresh.state!==(fresh.config.entryScope ? "active" : "blocked") || !fresh.config.automaticRepairAuthorized || !failed?.automaticRepair || failed.receiptDigest!==parsed.data.expectedReceiptDigest) throw conflict("失败版本或自动修复状态已变化");
      await assertWorkflowSource(tx as unknown as Db,fresh,failed);
      if(!failed.automaticRepair.operations.length) delete failed.automaticRepair;
      else {failed.automaticRepair.status="provisioning";delete failed.automaticRepair.message;}
      await tx.update(deliveryWorkflows).set({stages:fresh.stages,message:"已请求重新核对自动修复；不重复提交结果不确定的建单",updatedAt:new Date()}).where(eq(deliveryWorkflows.id,f.id));
      await workflowAudit(tx as unknown as Db,f.companyId,req.actor.userId??"local-board","delivery.automatic_repair.recheck_requested",f.id,parsed.data);
    });res.json({received:true});
  });
  router.post(base + "/:workflowId/repair", async (req, res) => {
    const flow = await record(req);
    board(req, true);
    const parsed = deliveryRepairStartSchema.safeParse(req.body);
    if (!parsed.success)
      throw badRequest("请指定当前失败版本、独立修复和评审席位及三个真实工单");
    res.json(
      await startDeliveryRepair(
        db,
        flow.companyId,
        req.actor.userId ?? "local-board",
        flow.id,
        parsed.data,
      ),
    );
  });
  // No silent rerun after failure: operator may explicitly resume the same native directory only after tree-stop verification.
  router.post(base + "/:workflowId/confirm-start", async (req, res) => {
    const f = await record(req),
      parsed = z
        .object({
          taskId: uuid,
          inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .safeParse(req.body);
    if (!parsed.success) throw badRequest("请提交有效的阶段编号和输入版本");
    const input = parsed.data;
    await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      const stage = readyDeliveryStages(fresh.stages).find(
        (s) => s.taskId === input.taskId,
      );
      if (
        fresh.state !== "active" ||
        !stage ||
        stage.startMode !== "confirmation" ||
        stage.runId ||
        stage.startApprovedBy ||
        stage.inputDigest !== input.inputDigest
      )
        throw conflict("阶段状态已变化或前置尚未完成");
      if (
        !isSeatManager(req, f.companyId) &&
        stage.ownerUserId !== req.actor.userId
      )
        throw forbidden("只有席位负责人或管理员可以确认启动");
      await assertWorkflowSource(tx as unknown as Db, fresh, stage);
      stage.startApprovedBy = req.actor.userId ?? "local-board";
      await tx
        .update(deliveryWorkflows)
        .set({ stages: fresh.stages, updatedAt: new Date() })
        .where(eq(deliveryWorkflows.id, f.id));
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        stage.startApprovedBy,
        "delivery.stage.start_confirmed",
        f.id,
        { taskId: stage.taskId, inputDigest: stage.inputDigest },
      );
    });
    res.json({ received: true });
  });
  router.post(base + "/:workflowId/confirm-stop", async (req, res) => {
    const flow = await record(req);
    board(req, true);
    const parsed = z.object({ taskId: uuid, runId: uuid, confirmed: z.literal(true) }).strict().safeParse(req.body);
    if (!parsed.success) throw badRequest("请选择旧运行并明确确认已在本机核实停止");
    const { taskId, runId } = parsed.data;
    await db.transaction(async tx => {
      const [fresh] = await tx.select().from(deliveryWorkflows)
        .where(and(eq(deliveryWorkflows.companyId, flow.companyId), eq(deliveryWorkflows.id, flow.id))).for("update");
      const stage = fresh?.stages.find(stage => stage.taskId === taskId);
      if (fresh?.state !== "active" || !stage || stage.state !== "interrupted" ||
          stage.runId !== runId || !isRecoveryCandidate(stage) ||
          (stage.resumeCount ?? 0) >= DELIVERY_STAGE_MAX_RESUMES) {
        throw conflict("旧运行或节点状态已变化，请刷新后核对");
      }
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${stage.seatId + ":seat-commands"}, 0))`);
      const [task] = await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, flow.companyId), eq(issues.id, taskId))).for("update");
      if (!task) throw conflict("原工单已不存在，请刷新后核对");
      const runs = await readRecoveryRuns(tx as unknown as Db, flow.companyId, [runId]);
      const source = finishedRecoveryRun(stage, flow.id, runs);
      if (!source || !canConfirmRecoveryStop(source)) throw conflict("旧运行尚未中断结束或归属无法核实");
      if (recoveryReadiness(stage, flow.id, runs) !== "awaiting_stop") return;
      const [active] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, flow.companyId),
        inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
        sql`(${heartbeatRuns.nativeIssueId} = ${taskId} or ${heartbeatRuns.contextSnapshot}->>'issueId' = ${taskId}
          or ${heartbeatRuns.contextSnapshot}->>'taskId' = ${taskId})`,
      )).limit(1);
      if (active) throw conflict("该工单还有活动运行，请先核对当前执行");
      if (source.permit) {
        await tx.update(seatExecutionPermits).set({ revokedAt: new Date(), stopReason: "delivery_manual_stop_confirmed" })
          .where(and(eq(seatExecutionPermits.companyId, flow.companyId), eq(seatExecutionPermits.agentId, stage.seatId),
            eq(seatExecutionPermits.runId, runId), isNull(seatExecutionPermits.revokedAt)));
      }
      await tx.insert(activityLog).values({
        companyId: flow.companyId, agentId: stage.seatId, actorType: "user", actorId: req.actor.userId ?? "local-board",
        action: DELIVERY_MANUAL_STOP_ACTION, entityType: "heartbeat_run", entityId: runId, runId,
        details: { workflowId: flow.id, taskId, dispatchId: stage.dispatchId, confirmation: "operator_checked_seat", actionOutcome: "unknown" },
      });
    });
    res.json({ received: true });
  });
  router.post(base + "/:workflowId/retry", async (req, res) => {
    const f = await record(req);
    board(req, true);
    const parsed = z
      .object({ taskId: uuid.optional(), reconciliation: recoveryDecision.optional() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success || (parsed.data.reconciliation && (!parsed.data.taskId ||
        containsCredential(parsed.data.reconciliation.outcomeEvidence)))) throw badRequest("阶段编号或核验依据无效");
    const input = parsed.data;
    const { randomUUID } = await import("node:crypto");
    await db.transaction(async (tx) => {
      const [fresh] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, f.id))
        .for("update");
      const s = fresh.stages.find((s) =>
        input.taskId ? s.taskId === input.taskId : s.state !== "done",
      );
      if (
        fresh.state !== "active" ||
        !s ||
        pendingDesignReworkTaskIds(fresh.stages).has(s.taskId) ||
        !isRecoveryCandidate(s) ||
        (s.state !== "interrupted" && !(input.reconciliation && canReuseRecoveryDispatch(s)))
      )
        throw conflict("仅中断阶段可恢复；分析任务请在分析页面恢复");
      const reuse = canReuseRecoveryDispatch(s);
      if (!reuse && (s.resumeCount ?? 0) >= DELIVERY_STAGE_MAX_RESUMES)
        throw conflict(`本阶段已达到 ${DELIVERY_STAGE_MAX_RESUMES} 次恢复上限，请人工排查并重新规划交付`);
      const store = tx as unknown as Db;
      const actorId = req.actor.userId ?? "local-board";
      // A skipped wake did not create a run. Reuse its key so an in-flight tick
      // and the next scheduled tick still refer to the same delivery grant.
      const dispatchId = reuse ? s.dispatchId : randomUUID();
      let failedBeforeExecution = false;
      if (s.runId || input.reconciliation) {
        // Serialize with permit issuance before deciding whether a seat could have started.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${s.seatId + ":seat-commands"}, 0))`);
      }
      if (s.runId) {
        const readiness = recoveryReadiness(s, f.id, await readRecoveryRuns(tx as unknown as Db, f.companyId, [s.runId]));
        failedBeforeExecution = readiness === "failed_before_execution";
        if (readiness === "awaiting_stop")
          throw conflict("正在等待原席位上报旧进程停止证明");
      }
      await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, f.companyId), eq(issues.id, s.taskId))).for("update");
      const blocker = await getExecutionBlocker(store, f.companyId, s.taskId);
      if (blocker || input.reconciliation) {
        const decision = input.reconciliation;
        if (!blocker || !decision || blocker.runId !== decision.runId || !blocker.recoveryActionId ||
            !hasReconciliationStopProof(s, f.id, decision.runId, await readRecoveryRuns(store, f.companyId, [decision.runId]))) {
          throw conflict("旧运行结果待核验，请刷新节点并确认旧进程已停止");
        }
        const action = await readDeliveryRecoveryAction(store, f.companyId, s.taskId, blocker.recoveryActionId, true);
        if (!action) throw conflict("旧运行的核验记录已变化，请刷新节点");
        const active = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, f.companyId),
          sql`(${heartbeatRuns.nativeIssueId} = ${s.taskId} or ${heartbeatRuns.contextSnapshot}->>'issueId' = ${s.taskId})`,
          inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
        )).limit(1);
        if (active.length) throw conflict("该工单已有活动运行，请先核对当前执行");
        await assertWorkflowSource(store, fresh, s);
        const reconciliation = { ...decision, providerStopped: true, actionOutcome: "not_performed" } as const;
        await validateExecutionReconciliation({ db: store, companyId: f.companyId, issueId: s.taskId,
          agentId: s.seatId, sourceRunId: action.evidence.runId ?? action.evidence.sourceRunId, decision: reconciliation });
        await markExecutionReconciliation(store, action, reconciliation, actorId,
          { kind: "delivery_workflow", workflowId: f.id, dispatchId });
        if (await getExecutionBlocker(store, f.companyId, s.taskId)) throw conflict("该工单还有待核验的执行记录");
        await workflowAudit(store, f.companyId, actorId, "delivery.stage.execution_reconciled", f.id,
          { taskId: s.taskId, runId: decision.runId, recoveryActionId: action.id, dispatchId });
      }
      const resumeCount = (s.resumeCount ?? 0) + (reuse ? 0 : 1);
      await workflowAudit(
        tx as unknown as Db,
        f.companyId,
        actorId,
        "delivery.stage.retry",
        f.id,
        {
          taskId: s.taskId,
          oldRunId: s.runId,
          ...(failedBeforeExecution ? { failedBeforeExecution: true } : {}),
          oldDispatchId: s.dispatchId,
          resumeCount,
          ...(reuse ? { reusedRecoveryAttempt: true } : {}),
        },
      );
      s.resumeCount = resumeCount;
      s.receipt = null;
      s.receiptDigest = null;
      s.review = null;
      s.dispatchId = dispatchId;
      s.authorizedBy = actorId;
      s.runId = null;
      // A recovery on the same task can collect an undelivered, digest-bound answer.
      // Older retries retained an undelivered answer but cleared the display message.
      if (!s.question?.answer || s.question.receivedByRunId ||
          (s.question.receivedByRunId === undefined && s.message !== pendingAnswerMessage && s.message !== null)) delete s.question;
      delete s.waitingSince;
      s.state = "pending";
      s.message = null;
      await tx
        .update(deliveryWorkflows)
        .set({ stages: fresh.stages, message: null, updatedAt: new Date() })
        .where(eq(deliveryWorkflows.id, f.id));
    });
    res.json({ received: true });
  });
  async function device(req: Request, store: Db = db) {
    if (
      req.actor.type !== "agent" ||
      req.actor.source !== "agent_key" ||
      req.actor.agentId !== String(req.params.id) ||
      (req.actor.keyScope && req.actor.keyScope.kind !== "standard")
    )
      throw forbidden("需要本席位独立凭证");
    assertCompanyAccess(req, req.actor.companyId!);
    const p = z
      .object({
        seat_id: uuid,
        machine_id: uuid,
        machine_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        lease: uuid,
      })
      .safeParse(req.body);
    if (!p.success || !uuid.safeParse(req.params.runId).success)
      throw forbidden("设备身份无效");
    const s = await assertDeliveryRun(
      store,
      req.actor.companyId!,
      req.actor.agentId!,
      String(req.params.runId),
    );
    const seat = s.agent.adapterConfig.dsp7Seat as Record<string, unknown>;
    if (
      p.data.seat_id !== s.agent.id ||
      p.data.machine_id !== seat.machineId ||
      p.data.machine_fingerprint !== seat.machineFingerprint
    )
      throw forbidden("设备绑定不匹配");
    const [permit] = await store
      .select()
      .from(seatExecutionPermits)
      .where(
        and(
          eq(seatExecutionPermits.companyId, s.flow.companyId),
          eq(seatExecutionPermits.runId, s.run.id),
          eq(
            seatExecutionPermits.leaseHash,
            createHash("sha256").update(p.data.lease).digest("hex"),
          ),
        ),
      );
    if (
      !permit ||
      permit.revokedAt ||
      permit.expiresAt.getTime() <= Date.now() ||
      s.run.status !== "running"
    )
      throw conflict("交付执行许可已失效");
    return s;
  }
  function liveStage(
    flow: typeof deliveryWorkflows.$inferSelect,
    scope: Awaited<ReturnType<typeof assertDeliveryRun>>,
  ) {
    const current = flow.stages.find(
      (x) =>
        x.taskId === scope.stage.taskId &&
        x.dispatchId === scope.stage.dispatchId &&
        x.runId === scope.run.id,
    );
    if (flow.state !== "active" || !current || pendingDesignReworkTaskIds(flow.stages).has(current.taskId))
      throw conflict("交付流程已停止、正在退回设计或运行授权已变化");
    return current;
  }
  const cb = "/agents/:id/delivery-runs/:runId";
  router.post(cb + "/context", async (req, res) => {
    const s = await device(req);
    const ancestors = deliveryAncestors(s.flow.stages, s.stage.taskId);
    const analysisStage = s.flow.stages.find((x) => x.stage === "analysis");
    let analysis: typeof analysisExecutions.$inferSelect | undefined;
    if (analysisStage && ancestors.has(analysisStage.taskId)) {
      const scope = and(eq(analysisExecutions.companyId, s.flow.companyId),
        eq(analysisExecutions.projectId, s.flow.projectId), eq(analysisExecutions.demandNo, s.flow.demandNo));
      const prior = analysisStage.priorCompletion;
      if (prior) {
        const candidates = await db.select().from(analysisExecutions)
          .where(and(scope, eq(analysisExecutions.state, "published")));
        analysis = candidates.find(candidate => publishedAnalysisVersion(candidate) === prior.version);
      } else {
        [analysis] = await db.select().from(analysisExecutions)
          .where(and(scope, eq(analysisExecutions.id, analysisStage.taskId)));
      }
    }
    let requirementsBaseline;
    if (s.stage.requirementsReview) {
      const materials = analysis?.snapshot?.reviewMaterials;
      const published = analysis?.publication, delivery = analysis?.delivery;
      if (!materials || !published || !delivery || analysis?.state !== "published" || materials.inputDigest !== delivery.inputDigest ||
        published.inputDigest !== delivery.inputDigest || published.handoffDigest !== delivery.handoffDigest ||
        !materials.documents.every(doc => delivery.artifacts.some(a => a.path === doc.path && a.sha256 === doc.sha256)))
        throw conflict("缺少本次已发布分析的原始需求、验收清单或正文，请核对分析版本");
      requirementsBaseline = {demandNo:s.flow.demandNo, inputDigest:delivery.inputDigest, publication:published.url,
        documents:materials.documents,evidence:materials.evidence};
    }
    const { deliveryStart: _deliveryStart, ...publication } = analysis?.publication ?? {};
    res.json({
      requirementsBaseline,
      designReworkTargets: deliveryDesignReworkTargets(s.flow.stages, s.stage),
      automaticRepairPolicy:s.flow.config.automaticRepairAuthorized ? s.flow.config.template?.definition.automaticRepair : undefined,
      analysis: analysis
        ? { publication: analysis.publication ? publication : null, delivery: analysis.delivery }
        : null,
      workflowId: s.flow.id,
      demandNo: s.flow.demandNo,
      stage: s.stage,
      delegatedReviewKeys: s.flow.stages.filter(node=>node.reviewWorkKeys?.includes(s.stage.jiraKey??"" )).map(node=>node.jiraKey),
      environmentReference: s.stage.environmentReference ?? s.flow.config.environmentReference,
      upstream: s.flow.stages
        .filter((s) => s.state === "done" && ancestors.has(s.taskId))
        .map((s) => ({
          stage: s.stage,
          receipt: s.receipt,
          receiptDigest: s.receiptDigest,
          jiraKey:s.jiraKey,
          executionMode:s.executionMode,
          manualDelivery:s.manualDelivery,
          priorCompletion:s.priorCompletion,
          review: s.review,
        })),
      snapshotId: (s.stage.parentKey && s.flow.config.entryScope?.branches[s.stage.parentKey]?.snapshotId) || s.flow.snapshotId,
    });
  });
  router.post(cb + "/design-rework", async (req, res) => {
    const parsed = z.object({ request: deliveryDesignReworkRequestSchema }).safeParse(req.body);
    if (!parsed.success || containsCredential(parsed.data.request.note))
      throw badRequest("请指定当前上游设计及版本，并提供具体修改要求");
    const input = parsed.data.request;
    await db.transaction(async tx => {
      const store = tx as unknown as Db;
      const scope = await device(req, store);
      const [flow] = await tx.select().from(deliveryWorkflows).where(and(
        eq(deliveryWorkflows.companyId, scope.flow.companyId), eq(deliveryWorkflows.id, scope.flow.id),
      )).for("update");
      const stage = liveStage(flow, scope);
      const target = deliveryDesignReworkTargets(flow.stages, stage).find(candidate =>
        candidate.designTaskId === input.designTaskId && candidate.designDigest === input.designDigest);
      if (!target || stage.receipt || stage.inputDigest !== input.inputDigest ||
          !["running", "waiting"].includes(stage.state))
        throw conflict("只能从当前编码运行退回仍被本工单使用的已完成设计版本");
      const affected = deliveryDependentClosure(flow.stages, new Set([target.designTaskId]));
      const pending = pendingDesignReworkTaskIds(flow.stages);
      if (affected.some(node => isHistoricalDelivery(node) || pending.has(node.taskId) ||
        node.branchBlocked || node.review?.decision === "reject"))
        throw conflict("受影响工单存在历史交付、待处理评审退回或其他返工，请先核对");
      const rejection = {
        decision: "reject" as const, digest: deliveryDigest({ ...input, runId: scope.run.id }),
        note: input.note, reference: "/issues/" + stage.taskId,
        by: "agent:" + stage.seatId, at: new Date().toISOString(),
      };
      stage.pendingDesignRework = { designTaskId: target.designTaskId, designDigest: target.designDigest, rejection };
      stage.message = "已提交设计返工，等待受影响运行停止核验";
      await tx.update(deliveryWorkflows).set({ stages: flow.stages, message: stage.message, updatedAt: new Date() })
        .where(eq(deliveryWorkflows.id, flow.id));
      await workflowAudit(store, flow.companyId, rejection.by, "delivery.design_rework.requested", flow.id, {
        sourceTaskId: stage.taskId, sourceRunId: scope.run.id, ...input,
      });
    });
    res.json({ received: true });
  });

  router.post(cb + "/question", async (req, res) => {
    const p = z
      .object({
        awaitReceipt: z.literal(true).optional(),
        received: z.literal(true).optional(),
        text: z.string().trim().min(1).max(4000),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .safeParse(req.body);
    if (!p.success || containsCredential(p.data.text))
      throw badRequest("问题内容无效或包含凭据");
    let answer: string | null = null;
    await db.transaction(async (tx) => {
      const scope = await device(req, tx as unknown as Db);
      const [f] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, scope.flow.id))
        .for("update");
      const s = liveStage(f, scope);
      if (s.receipt) throw conflict("交付已冻结");
      if (p.data.received && (!s.question?.answer || s.question.digest !== p.data.digest || s.question.text !== p.data.text))
        throw conflict("答复与当前问题不匹配");
      if (
        s.question?.digest !== p.data.digest ||
        s.question.text !== p.data.text
      ) {
        s.question = { text: p.data.text, digest: p.data.digest, answer: null, by: null, at: null };
        s.waitingSince = new Date().toISOString();
        await tx.insert(activityLog).values({
          companyId: f.companyId,
          actorType: "agent",
          actorId: scope.agent.id,
          agentId: scope.agent.id,
          action: "delivery.question.created",
          entityType: "delivery_workflow",
          entityId: f.id,
          details: { taskId: s.taskId, runId: s.runId, ...p.data },
        });
      }
      else if (!s.question.answer && s.state === "waiting") return;
      answer = deliveryQuestionReply(s);
      if (answer && p.data.awaitReceipt) return;
      if (answer) {
        if (s.state === "running" && s.message === answeredQuestionMessage && s.question.receivedByRunId === s.runId) return;
        s.question.receivedByRunId = s.runId;
        s.state = "running";
        s.message = answeredQuestionMessage;
        delete s.waitingSince;
      } else {
        s.waitingSince ??= new Date().toISOString();
        s.state = "waiting";
        s.message = "等待席位负责人决定：" + p.data.text;
      }
      await tx
        .update(deliveryWorkflows)
        .set({ stages: f.stages, message: s.message, updatedAt: new Date() })
        .where(eq(deliveryWorkflows.id, f.id));
    });
    res.json({ answer });
  });
  router.post(cb + "/observe", async (req, res) => {
    const s = await device(req);
    const p = z
      .object({ message: z.string().max(2000), waiting: z.boolean() })
      .strict()
      .safeParse(req.body.observation);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest("阶段观察无效");
    await db.transaction(async (tx) => {
      const [f] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, s.flow.id))
        .for("update");
      const current = liveStage(f, s);
      if (current.receipt || (current.question?.answer && current.message === pendingAnswerMessage)) return;
      current.state = p.data.waiting ? "waiting" : "running";
      current.message = p.data.message;
      await tx
        .update(deliveryWorkflows)
        .set({
          stages: f.stages,
          message: p.data.message,
          updatedAt: new Date(),
        })
        .where(eq(deliveryWorkflows.id, f.id));
    });
    res.json({ received: true });
  });
  router.post(cb + "/delivery", async (req, res) => {
    const p = deliveryStageReceiptSchema.safeParse(req.body.receipt);
    if (!p.success || containsCredential(JSON.stringify(p.data)))
      throw badRequest("交付回执无效或包含凭据");
    await db.transaction(async (tx) => {
      const s = await device(req, tx as unknown as Db);
      const [f] = await tx
        .select()
        .from(deliveryWorkflows)
        .where(eq(deliveryWorkflows.id, s.flow.id))
        .for("update");
      const current = liveStage(f, s);
      current.runId = s.run.id;
      validateStageReceipt(current, p.data);
      const digest = deliveryDigest(p.data);
      if (current.receiptDigest && current.receiptDigest !== digest)
        throw conflict("该运行的交付版本已冻结");
      if (!current.receipt) current.waitingSince = new Date().toISOString();
      current.receipt = p.data;
      current.receiptDigest = digest;
      current.waitingSince ??= new Date().toISOString();
      current.state = "review";
      current.message = null;
      await tx
        .update(deliveryWorkflows)
        .set({
          stages: f.stages,
          message: "交付回执已采集，等待核验与退出",
          updatedAt: new Date(),
        })
        .where(eq(deliveryWorkflows.id, f.id));
      await tx
        .update(issues)
        .set({ status: "in_review", updatedAt: new Date() })
        .where(eq(issues.id, current.taskId));
    });
    res.json({ received: true });
  });
  return router;
}
