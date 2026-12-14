import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, issues, seatExecutionPermits, type Db } from "@paperclipai/db";
import type { DeliveryStageRecord, DeliveryWorkflow } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { deliveryDependentClosure, isHistoricalDelivery } from "./delivery-graph.js";

/** Reopen only the explicitly reviewed work and its dependent closure, never unrelated branches. */
export function deliveryReworkScope(stages: DeliveryStageRecord[], review: DeliveryStageRecord) {
  const work = review.reviewWorkKeys ? stages.filter(s => !s.reviewWorkKeys && s.stage === review.stage && review.reviewWorkKeys!.includes(s.jiraKey ?? "")) : [review];
  if (!work.length || review.reviewWorkKeys && work.length !== review.reviewWorkKeys.length || work.some(s => s.stage === "analysis")) throw conflict("无法定位退回评审对应的原工作单，请核对工单绑定");
  return deliveryDependentClosure(stages, new Set(work.map(s => s.taskId)));
}

/** Caller holds the workflow row lock. Return false while old native processes are not proven stopped. */
export async function prepareDeliveryRework(db: Db, flow: Pick<DeliveryWorkflow, "companyId" | "stages">, review: DeliveryStageRecord) {
  if (review.review?.decision !== "reject") throw conflict("当前版本没有待处理的退回结论");
  const affected = deliveryReworkScope(flow.stages, review);
  if (affected.some(isHistoricalDelivery)) throw conflict("退回涉及启动前的已有交付，请先在来源流程处理并重新核对；不能自动重跑已有交付");
  return reopenDeliveryStages(db, flow, affected, review.taskId, {
    ...review.review
  });
}

/** Reuse native tasks and preserve their identities; caller owns the workflow lock. */
export async function reopenDeliveryStages(db: Db, flow: Pick<DeliveryWorkflow, "companyId" | "stages">, affected: DeliveryStageRecord[], reviewTaskId: string, rejection: NonNullable<DeliveryStageRecord["review"]>, kind?: "scope_change" | "upstream_design", designTaskId?: string) {
  if (!affected.length || affected.some(isHistoricalDelivery)) throw conflict("已有交付或缺少原任务，不能自动返工");
  const runs = affected.flatMap(s => s.runId ? [s.runId] : []);
  const neverStarted = new Set<string>();
  if (runs.length) {
    if (kind === "upstream_design") {
      const seats = [...new Set(affected.filter(stage => stage.runId).map(stage => stage.seatId))].sort();
      for (const seat of seats) await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${seat + ":seat-commands"},0))`);
    }
    const live = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, flow.companyId), inArray(heartbeatRuns.id, runs)));
    const permits = await db.select().from(seatExecutionPermits).where(and(eq(seatExecutionPermits.companyId, flow.companyId), inArray(seatExecutionPermits.runId, runs)));
    for (const stage of affected.filter(candidate => candidate.runId)) {
      const run = live.find(candidate => candidate.id === stage.runId && candidate.agentId === stage.seatId);
      if (!run || ["running", "queued", "scheduled_retry"].includes(run.status)) return false;
      const permit = permits.find(candidate => candidate.runId === run.id);
      if (permit?.agentId === stage.seatId && permit.taskId === stage.taskId && permit.treeStopVerifiedAt) continue;
      // A delivery run that never received a permit could not start its native work.
      if (kind !== "upstream_design" || permit || run.contextSnapshot?.issueId !== stage.taskId ||
        run.contextSnapshot?.deliveryDispatchId !== stage.dispatchId || !run.contextSnapshot?.deliveryWorkflowId) return false;
      neverStarted.add(stage.taskId);
    }
  }
  const tasks = await db.select().from(issues).where(and(eq(issues.companyId, flow.companyId), inArray(issues.id, affected.map(s => s.taskId)))).for("update");
  for (const stage of affected) {
    const task = tasks.find(t => t.id === stage.taskId);
    if (!task || task.status === "cancelled" || (stage.executionMode === "human" ? task.assigneeUserId !== stage.reviewerUserId : task.assigneeAgentId !== stage.seatId)) throw conflict("返工工单已取消或负责人已变化，请核对后处理");
    if (task.executionRunId && task.executionRunId !== stage.runId || task.checkoutRunId && task.checkoutRunId !== stage.runId) throw conflict("返工工单被其他运行占用，请等待释放");
  }
  for (const stage of affected) {
    const hasPriorWork = (stage.runId && !neverStarted.has(stage.taskId)) || stage.receipt || stage.manualDelivery || stage.state === "done";
    if (kind !== "upstream_design" || hasPriorWork) {
      stage.reworkHistory ??= [];
      stage.reworkHistory.push({
        round: stage.reworkHistory.length + 1,
        reviewTaskId,
        ...(kind ? { kind } : {}),
        ...(designTaskId ? { designTaskId } : {}),
        rejection,
        previous: {
          state: stage.state,
          inputDigest: stage.inputDigest,
          dispatchId: stage.dispatchId,
          runId: stage.runId,
          receipt: stage.receipt,
          receiptDigest: stage.receiptDigest,
          manualDelivery: stage.manualDelivery,
          review: stage.review
        }
      });
    }
    stage.dispatchId = randomUUID();
    stage.runId = null;
    stage.receipt = null;
    stage.receiptDigest = null;
    stage.review = null;
    stage.inputDigest = "";
    delete stage.manualDelivery;
    delete stage.branchBlocked;
    delete stage.question;
    delete stage.pendingDesignRework;
    delete stage.waitingSince;
    // Original start confirmation remains valid for the same work; execution never bypasses budget/native gates.
    stage.state = "pending";
    if (kind === "scope_change") delete stage.startApprovedBy;
    stage.message = (kind === "upstream_design" ? "编码反馈设计问题，等待原工单返工：" :
      kind === "scope_change" ? "交付范围补充，待核验当前版本：" : "评审退回，等待原执行人修改后重新送审：") + rejection.note;
    await db.update(issues).set({
      status: "todo",
      completedAt: null,
      checkoutRunId: null,
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
      updatedAt: new Date()
    }).where(and(eq(issues.companyId, flow.companyId), eq(issues.id, stage.taskId)));
  }
  return true;
}
