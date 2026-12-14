import { deliveryRecordLabel, type DeliveryStageRecord, type DeliveryWorkflow } from "@paperclipai/shared";

type Review = NonNullable<DeliveryStageRecord["review"]>;
type Defect = NonNullable<NonNullable<DeliveryStageRecord["receipt"]>["failureReport"]>["defects"][number];

export type DeliveryDefectRow = {
  id: string;
  source: "qa" | "review" | "scope" | "coding";
  stage?: DeliveryStageRecord;
  label: string;
  note: string;
  reference?: string;
  defect?: Defect;
  failed?: number;
  targets: DeliveryStageRecord[];
  status: string;
  at?: string;
  by?: string;
  repairId?: string;
  waitingFor?: DeliveryStageRecord[];
};

function repairStatus(flow: DeliveryWorkflow, targets: DeliveryStageRecord[], verifiedLabel: string) {
  if (flow.state === "cancelled") return "实例已取消";
  const open = targets.filter(stage => stage.state !== "done");
  if (!targets.length) return "待核对原工单";
  if (!open.length) return verifiedLabel;
  if (open.some(stage => stage.state === "interrupted")) return "执行中断";
  if (open.some(stage => stage.branchBlocked) || flow.state === "blocked") return "等待处理";
  if (open.some(stage => stage.state === "running")) return "执行中";
  if (open.some(stage => stage.state === "review")) return "待复核";
  if (open.some(stage => stage.state === "waiting")) return "等待答复";
  return "待执行";
}

