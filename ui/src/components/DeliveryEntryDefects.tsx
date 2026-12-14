import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DeliveryStageRecord, DeliveryWorkflow } from "@paperclipai/shared";
import { deliveryWorkflowApi } from "@/api/delivery-workflows";
import { deliveryDefectRows } from "@/lib/delivery-defects";
import { Link } from "@/lib/router";

const sourceLabels = { qa: "功能测试", review: "评审退回", scope: "范围变更", coding: "编码发现设计问题" };
const defectLabels = { product: "产品问题", environment: "环境问题", "test-case": "用例问题" };

export function DeliveryEntryDefects({ companyId, workflows, queryState }: {
  companyId: string;
  workflows: DeliveryWorkflow[];
  queryState: "loading" | "unavailable" | "ready";
}) {
  const [filter, setFilter] = useState<"all" | keyof typeof sourceLabels>("all");
  const rows = deliveryDefectRows(workflows);
  const seats = useQuery({
    queryKey: ["delivery-workflow-seats", companyId],
    queryFn: () => deliveryWorkflowApi.seats(companyId),
    enabled: rows.length > 0,
    refetchInterval: rows.length > 0 ? 10_000 : false,
    retry: false,
  });
  const seatMap = new Map(seats.data?.map(seat => [seat.id, seat]));
  function task(stage: DeliveryStageRecord) {
    const name = stage.executionMode === "human" ? "人工办理" : seatMap.get(stage.seatId)?.name;
    return <><Link className="underline" to={`/issues/${stage.taskId}`}>{stage.jiraKey ?? "原工单"}</Link>{name && <span className="block text-muted-foreground">{name}</span>}</>;
  }
  const qaCount = rows.filter(row => row.defect?.kind === "product").length;
  const designCount = rows.filter(row => row.source === "review" && row.stage?.stage === "design").length;
  const codingCount = rows.filter(row => row.source === "coding").length;
  const reworkCount = new Set(rows.flatMap(row => row.repairId ? [row.repairId] : [])).size;
  const visible = rows.filter(row => filter === "all" || row.source === filter);
  return (
    <details className="rounded-lg border border-border p-4">
      <summary className="cursor-pointer font-medium">
        缺陷与返工
        {queryState === "ready" && rows.length > 0 && (
          <span className="ml-2 text-sm font-normal text-muted-foreground">
            QA 产品问题 {qaCount} 条 · 设计评审退回 {designCount} 次 · 编码反馈设计问题 {codingCount} 次 · 已发起返工 {reworkCount} 轮
          </span>
        )}
      </summary>
      {queryState === "loading" ? <p className="mt-3 text-sm" role="status">正在读取缺陷与返工…</p>
        : queryState === "unavailable" ? <p className="mt-3 text-sm" role="status">交付链记录暂不可用，请刷新执行情况。</p>
        : !rows.length ? <p className="mt-3 text-sm text-muted-foreground">{workflows.length ? "当前条目暂无测试失败或返工记录。" : "当前条目尚无交付链实例。"}</p>
        : <>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              来源
              <select className="rounded-md border border-border bg-background p-2" value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
                <option value="all">全部</option>
                {Object.entries(sourceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <p className="text-sm text-muted-foreground">QA 按各次报告中的问题条目计数，同一缺陷可能重复出现。评审按退回记录计次。状态依据关联工单的当前进度。</p>
          </div>
          <div className="mt-3 overflow-x-auto" role="region" aria-label="缺陷与返工明细" tabIndex={0}>
            {visible.length ? <table className="w-full text-left text-sm">
              <thead className="border-b border-border">
                <tr>{["问题与依据", "来源工单与席位", "返工原单与席位", "状态"].map(label => <th scope="col" className="p-2" key={label}>{label}</th>)}</tr>
              </thead>
              <tbody>
                {visible.map(row => <tr key={row.id} className="border-b border-border align-top">
                  <td className="space-y-1 p-2">
                    <p className="font-medium">{row.label}</p>
                    <p className="text-muted-foreground">{row.defect ? defectLabels[row.defect.kind] + " · " + row.defect.module + " · " + row.defect.caseId : sourceLabels[row.source]}{row.failed ? ` · ${row.failed} 项` : ""}</p>
                    {(row.note || row.defect || row.reference) && <details>
                      <summary className="cursor-pointer">查看详情</summary>
                      {row.note && <p className="whitespace-pre-wrap break-words">{row.note}</p>}
                      {row.defect && <div className="space-y-1 whitespace-pre-wrap break-words">
                        <p>复现步骤　{row.defect.steps}</p>
                        <p>预期结果　{row.defect.expected}</p>
                        <p>实际结果　{row.defect.actual}</p>
                      </div>}
                      {row.reference && <a className="underline" href={row.reference} target="_blank" rel="noreferrer">查看原始依据</a>}
                    </details>}
                  </td>
                  <td className="p-2">{row.stage ? task(row.stage) : "来源未关联"}
                    {row.by && !row.by.startsWith("agent:") && <p className="text-muted-foreground">登记人 {row.by}</p>}
                    {row.at && <p className="text-muted-foreground">{new Date(row.at).toLocaleString("zh-CN")}</p>}
                  </td>
                  <td className="p-2">{row.targets.length ? row.targets.map(target => <div key={target.taskId}>{task(target)}</div>) : "未关联返工单"}</td>
                  <td className="p-2">
                    {row.status === "待执行" && row.waitingFor?.some(stage =>
                      stage.state === "pending" && !stage.runId && stage.executionMode !== "human" &&
                      seatMap.get(stage.seatId)?.online === false)
                      ? "待执行 · 有席位离线" : row.status}
                  </td>
                </tr>)}
              </tbody>
            </table> : <p className="text-sm text-muted-foreground">该来源暂无记录。</p>}
          </div>
        </>}
    </details>
  );
}
