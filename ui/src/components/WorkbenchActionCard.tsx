import type { WorkbenchAction, WorkbenchActionKind } from "@/lib/workbench";
import { createIssueDetailLocationState } from "@/lib/issueDetailBreadcrumb";
import { timeAgo } from "@/lib/timeAgo";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";

export const actionLabels: Record<WorkbenchActionKind, string> = { work: "待人工办理", question: "待回答", review: "待评审", approval: "待审批", recovery: "待恢复与核实", local: "待本机确认", assignment: "待安排负责人" };

export function WorkbenchActionCard({ action, userNames, returnHref }: { action: WorkbenchAction; userNames: Map<string, string>; returnHref: string }) {
  const owner = action.ownerUserId ? userNames.get(action.ownerUserId) ?? "人员信息待同步" : "待组织管理员安排";
  const state = action.taskId ? createIssueDetailLocationState("工作台", returnHref, "issues") : undefined;
  return <article className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
    <p className="text-xs font-medium text-primary">{actionLabels[action.kind]}{action.row?.issue.identifier ? ` · ${action.row.issue.identifier}` : ""}</p>
    <h3 className="text-sm font-semibold"><Link state={state} to={action.href}>{action.title}</Link></h3>
    <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm text-muted-foreground">{action.reason}</p>
    <p className="text-xs text-muted-foreground">处理负责人：{owner} · {timeAgo(action.createdAt)}{action.row?.seat ? ` · ${action.row.seat.name}${action.row.seat.online ? "" : "（离线）"}` : ""}</p>
    {action.affectedTasks && <details className="text-sm"><summary className="cursor-pointer">受影响任务（{action.affectedTasks.length}）</summary><ul className="space-y-2 pt-2">{action.affectedTasks.map(row => <li key={row.issue.id}><Link state={createIssueDetailLocationState("工作台", returnHref, "issues")} className="underline" to={`/issues/${row.issue.identifier ?? row.issue.id}`}>{row.issue.identifier} · {row.issue.title}</Link></li>)}</ul></details>}
    <Button className="mt-auto self-start" variant="outline" size="sm" asChild><Link state={state} to={action.href}>{action.actionLabel}</Link></Button>
  </article>;
}
