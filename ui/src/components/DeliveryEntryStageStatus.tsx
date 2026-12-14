import type { DeliveryWorkflow } from "@paperclipai/shared";
import type { deliveryEntryStageRows } from "@/lib/delivery-entry-stages";
import { StatusBadge } from "./StatusBadge";

type Stage = ReturnType<typeof deliveryEntryStageRows>[number];

function workflowStatus(stage: Stage, state?: DeliveryWorkflow["state"]) {
  if (!state || !["active", "acceptance", "completed"].includes(state) || stage.id === "analysis" || !stage.records.length) return null;
  const has = (value: string) => stage.records.some(record => record.state === value);
  if (has("interrupted")) return {status:"blocked", label:stage.label + "中断待处理"};
  if (has("waiting")) return {status:"blocked", label:stage.label + "等待人工决定"};
  if (has("review")) return {status:"in_review", label:stage.label + "待核验"};
  if (has("running")) return {status:"running", label:stage.label + "执行中"};
  if (has("queued")) return {status:"queued", label:stage.label + "已排队"};
  if (stage.records.every(record => record.state === "done") &&
      stage.rows.every(row => row.records.length > 0 || row.completed))
    return {status:"succeeded", label:stage.label + "已完成（交付已核验）"};
  return null;
}

export function DeliveryEntryStageStatus({stage, state}: {stage: Stage; state?: DeliveryWorkflow["state"]}) {
  const progress = workflowStatus(stage, state);
  if (progress) return <>
    <StatusBadge {...progress}/>
    {stage.sourceStatus && <p className="text-xs text-muted-foreground">Jira 来源快照：{stage.statusLabel}</p>}
  </>;
  return <>
    <StatusBadge status={stage.statusTone} label={stage.sourceStatus ? stage.statusLabel : `平台：${stage.statusLabel}`}/>
    {stage.hasPlatformRecords && <p className="text-xs text-muted-foreground">{stage.id === "analysis" ? "平台分析" : "平台交付"}：{stage.executionLabel}</p>}
  </>;
}
