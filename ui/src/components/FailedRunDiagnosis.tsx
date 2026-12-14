import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SeatRunDiagnosis } from "@paperclipai/shared";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";

const time = (value?: string | null) => value ? new Date(value).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai",hour12:false}) + " 北京时间" : "无记录";
export function isFailedRun(status?: string) {
  return status === "failed" || status === "timed_out" || status === "interrupted";
}
const signalNames = {
  terminal_agent_lost: "终端包装程序失去 agent 连接",
  network_error: "API 网络异常", permit_expired: "执行许可到期", unverified_delivery: "交付未核验",
};

export function FailedRunDiagnosis({ companyId, seatId, runId }: { companyId: string; seatId: string; runId: string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const key = ["failed-run-diagnosis", companyId, seatId, runId];
  const url = `/companies/${companyId}/dsp7-seats/${seatId}/runs/${runId}/diagnosis`;
  const query = useQuery({ queryKey: key, queryFn: () => api.get<SeatRunDiagnosis | null>(url),
    enabled: open, retry: false, refetchInterval: q => open && ["pending","analyzing"].includes(q.state.data?.phase ?? "") ? 3000 : false });
  const start = useMutation({ mutationFn: (reuseEvidence: boolean) => api.post<SeatRunDiagnosis>(url, reuseEvidence ? {reuseEvidence} : {}),
    onSuccess: report => qc.setQueryData(key, report) });
  const d = query.data;
  const busy = start.isPending || d?.phase === "pending" || d?.phase === "analyzing";
  return <details open={open} onToggle={e => setOpen(e.currentTarget.open)} className="rounded-md border border-border p-3 text-sm">
    <summary className="cursor-pointer font-medium">本次失败诊断 · {runId.slice(0, 8)}</summary>
    {open && <div className="mt-2 space-y-2">
      {query.isPending && <p role="status">正在读取诊断记录…</p>}
      {(query.error || start.error) && <p role="alert">{(query.error ?? start.error)?.message}</p>}
      {query.isSuccess && <Button size="sm" variant="outline" disabled={busy} onClick={() => start.mutate(false)}>
        {busy ? "诊断中" : d ? "重新取证并诊断" : "诊断本次运行"}
      </Button>}
      {d && <>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => start.mutate(true)}>用已有证据重新分析</Button>
        {d.collectedAt && <p>本机回执时间 · {time(d.collectedAt)}</p>}
        {d.analysis && <>
          <h4>已确认事实</h4>
          <ul>{d.analysis.facts.map((fact,i) => <li key={i}>{fact.field} · {fact.value}</li>)}</ul>
          <h4>可能原因</h4>
          {d.analysis.hypotheses.length ? d.analysis.hypotheses.map((item,i) => <details key={i}>
            <summary>{item.explanation}</summary>
            {item.evidence.map((fact,j) => <p key={j}>{fact.field} · {fact.value}</p>)}
          </details>) : <p>现有证据不足以支持具体原因。</p>}
          {d.analysis.missing.length > 0 && <><h4>尚缺证据</h4><ul>{d.analysis.missing.map((item,i) => <li key={i}>{item}</li>)}</ul></>}
          {d.analysis.nextSteps.length > 0 && <><h4>下一步检查</h4><ul>{d.analysis.nextSteps.map((item,i) => <li key={i}>{item}</li>)}</ul></>}
        </>}
        {d.platform.verifiedStop && <p>已核实 · {d.platform.verifiedStop}</p>}
        <p role="status" className="whitespace-pre-wrap">{d.note}</p>
        <p>平台记录 · {time(d.platform.startedAt)} 至 {time(d.platform.finishedAt)} · {d.platform.errorCode ?? d.platform.status} · 退出码 {d.platform.exitCode ?? "未知"}</p>
        <p>最后续约 {time(d.platform.renewedAt)} · 进程退出上报 {time(d.platform.exitObservedAt)} · 进程树停止核实 {time(d.platform.treeVerifiedAt)}</p>
        {d.platform.logIndicators?.length > 0 && <p>运行日志特征 · {d.platform.logIndicators.join("、")}</p>}
        {d.platform.expiresAt && <p>许可有效至 {time(d.platform.expiresAt)}</p>}
        {d.platform.revokedAt && <p>许可撤销 {time(d.platform.revokedAt)}</p>}
        {d.platform.audit && <p>撤销审计 · {time(d.platform.audit.at)} · {d.platform.audit.checkFailure ?? "未记录核验失败详情"}</p>}
        {d.platform.stopReason && <p>执行许可结束原因 · {d.platform.stopReason}</p>}
        {d.platform.terminalAgentLost && <p>运行日志记录到终端包装程序失去 agent 连接。</p>}
        {d.local ? <>
          {(["session", "summary"] as const).map(k => <p key={k}>{k}.json · {d.local?.[k]
            ? [d.local[k].status, "退出码 " + (d.local[k].exitCode ?? "未知"), time(d.local[k].finishedAt), d.local[k].stopReason,
              d.local[k].disconnectedAt && "终端断开 " + time(d.local[k].disconnectedAt),
              d.local[k].pid && "子进程 PID " + d.local[k].pid,
              d.local[k].wrapperPid && "包装程序 PID " + d.local[k].wrapperPid,
              d.local[k].supervisorPid && "监督进程 PID " + d.local[k].supervisorPid].filter(Boolean).join(" · ")
            : "缺少该运行的有效记录"}</p>)}
          {d.local.signals.map(s => <p key={s}>{signalNames[s]}</p>)}
          {d.local.crashes.map((e, i) => <p key={i}>{time(e.at)} · Windows 事件 {e.eventId} · {e.application} · 模块 {e.module ?? "未知"} · 异常码 {e.exception ?? "未知"}{e.pid ? " · PID " + e.pid : ""}{e.reportId ? " · 报告 " + e.reportId : ""}</p>)}
          {!d.local.crashes.length && <p>{d.local.windowsEvents === "queried" ? "退出前后两分钟内未发现匹配的 Windows 崩溃事件。" : d.local.windowsEvents === "not_windows" ? "此席位无需检查 Windows 事件。" : "无法读取 Windows 事件。"}</p>}
        </> : <p>{{ requested: "尚无原电脑的本机证据。", offline: "原电脑离线。本轮使用平台记录，恢复在线后可重新诊断。", unsupported: "本轮使用平台记录。升级席位客户端后可重新诊断以采集本机证据。", machine_unverified: "本轮使用平台记录，无法核实原运行电脑。" }[d.collection]}</p>}
      </>}
    </div>}
  </details>;
}
