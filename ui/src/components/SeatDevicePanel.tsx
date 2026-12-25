import { SeatExecutionModel } from "./SeatExecutionModel";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SeatClaudeLaunchSettings } from "./SeatClaudeLaunchSettings";
import type { RegisteredSeat, SeatAiDiagnosis } from "@/api/dsp7-seats";
import { Button } from "@/components/ui/button";
import { SeatClientUpgrade } from "./SeatClientUpgrade";
import { HarnessCapabilities } from "./HarnessCapabilities";
import { seatConnectionLabel, seatConnectionState } from "@/lib/issue-management";

const phaseLabels = { advice:"诊断建议", thinking:"分析中", pending:"等待客户端执行", manual:"需要人工处理", resolved:"复检通过", unavailable:"模型不可用" };
const actionLabels: Record<string,string> = { query_source:"查询诊断数据源",inspect_service:"核验登录服务",inspect_heartbeat:"设备心跳",inspect_configuration:"复核本机配置",refresh_registration:"修复登记漂移",repair_helpers:"修复巡检脚本",manual:"转人工" };
const outcomeLabels: Record<string,string> = { observed:"已取证",healthy:"检查通过",repaired:"已修复",waiting:"暂缓",manual:"需人工核对",unavailable:"无法核验" };

const beijing = (value: string | number) => new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + " 北京时间";

function receiptSummary(result: NonNullable<SeatAiDiagnosis["steps"][number]["result"]>) {
  const facts = [outcomeLabels[result.outcome]];
  for (const [key,label] of [["enabled","启用"],["running","运行"],["matches","任务匹配"],["registered","已登记"]] as const) {
    if (key in result) facts.push(label + "：" + (result[key] === null ? "未知" : result[key] ? "是" : "否"));
  }
  if (result.lastResult !== undefined) facts.push(result.lastResult === 0x41301 ? "计划任务正在运行（0x41301）" : "退出码 0x" + (result.lastResult >>> 0).toString(16));
  if (result.events) facts.push(`${result.events.length} 条事件`, ...result.events.map(e => [beijing(e.at), e.code, e.application, e.category, e.exception].filter(Boolean).join(" ")));
  if (result.limited) facts.push("仅显示部分记录");
  if (result.feeds) facts.push("事件源：" + (result.feeds.join("、") || "无"));
  if (result.windowsEventsAvailable) facts.push("支持 Windows 事件查询");
  if (result.stage) facts.push(result.stage);
  if (result.httpStatus) facts.push("HTTP " + result.httpStatus);
  if (result.failureAt) facts.push("上次失败 " + beijing(result.failureAt));
  if (result.failedChecks?.length) facts.push(result.failedChecks.join("、"));
  return facts.join(" · ");
}

type DiagnosisStep = SeatAiDiagnosis["steps"][number];
type CheckState = "pass" | "problem" | "unknown";
const checkStyles = {
  pass: { mark: "✓", color: "var(--status-task-done)" },
  problem: { mark: "!", color: "var(--destructive)" },
  unknown: { mark: "·", color: "var(--muted-foreground)" },
};

function stepVerdict(step: DiagnosisStep, seat: RegisteredSeat): [CheckState, string] {
  const r = step.result;
  if (!r) return ["unknown", step.action === "manual" ? "需人工核对" : "待回执"];
  if (step.action === "inspect_heartbeat" && (r.failureAt || r.stage || (r.httpStatus ?? 0) >= 400)) {
    const failure = Date.parse(r.failureAt ?? "");
    const lastSeen = Date.parse(seat.presence?.lastSeenAt ?? "");
    if (seat.online && lastSeen > failure) return ["pass", "心跳已恢复"];
    return ["unknown", "恢复待确认"];
  }
  if (step.action === "query_source" && r.outcome === "observed" && r.events)
    return ["unknown", r.events.length ? "已查询" : "无匹配事件"];
  if (r.failedChecks?.length || [r.running, r.enabled, r.matches, r.registered].includes(false))
    return ["problem", "有异常"];
  if (r.outcome === "observed" && step.action === "inspect_configuration" && r.failedChecks?.length === 0)
    return ["pass", "通过"];
  if (r.outcome === "observed" && step.action === "inspect_service" && r.enabled && r.running && (!r.lastResult || r.lastResult === 0x41301))
    return ["pass", "运行正常"];
  if (r.outcome === "healthy" || r.outcome === "repaired") return ["pass", outcomeLabels[r.outcome]];
  return ["unknown", r.outcome === "observed" ? "待核实" : outcomeLabels[r.outcome] ?? "待核实"];
}