export function deliveryDefectRows(workflows: DeliveryWorkflow[]): DeliveryDefectRow[] {
  const rows: DeliveryDefectRow[] = [];
  for (const flow of workflows) {
    const stages = new Map(flow.stages.map(stage => [stage.taskId, stage]));
    const reviews = new Map<string, {
      taskId: string;
      rejection: Review;
      scope: boolean;
      reopened: Set<DeliveryStageRecord>;
    }>();
    const archived = flow.state === "cancelled";

    function addReview(taskId: string, rejection: Review, reopened?: DeliveryStageRecord, scope = false) {
      const key = JSON.stringify([taskId, rejection.digest, rejection.at, rejection.by, scope]);
      const entry = reviews.get(key) ?? { taskId, rejection, scope, reopened: new Set<DeliveryStageRecord>() };
      if (reopened) entry.reopened.add(reopened);
      reviews.set(key, entry);
    }

    const designReturns = new Map<string, {
      stage: DeliveryStageRecord;
      designTaskId: string;
      rejection: Review;
      waiting: boolean;
    }>();
    for (const stage of flow.stages) {
      const request = stage.pendingDesignRework;
      if (request) designReturns.set(request.rejection.digest, { stage, ...request, waiting: true });
      for (const round of stage.reworkHistory ?? []) {
        if (round.kind === "upstream_design") {
          const reporter = stages.get(round.reviewTaskId);
          if (reporter && round.designTaskId) designReturns.set(round.rejection.digest, {
            stage: reporter, designTaskId: round.designTaskId, rejection: round.rejection, waiting: false,
          });
          continue;
        }
        // A test-triggered reopen is copied to each affected node. Its source is the QA receipt below.
        if (stages.get(round.reviewTaskId)?.stage !== "functional-test")
          addReview(round.reviewTaskId, round.rejection, stage, round.kind === "scope_change");
      }
      if (stage.review?.decision === "reject" && stage.stage !== "functional-test")
        addReview(stage.taskId, stage.review);

      if (stage.stage !== "functional-test") continue;
      type Receipt = NonNullable<DeliveryStageRecord["receipt"]>;
      const testReceipts = new Map<string, { receipt: Receipt; repairKey?: string; at?: string }>();
      for (const cycle of stage.repairHistory ?? []) {
        if (cycle.taskId === stage.taskId)
          testReceipts.set(cycle.runId, { receipt: cycle.receipt, repairKey: cycle.defectKey, at: cycle.at });
      }
      for (const round of stage.reworkHistory ?? []) {
        const receipt = round.previous.receipt;
        if (receipt && !testReceipts.has(receipt.runId)) testReceipts.set(receipt.runId, { receipt, at: round.rejection.at });
      }
      if (stage.receipt && !testReceipts.has(stage.receipt.runId))
        testReceipts.set(stage.receipt.runId, { receipt: stage.receipt });

      for (const { receipt, repairKey, at } of testReceipts.values()) {
        if (!receipt.testResults?.failed && !receipt.failureReport?.defects.length) continue;
        const targets = repairKey ? flow.stages.filter(node => node.jiraKey === repairKey && node.stage === "coding" && !node.intent) : [];
        const id = JSON.stringify([flow.id, stage.taskId, receipt.runId]);
        const status = archived ? "实例已取消" : repairKey
          ? repairStatus(flow, [...targets, stage], "后续测试已通过")
          : receipt === stage.receipt ? "测试失败，待处理" : "历史测试失败";
        const base = {
          source: "qa" as const, stage, reference: receipt.jiraReference, targets, status, at,
          repairId: repairKey ? id : undefined,
          waitingFor: repairKey ? [...targets, stage] : undefined,
        };
        const defects = receipt.failureReport?.defects ?? [];
        for (const defect of defects) {
          rows.push({ ...base, id: JSON.stringify([id, defect.caseId]), label: defect.summary, note: "", defect });
        }
        const unreported = (receipt.testResults?.failed ?? 0) - defects.length;
        if (unreported > 0) rows.push({
          ...base, id, label: "失败用例缺少逐条报告", note: "", failed: unreported,
        });
      }
    }

    for (const [digest, { stage, designTaskId, rejection, waiting }] of designReturns) {
      const id = JSON.stringify([flow.id, digest]);
      const design = stages.get(designTaskId);
      const targets = design ? [design] : [];
      const reviews = flow.stages.filter(node => node.stage === "design" &&
        node.reviewWorkKeys?.includes(design?.jiraKey ?? ""));
      const pending = design?.state !== "done" ? targets : reviews.some(node => node.state !== "done") ? reviews : [stage];
      rows.push({
        id, source: "coding", stage, targets, label: "编码发现设计问题", note: rejection.note,
        at: rejection.at, by: rejection.by,
        status: archived ? "实例已取消" : waiting ? stage.message ?? "等待旧运行停止核验"
          : repairStatus(flow, [...targets, ...reviews, stage], "设计返工和编码已完成"),
        repairId: waiting ? undefined : id, waitingFor: pending,
      });
    }

    for (const [key, { taskId, rejection, scope, reopened }] of reviews) {
      const stage = stages.get(taskId);
      const affected = [...reopened];
      const targets = scope
        ? affected.filter(node => !node.reviewWorkKeys)
        : stage?.reviewWorkKeys
          ? flow.stages.filter(node => !node.reviewWorkKeys && node.stage === stage.stage && node.jiraKey && stage.reviewWorkKeys!.includes(node.jiraKey))
          : stage ? [stage] : [];
      rows.push({
        id: JSON.stringify([flow.id, key]),
        source: scope ? "scope" : "review",
        stage,
        label: scope ? "交付范围变更" : stage ? deliveryRecordLabel(stage) + "退回" : "评审退回",
        note: rejection.note,
        reference: rejection.reference,
        at: rejection.at,
        by: rejection.by,
        targets,
        status: archived ? "实例已取消" : reopened.size
          ? repairStatus(flow, stage ? [stage, ...targets] : targets, "后续交付已通过")
          : "已退回，待返工",
        repairId: reopened.size ? JSON.stringify([flow.id, key]) : undefined,
        waitingFor: reopened.size ? targets : undefined,
      });
    }
  }
  return rows.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}
