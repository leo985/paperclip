import type { DeliveryStageRecord, DeliveryWorkflow } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { deliveryDefectRows } from "./delivery-defects";

function workflow(stages: Array<Partial<DeliveryStageRecord>>) {
  return {
    id: "flow",
    state: "active",
    stages: stages.map(stage => ({ state: "pending", ...stage })),
  } as DeliveryWorkflow;
}

describe("delivery defect and rework list", () => {
  it("counts a design rejection once and links only its original design work", () => {
    const rejection = { digest: "version", decision: "reject", note: "补充边界条件", at: "2026-12-12", reference: "https://jira.test/design", by: "agent:reviewer" } as const;
    const reworkHistory = [{ round: 1, reviewTaskId: "review", rejection, previous: { state: "done" } }] as DeliveryStageRecord["reworkHistory"];
    const [row, ...duplicates] = deliveryDefectRows([workflow([
      { taskId: "design", stage: "design", jiraKey: "DSP-1", reworkHistory },
      { taskId: "review", stage: "design", intent: "design-review", reviewWorkKeys: ["DSP-1"], reworkHistory },
      { taskId: "code", stage: "coding", jiraKey: "DSP-2", reworkHistory },
    ])]);
    expect(duplicates).toEqual([]);
    expect(row).toMatchObject({ source: "review", label: "设计评审单退回", status: "待执行", stage: { taskId: "review" } });
    expect(row.targets.map(stage => stage.taskId)).toEqual(["design"]);
    expect(row.repairId).toBeTruthy();
  });

  it("counts the original failure once when the same receipt is retained on several nodes", () => {
    const receipt = {
      runId: "failed-run",
      testResults: { failed: 2 },
      failureReport: { defects: [{ caseId: "PAY-1", kind: "product", summary: "重复付款" }] },
    } as DeliveryStageRecord["receipt"];
    const repairHistory = [{ taskId: "qa", runId: "failed-run", defectKey: "DSP-2", receipt }] as DeliveryStageRecord["repairHistory"];
    const rows = deliveryDefectRows([workflow([
      { taskId: "code", stage: "coding", jiraKey: "DSP-2", state: "running" },
      { taskId: "qa", stage: "functional-test", jiraKey: "DSP-3", repairHistory, receipt },
      { taskId: "other-qa", stage: "functional-test", jiraKey: "DSP-4", repairHistory },
    ])]);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "qa", label: "重复付款", status: "执行中" }),
      expect.objectContaining({ source: "qa", label: "失败用例缺少逐条报告", failed: 1 }),
    ]));
    expect(new Set(rows.map(row => row.repairId)).size).toBe(1);
    expect(rows[0].targets[0].taskId).toBe("code");
  });

  it("shows one coding report while stopping and after it reopens the selected design", () => {
    const rejection = { decision: "reject", note: "补齐幂等约束", digest: "request", by: "agent:dev", at: "2026-12-13", reference: "/issues/code" } as const;
    const design = { taskId: "design", stage: "design", jiraKey: "DSP-1" } as const;
    const code = { taskId: "code", stage: "coding", jiraKey: "DSP-2" } as const;
    const pending = deliveryDefectRows([workflow([
      { ...design, state: "done" },
      { ...code, pendingDesignRework: { designTaskId: design.taskId, designDigest: "version", rejection } },
    ])]);
    expect(pending).toMatchObject([{ source: "coding", status: "等待旧运行停止核验", stage: code, targets: [design] }]);
    const reworkHistory = [{ round: 1, reviewTaskId: code.taskId, kind: "upstream_design", designTaskId: design.taskId,
      rejection, previous: { state: "running" } }] as DeliveryStageRecord["reworkHistory"];
    const opened = deliveryDefectRows([workflow([
      { ...design, reworkHistory, state: "done" },
      { ...code, reworkHistory },
      { taskId: "review", stage: "design", reviewWorkKeys: [design.jiraKey], state: "review", reworkHistory },
    ])]);
    expect(opened).toMatchObject([{ id: pending[0].id, source: "coding", status: "待复核", stage: code, targets: [design] }]);
  });

  it("keeps an existing rejection visible before a rework round is started", () => {
    const review = { decision: "reject", note: "缺少字段映射", digest: "current", by: "owner", at: "2026-12-12", reference: "https://jira.test/review" } as const;
    const rows = deliveryDefectRows([workflow([{ taskId: "design", stage: "design", review }])]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "已退回，待返工", note: review.note });
    expect(rows[0].repairId).toBeUndefined();
  });
});
