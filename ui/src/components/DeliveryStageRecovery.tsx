import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { DELIVERY_STAGE_MAX_RESUMES, type DeliveryStageRecord } from "@paperclipai/shared";
import { deliveryWorkflowApi } from "@/api/delivery-workflows";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export function DeliveryStageRecovery({
  companyId,
  flowId,
  resumeCount,
  recoveryStatus,
  manualStopRunId,
  manuallyConfirmedRunId,
  reconciliationRunId,
  taskId,
  refresh,
}: {
  companyId: string;
  flowId: string;
  resumeCount: number;
  recoveryStatus: DeliveryStageRecord["recoveryStatus"];
  manualStopRunId?: string;
  manuallyConfirmedRunId?: string;
  reconciliationRunId?: string;
  taskId: string;
  refresh: () => Promise<unknown>;
}) {
  const [verification, setVerification] = useState({ runId: "", evidence: "" });
  const evidence = verification.runId === reconciliationRunId ? verification.evidence.trim() : "";
  const requiresReconciliation = recoveryStatus === "reconciliation_required";
  const m = useMutation({
    mutationFn: () => requiresReconciliation && reconciliationRunId
      ? deliveryWorkflowApi.retry(companyId, flowId, taskId, { runId: reconciliationRunId, outcomeEvidence: evidence })
      : deliveryWorkflowApi.retry(companyId, flowId, taskId),
    onSuccess: () => {
      setVerification({ runId: "", evidence: "" });
      return refresh();
    },
  });
  const confirmStop = useMutation({
    mutationFn: (runId: string) => deliveryWorkflowApi.confirmStop(companyId, flowId, taskId, runId),
    onSuccess: refresh,
  });
  return (
    <div className="space-y-1">
      {requiresReconciliation && (reconciliationRunId ? (
        <label className="block space-y-1 text-sm">
          <span>核对旧运行的 Jira 变更、附件和代码提交。确认旧运行未留下需保留的操作结果后，填写核验依据。</span>
          <Textarea
            value={verification.runId === reconciliationRunId ? verification.evidence : ""}
            onChange={event => setVerification({ runId: reconciliationRunId, evidence: event.target.value })}
            maxLength={2000}
            disabled={m.isPending}
            placeholder="填写所核对的记录及结论（至少 20 字符）"
          />
        </label>
      ) : <p role="status" className="text-sm text-muted-foreground">请核对旧运行及原席位的停止证明。</p>)}
      <Button
        variant="outline"
        onClick={() => m.mutate()}
        disabled={m.isPending || confirmStop.isPending || (requiresReconciliation ? !reconciliationRunId || evidence.length < 20 :
          recoveryStatus !== "ready" || resumeCount >= DELIVERY_STAGE_MAX_RESUMES)}
      >
        {requiresReconciliation ? "确认旧运行未留下操作结果并恢复" : "恢复执行"}
      </Button>
      {recoveryStatus === "awaiting_stop" && (
        <p role="status" className="text-sm text-muted-foreground">
          等待原席位自动上报旧进程停止证明。
        </p>
      )}
      {manualStopRunId && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" disabled={confirmStop.isPending || m.isPending}>
              {confirmStop.isPending ? "正在记录确认…" : "离线确认旧运行已停止"}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>离线确认旧运行已停止</AlertDialogTitle>
              <AlertDialogDescription>
                请在原席位电脑上核实这轮运行的 Claude 和相关子进程均已退出。确认后将记录人工核验，并释放旧运行占用的执行名额。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <p className="break-all font-mono text-xs text-muted-foreground">{manualStopRunId}</p>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={() => confirmStop.mutate(manualStopRunId)}>
                已在席位核实停止
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {manuallyConfirmedRunId && <p role="status" className="text-sm text-muted-foreground">已记录人工停止确认。</p>}
      {!recoveryStatus && (
        <p role="status" className="text-sm text-muted-foreground">等待平台核对恢复条件。</p>
      )}
      <p className="text-xs text-muted-foreground">
        已恢复 {resumeCount}/{DELIVERY_STAGE_MAX_RESUMES}{" "}
        次；达到上限后需人工排查并重新规划。
      </p>
      {m.isError && <p role="alert">{m.error.message}</p>}
      {confirmStop.isError && <p role="alert">{confirmStop.error.message}</p>}
    </div>
  );
}
