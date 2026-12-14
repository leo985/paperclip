import { and, asc, desc, eq, gte, ne, or, sql } from "drizzle-orm";
import { analysisExecutions, deliveryConnections, deliverySnapshots, deliveryWorkflows, type Db } from "@paperclipai/db";
import type { AnalysisDeliveryStart, DeliveryAutomaticPlanInput } from "@paperclipai/shared";
import { HttpError, conflict } from "../errors.js";
import { isSeatManagerUser } from "../routes/dsp7-seat-owners.js";
import { buildAutomaticDeliveryPlan, startAutomaticDeliveryWorkflow } from "./delivery-automatic-plan.js";
import { getSavedDeliveryPlan } from "./delivery-plan-previews.js";
import { publishedAnalysisVersion } from "./delivery-workflows.js";
import { createDeliverySourceOperations } from "./delivery-source-operations.js";
import { deliveryTemplateSettings } from "./delivery-templates.js";
import { containsCredential } from "./managed-sessions.js";
import { QINGZHOU_ORIGIN } from "./qingzhou-client.js";

const nextAttempt = sql<number>`(${analysisExecutions.publication}->'deliveryStart'->>'nextAttemptAt')::bigint`;
const pending = sql`${analysisExecutions.publication}->'deliveryStart'->>'state' = 'pending'`;
const retryDelay = 5 * 60_000;
const claimDuration = 15 * 60_000;

function setDeliveryStart(value: AnalysisDeliveryStart) {
  return sql`jsonb_set(${analysisExecutions.publication}, '{deliveryStart}', ${JSON.stringify(value)}::jsonb)`;
}

export async function sweepPublishedAnalysisDelivery(db: Db) {
  const due = await db.select().from(analysisExecutions)
    .where(and(eq(analysisExecutions.state, "published"), pending, sql`${nextAttempt} <= ${Date.now()}`))
    .orderBy(asc(nextAttempt)).limit(5);
  for (const candidate of due) {
    const queued = candidate.publication?.deliveryStart;
    if (queued?.state !== "pending") continue;
    const token = Date.now() + claimDuration;
    const [analysis] = await db.update(analysisExecutions)
      .set({ publication: setDeliveryStart({ ...queued, nextAttemptAt: token }) })
      .where(and(eq(analysisExecutions.id, candidate.id), eq(analysisExecutions.companyId, candidate.companyId),
        eq(analysisExecutions.state, "published"), pending, eq(nextAttempt, queued.nextAttemptAt)))
      .returning();
    if (!analysis) continue;
    let result: AnalysisDeliveryStart;
    try {
      result = await startPublishedAnalysisDelivery(db, analysis);
    } catch (error) {
      result = {
        state: "pending", nextAttemptAt: Date.now() + retryDelay,
        message: error instanceof HttpError && !containsCredential(error.message)
          ? error.message : "交付链自动启动暂未完成，系统将重新检查",
      };
    }
    await db.update(analysisExecutions).set({ publication: setDeliveryStart(result) })
      .where(and(eq(analysisExecutions.id, analysis.id), eq(analysisExecutions.companyId, analysis.companyId),
        pending, eq(nextAttempt, token)));
  }
}

