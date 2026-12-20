import { useQuery } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";

export function trackerReceiptLabel(comments: Pick<IssueComment, "authorAgentId" | "body">[], agentId: string) {
  for (const { authorAgentId, body } of comments) {
    if (authorAgentId !== agentId) continue;
    const receipt = /^Tracker 补报 · [A-Z][A-Z0-9_]*-\d+ · ([^\n]{1,120})$/.exec(body);
    if (receipt) return receipt[1];
    if (/^tracker: reported\r?$/m.test(body)) return "已上报，回执已核验";
    if (/^tracker: allowed_degradation\r?$/m.test(body)) return "仅本地留档，待补报";
  }
  return null;
}

export function TrackerReportStatus({ issue }: { issue: Issue }) {
  const enabled = issue.status === "done" && !!issue.assigneeAgentId;
  const result = useQuery({
    queryKey: ["tracker-receipt", issue.companyId, issue.id, issue.assigneeAgentId],
    queryFn: () => issuesApi.listComments(issue.id, { order: "desc" }),
    enabled,
    refetchInterval: 60000,
  });
  if (!enabled) return null;
  if (result.isError) return <p role="alert">Tracker 上报状态读取失败</p>;
  const label = trackerReceiptLabel(result.data ?? [], issue.assigneeAgentId!);
  return label ? <p role="status">Tracker 上报：{label}</p> : null;
}