function ChecklistRow({ title, detail, status, label }: { title: string; detail: string; status: CheckState; label: string }) {
  const style = checkStyles[status];
  return <li className="flex items-start gap-3 py-2">
    <span className="shrink-0 font-medium" style={{ color: style.color }}><span aria-hidden="true">{style.mark} </span>{label}</span>
    <div className="min-w-0"><p className="font-medium">{title}</p><p className="break-words text-xs text-muted-foreground">{detail}</p></div>
  </li>;
}

// Older consultations persisted only the model's prose. Keep unlabelled text intact.
function AdviceSections({ note, nextSteps }: { note: string; nextSteps?: string[] }) {
  const parts = note.split(/(?:^|[。；;\s])(?:建议下一步|下一步建议|解决方案(?:和建议)?|处理建议|后续建议|建议)[：:]/u);
  const context = nextSteps?.length ? note : parts.length > 1 ? parts.shift()?.trim() : note;
  const items = nextSteps?.length ? nextSteps : context === note ? [] : parts.flatMap(part => part.split(/(?:^|[；;。\s])(?:[（(]?\d{1,2}[)）]|\d{1,2}[、.](?!\d))\s*|[\r\n]+/u))
    .map(item => item.trim()).filter(Boolean);
  return <div className="space-y-3">
    {context && <p className="break-words">{context}</p>}
    {items.length > 0 && <div className="space-y-1"><h4 className="font-medium">解决方案与建议</h4>
      <ol className="list-decimal space-y-2 pl-5">{items.map((item,i) => <li className="break-words" key={i}>{item}</li>)}</ol>
    </div>}
  </div>;
}