async function startPublishedAnalysisDelivery(
  db: Db,
  analysis: typeof analysisExecutions.$inferSelect,
): Promise<AnalysisDeliveryStart> {
  const { id, companyId, projectId, demandNo, publication } = analysis;
  const version = publishedAnalysisVersion(analysis);
  if (!demandNo || !publication || !version) return { state: "needs_admin", message: "缺少当前条目的正式分析交付依据" };
  const [latest] = await db.select({ id: analysisExecutions.id }).from(analysisExecutions)
    .where(and(eq(analysisExecutions.companyId, companyId), eq(analysisExecutions.projectId, projectId),
      eq(analysisExecutions.demandNo, demandNo)))
    .orderBy(desc(analysisExecutions.createdAt), desc(analysisExecutions.revision), desc(analysisExecutions.id)).limit(1);
  if (latest?.id !== id) return { state: "stopped", message: "已有更新的分析修订，请使用最新版本" };

  const [existing] = await db.select({ id: deliveryWorkflows.id, state: deliveryWorkflows.state, stages: deliveryWorkflows.stages, snapshotId: deliveryWorkflows.snapshotId })
    .from(deliveryWorkflows).where(and(eq(deliveryWorkflows.companyId, companyId),
      eq(deliveryWorkflows.projectId, projectId), eq(deliveryWorkflows.demandNo, demandNo),
      or(ne(deliveryWorkflows.state, "cancelled"), eq(deliveryWorkflows.requestId, id),
        gte(deliveryWorkflows.createdAt, new Date(publication.verifiedAt)))))
    .orderBy(desc(ne(deliveryWorkflows.state, "cancelled")), desc(deliveryWorkflows.createdAt)).limit(1);
  if (existing?.state === "cancelled") return { state: "stopped", message: "交付链已取消，如需继续请重新授权" };
  if (existing) {
    if (existing.stages.some(node => node.stage === "analysis" &&
      (node.priorCompletion?.version === version || node.taskId === id)))
      return { state: "started", workflowId: existing.id, snapshotId: existing.snapshotId };
    return { state: "needs_admin", message: "条目已有交付链使用其他分析版本，请核对已有流程和本次发布" };
  }

  const actor = publication.verifiedBy;
  if (!(actor === "local-board" && process.env.PAPERCLIP_DEPLOYMENT_MODE === "local_trusted") &&
    !(await isSeatManagerUser(db, companyId, actor)))
    return { state: "needs_admin", message: "发布人的交付管理权限已失效，请由管理员启动" };

  const { effective: template } = await deliveryTemplateSettings(db, companyId, projectId);
  if (!template.definition.startAfterAnalysisPublication)
    return { state: "stopped", message: "项目模板已关闭分析发布后自动启动" };
  const repairGrant = template.scope === "project" ? template.definition.analysisPublicationRepairGrant : undefined;
  if (template.definition.automaticRepair && !repairGrant)
    throw conflict("请在项目模板授权分析发布后自动返工，或到条目手动授权启动");

  const [connection] = await db.select({ revision: deliveryConnections.revision }).from(deliveryConnections)
    .where(and(eq(deliveryConnections.companyId, companyId), eq(deliveryConnections.projectId, projectId)));
  if (!connection) throw conflict("请先配置项目的轻舟和 Jira 交付来源");
  const [baseline] = await db.select({ plan: deliverySnapshots.plan }).from(deliverySnapshots)
    .where(and(eq(deliverySnapshots.companyId, companyId), eq(deliverySnapshots.projectId, projectId),
      eq(deliverySnapshots.demandNo, demandNo), eq(deliverySnapshots.sourceOrigin, QINGZHOU_ORIGIN)))
    .orderBy(desc(deliverySnapshots.collectedAt), desc(deliverySnapshots.createdAt), desc(deliverySnapshots.id)).limit(1);
  const currentMonth = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).format(new Date());
  const months = baseline?.plan.reportMonths?.slice(-12);
  const synced = await createDeliverySourceOperations(db).sync(companyId, {
    projectId, demandNo, expectedRevision: connection.revision,
    months: months?.length ? months : [currentMonth],
  }, "sync", { type: "user", id: actor });
  if (!synced.snapshot?.plan.mains.length) throw conflict("等待轻舟拆分并关联 Jira 主工单和设计单");

  const saved = await getSavedDeliveryPlan(db, companyId, synced.snapshot.id);
  const options = saved?.input;
  if (repairGrant && options?.environmentReference && options.environmentReference !== repairGrant.environmentReference)
    return { state: "needs_admin", message: "已保存计划的环境与项目返工授权不一致，请核对" };
  if (options?.ignoredParentKeys?.length || options?.skipTestCasesParentKeys?.length)
    return { state: "needs_admin", message: "已保存计划包含忽略主单或跳过测试用例的选择，请确认后启动" };
  const input: DeliveryAutomaticPlanInput = {
    ...options, snapshotId: synced.snapshot.id, entryScope: true,
    environmentReference: options?.environmentReference || repairGrant?.environmentReference || "",
  };
  const { plan } = await buildAutomaticDeliveryPlan(db, companyId, input, true);
  if (plan.template.id !== template.id || plan.template.revision !== template.revision)
    throw conflict("交付模板在核验期间变更，等待重新检查");
  const keys = input.selectedParentKeys ?? (input.parentKey ? [input.parentKey] : saved?.plan.parents ?? plan.parents);
  const branches = (plan.branches ?? []).filter(branch => keys.includes(branch.parentKey));
  if (!keys.length || branches.length !== keys.length || branches.some(branch => branch.afterParentKey && !keys.includes(branch.afterParentKey)))
    return { state: "needs_admin", message: "已保存的主单选择或前置关系无法按原范围启动，请核对交付计划" };
  const boundKeys = [
    ...(input.workSeats ?? []).map(binding => binding.jiraKey),
    ...(input.passedTests ?? []).map(binding => binding.jiraKey),
    ...(input.reviewTasks ?? []).flatMap(binding => [binding.jiraKey, ...binding.workKeys]),
  ];
  if (saved && boundKeys.length) {
    const [original] = await db.select({ plan: deliverySnapshots.plan }).from(deliverySnapshots)
      .where(and(eq(deliverySnapshots.companyId, companyId), eq(deliverySnapshots.projectId, projectId),
        eq(deliverySnapshots.id, saved.input.snapshotId)));
    const previous = new Map(original?.plan.items.map(item => [item.key, item]));
    const current = new Map(synced.snapshot.plan.items.map(item => [item.key, item]));
    if (boundKeys.some(key => {
      const before = previous.get(key), after = current.get(key);
      return !before?.parentKey || !after || before.parentKey !== after.parentKey || before.type !== after.type;
    })) return { state: "needs_admin", message: "已保存计划的工单绑定已变化，请核对原工单范围" };
  }
  const blockers = [...plan.blockers, ...branches.flatMap(branch => branch.blockers)];
  if (blockers.length || branches.some(branch => branch.state !== "ready"))
    throw conflict([...new Set(blockers.map(blocker => blocker.message))].slice(0, 5).join("；") || "交付工单尚未满足派发条件");
  if (!branches.some(branch => branch.nodes.some(node => node.stage === "design" && !node.reviewWorkKeys && node.mode === "seat" && node.startMode === "automatic")))
    return { state: "needs_admin", message: "当前条目没有待席位自动执行的设计单" };
  const flow = await startAutomaticDeliveryWorkflow(db, companyId, actor, {
    requestId: id, plan: input, parentKeys: keys, expectedDigest: plan.digest, authorized: true, automaticRepairAuthorized: !!repairGrant,
  }, { version, savedPlanDigest: saved?.plan.digest ?? null });
  return { state: "started", workflowId: flow.id, snapshotId: flow.snapshotId };
}