export function SeatDevicePanel({ companyId, seat, busy, active, onDiagnose, onCheck, onRefresh }: {
  companyId: string; seat: RegisteredSeat; busy: boolean; active: boolean;
  onDiagnose: (question?: string, asOf?: string) => void; onCheck: () => void; onRefresh: () => void;
}) {
  const [cutoff, setCutoff] = useState("");
  const [question, setQuestion] = useState("");
  const reported = seat.presence?.checks ?? [];
  const doctor = reported.find(c => c.id === "client_doctor");
  const enrollmentHint = "手动登记时，在「设备与诊断 → 本机 Harness 能力」找到对应用途，点击「登记」或「更新登记」，再点击「生成选目录命令」，复制到该席位电脑执行。";
  const checks = reported.filter(c => c.id !== "client_doctor").map(c =>
    c.id === "harness_auto_registration" && c.message.includes("也可运行 harness capability register 显式登记。")
      ? { ...c, message: c.message.replace("也可运行 harness capability register 显式登记。", enrollmentHint) } : c);
  // Match the server's diagnostic evidence across the bridge's two heartbeat phases.
  const presence = seat.presence;
  if (presence?.registrationWarningUntil && presence.registrationWarningUntil > Date.parse(presence.lastSeenAt)
      && !checks.some(c => c.id === "harness_auto_registration")) {
    checks.push({
      id: "harness_auto_registration", status: "warn", label: "Harness 自动登记",
      message: "Harness 能力自动登记未完成，将在空闲时重试。请核对已选研发目录、原生技能文件及客户端版本；" + enrollmentHint,
    });
  }
  const concerns = checks.filter(c => c.status !== "pass");
  const passed = checks.filter(c => c.status === "pass");
  const autostart = checks.find(c => c.id === "autostart");
  const diagnosis = seat.aiDiagnosis;
  const diagnosing = diagnosis?.phase === "thinking" || diagnosis?.phase === "pending";
  const connection = seatConnectionState(seat);
  return <div className="space-y-4" aria-label="设备诊断面板">
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">先查看状态；完整路径、更新步骤与检查说明可展开。</p><div className="flex flex-wrap gap-2"><Button type="button" disabled={busy || !seat.online || !seat.runtime} onClick={onCheck}>检查本机配置</Button><Button type="button" variant="outline" disabled={busy || !seat.online || !seat.runtime} onClick={onRefresh}>更新设备登记</Button></div></div>
    {connection === "offline" && <p className="rounded-md bg-muted p-3 text-sm">电脑离线，当前显示最后上报记录。在对应电脑执行 <code>harness online</code> 上线；未恢复时执行 <code>harness doctor</code>。</p>}
    {connection === "execution_connected" && <p className="rounded-md bg-muted p-3 text-sm">已有运行仍在续约。设备检查与更新登记等待接入桥心跳恢复。</p>}
    <div className="grid gap-3 md:grid-cols-3">
      <div className="space-y-1 rounded-md bg-muted p-3"><p className="text-xs text-muted-foreground">设备连接</p><p className="text-sm font-medium">{seatConnectionLabel[connection]} · {seat.runtime ? "运行配置已登记" : "运行配置待登记"}</p></div>
      <div className="space-y-1 rounded-md bg-muted p-3"><p className="text-xs text-muted-foreground">登录后自动上线</p><p className="text-sm font-medium">{!autostart ? "尚未核验" : autostart.status === "pass" ? "检查通过" : "需要检查"}</p></div>
      <div className="space-y-1 rounded-md bg-muted p-3"><p className="text-xs text-muted-foreground">最近设备检查</p><p className="text-sm font-medium">{checks.length ? `${passed.length} 项通过 · ${concerns.length} 项需查看` : "尚无检查结果"}</p></div>
    </div>
    <section className="space-y-1 rounded-md border border-border p-3 text-sm" aria-label="在线自动诊断">
      <h3 className="font-medium">在线自动诊断</h3>
      <p>{doctor?.message ?? "尚无自动诊断回执。新版客户端在线巡检后会在这里显示结果。"}</p>
      {doctor && seat.presence && <p className="text-xs text-muted-foreground">上次上报的检查时间 · {new Date(seat.presence.checkedAt).toLocaleString()}</p>}
    </section>
    {seat.canConfigure && <section className="space-y-4 rounded-md border border-border p-3 text-sm" aria-label="AI 故障诊断">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h3 className="font-medium">AI 故障诊断</h3>{diagnosis && <p role="status" className="text-xs text-muted-foreground">{phaseLabels[diagnosis.phase]} · {beijing(diagnosis.updatedAt)}</p>}</div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" onClick={() => cutoff ? onDiagnose(question.trim(), new Date(cutoff).toISOString()) : onDiagnose(question.trim() || undefined)} aria-busy={diagnosing}
            disabled={busy || diagnosing || (!!cutoff && (!question.trim() || !(new Date(cutoff).getTime() <= Date.now()))) || (!question.trim() && (!seat.online || seat.presence?.acceptingWork === false || !seat.presence?.capabilities?.includes("seat-ai-doctor-v1")))}>
            {diagnosing ? "正在诊断" : "发起 AI 诊断"}
          </Button>
        </div>
      </div>
      <label className="block space-y-1"><span>想诊断什么？</span>
        <Textarea maxLength={1000} value={question} onChange={event => setQuestion(event.target.value)}
          placeholder="例如：诊断上一次失败的原因，或上一次席位为什么掉线" />
      </label>
      <label>查找此时间前结束的运行（可选，本地时间）
        <Input type="datetime-local" step="1" value={cutoff} onChange={event => setCutoff(event.target.value)} />
      </label>
      {diagnosis ? <>
        {diagnosis.historicalCutoff && <p>查询截止 · {beijing(diagnosis.historicalCutoff)}</p>}
        {diagnosis.endedBecause && <p>{diagnosis.endedBecause}</p>}
        {diagnosis.question && <p>本次提问 · {diagnosis.question}</p>}
        {diagnosis.subject && <div>
          {diagnosis.subject.verifiedStop && <p>已核实 · {diagnosis.subject.verifiedStop}</p>}
          <p>关联运行 · {diagnosis.subject.runId.slice(0, 8)} · {diagnosis.subject.status} · {beijing(diagnosis.subject.finishedAt)}</p>
          {diagnosis.subject.taskId && <p>任务编号 · {diagnosis.subject.taskId}</p>}
          {diagnosis.subject.revokedAt && <p>执行许可撤销 · {beijing(diagnosis.subject.revokedAt)} · {diagnosis.subject.auditReason ?? "核验详情未记录"}</p>}
        </div>}
        {!diagnosing && <AdviceSections note={diagnosis.note} nextSteps={diagnosis.nextSteps}/>}
        <div><h4 className="font-medium">检查清单</h4>
          <ul className="divide-y divide-border">{concerns.map(c =>
            <ChecklistRow key={"presence-"+c.id} title={c.label} detail={"最近设备上报 · "+c.message} status="problem" label={c.status === "warn" ? "告警" : "失败"}/>)}
            {diagnosis.steps.map(step => {
              const [status, label] = stepVerdict(step, seat);
              return <ChecklistRow key={step.id} status={status} label={label} title={[actionLabels[step.action] ?? step.action,step.query?.name].filter(Boolean).join(" · ")}
                detail={step.result ? receiptSummary(step.result) : step.reason}/>;
            })}
          </ul>
          {!diagnosis.steps.length && !concerns.length && <p className="text-muted-foreground">暂无检查回执</p>}
        </div>
        {diagnosis.previousReport && <details>
          <summary className="cursor-pointer">上一次诊断 · {beijing(diagnosis.previousReport.updatedAt)}</summary>
          {diagnosis.previousReport.question && <p>{diagnosis.previousReport.question}</p>}
          <AdviceSections note={diagnosis.previousReport.note} nextSteps={diagnosis.previousReport.nextSteps}/>
        </details>}
        {diagnosing && <p role="status" className="text-muted-foreground">{diagnosis.phase === "pending" ? "等待客户端回传检查结果" : "AI 正在分析已有回执"}</p>}
      </> : <p>{seat.presence?.capabilities?.includes("seat-ai-doctor-v1") ? "尚无故障诊断记录" : "等待支持 AI 诊断的客户端上报心跳"}</p>}
    </section>}
    <SeatClientUpgrade companyId={companyId} seat={seat} active={active} />
    {active && seat.canConfigure && seat.executionTransport === "outbound" && <SeatExecutionModel key={seat.agentId} companyId={companyId} seat={seat} />}
    {seat.runtime?.runtimeKind!=="deepseek"&&<SeatClaudeLaunchSettings companyId={companyId} seat={seat} />}
    <HarnessCapabilities companyId={companyId} agentId={seat.agentId} canConfigure={seat.canConfigure} active={active} defaultRoot={seat.runtime?.harnessRoot} runtime={seat.runtime} />
    <details className="rounded-md border border-border p-3 text-sm"><summary className="cursor-pointer font-medium">{seat.runtime?.runtimeKind==="deepseek"?"DeepSeek Harness":"Claude"} 与设备运行配置 · {seat.runtime?.sdkVersion ?? seat.runtime?.claudeVersion ?? "待登记"}</summary><div className="mt-3 space-y-3"><dl className="grid gap-3 break-all md:grid-cols-2">
      <div><dt className="text-muted-foreground">执行环境</dt><dd>{seat.environmentName}</dd></div><div><dt className="text-muted-foreground">运行器路径</dt><dd className="font-mono">{seat.runtime?.sdkPython ?? seat.runtime?.claudeCommand ?? "未登记"}</dd></div>
      <div><dt className="text-muted-foreground">运行配置来源</dt><dd className="font-mono">{seat.runtime?.runtimeKind==="deepseek"?"席位私有 DeepSeek 配置":seat.runtime?.claudeSettingsFile ?? "Claude 本机默认配置"}</dd></div><div><dt className="text-muted-foreground">默认研发 Harness 根目录</dt><dd className="font-mono">{seat.runtime?.harnessRoot ?? "未登记"}</dd></div>
      <div><dt className="text-muted-foreground">登记版本／检查时间</dt><dd>{seat.runtime?.revision ?? "无"} · {seat.runtime ? new Date(seat.runtime.checkedAt).toLocaleString() : "未检查"}</dd></div>
    </dl><p className="text-xs text-muted-foreground">修改运行器配置或路径后更新设备登记。启动任务仍会校验本机环境；在线只证明接入桥通信正常。</p><p>{seat.message}</p></div></details>
    <section className="space-y-3" aria-label="设备检查结果"><h3 className="font-medium">诊断结果 · {concerns.length} 项需查看</h3>{concerns.map(c => <div key={c.id} className="space-y-1 rounded-md border border-border p-3 text-sm"><p className={c.status === "fail" ? "font-medium text-destructive" : "font-medium"}>{c.status === "fail" ? "失败" : "提示"} · {c.label}</p><p className="text-muted-foreground">{c.message}</p></div>)}{!checks.length && <p className="text-sm text-muted-foreground">尚无检查结果，请在设备在线后检查本机配置。</p>}
      {!!passed.length && <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">已通过 {passed.length} 项 · 展开查看</summary><div className="mt-3 space-y-3">{passed.map(c => <div key={c.id}><p>{c.label}</p><p className="text-muted-foreground">{c.message}</p></div>)}</div></details>}
    </section>
    <details className="text-sm"><summary className="cursor-pointer text-muted-foreground">自动上线与会话采集说明</summary><div className="mt-3 space-y-2"><p>{autostart?.message ?? "更新客户端后检查自动上线配置。"}</p><p>自动上线需要登录对应电脑用户；退出登录、休眠或断网可能离线。离线时的检查仅为历史记录。</p><p>{seat.presence?.capabilities?.includes("managed-session-v1") ? "支持受管会话采集，任务页展示已采集对话与阶段。" : "尚未上报受管会话采集能力，请更新客户端。"} 独立会话和更新前历史不保证补采，缺口会单独标注。</p></div></details>
  </div>;
}
