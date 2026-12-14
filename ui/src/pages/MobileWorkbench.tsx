import { useEffect } from "react";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useWorkbench } from "@/hooks/useWorkbench";
import { Link, useLocation, useSearchParams } from "@/lib/router";
import { createIssueDetailLocationState } from "@/lib/issueDetailBreadcrumb";
import { Button } from "@/components/ui/button";
import { WorkbenchActionCard } from "@/components/WorkbenchActionCard";

export function MobileWorkbench() {
  const { selectedCompanyId } = useCompany();
  return selectedCompanyId
    ? <PersonalWorkbench key={selectedCompanyId} companyId={selectedCompanyId} />
    : <p>请先选择组织。</p>;
}

function PersonalWorkbench({ companyId }: { companyId: string }) {
  const [params] = useSearchParams();
  const tab = params.get("tab") === "following" ? "following" : "pending";
  const work = useWorkbench(companyId, tab);
  const location = useLocation();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => { setBreadcrumbs([{ label: "手机工作台" }]); }, [setBreadcrumbs]);
  const returnHref = location.pathname + location.search;
  const following = tab === "following";
  const count = following ? work.rows.length : work.actions.length;
  return <section className="mx-auto w-full max-w-xl space-y-4">
    <header className="flex items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">手机工作台</h1>
      <Button size="sm" variant="ghost" onClick={work.refresh}>刷新</Button>
    </header>
    <nav aria-label="手机工作台视图" className="flex gap-2">
      <Button asChild variant={following ? "ghost" : "secondary"}><Link to="/m" aria-current={!following ? "page" : undefined}>待我处理</Link></Button>
      <Button asChild variant={following ? "secondary" : "ghost"}><Link to="/m?tab=following" aria-current={following ? "page" : undefined}>我的关注</Link></Button>
    </nav>
    {!work.complete && <p role={work.isError ? "alert" : "status"} className="text-sm text-muted-foreground">
      {work.isError ? "部分数据读取失败，请刷新重试。" : "正在核对个人任务与待办…"}
    </p>}
    <section className="space-y-3" aria-label={following ? "关注的任务" : "个人待办"}>
      {count > 0 && <p className="text-sm text-muted-foreground">{work.complete ? "共" : "已加载"} {count} {following ? "个任务" : "项待办"}</p>}
      {following ? work.rows.map(({ issue, conclusion, execution }) =>
        <Link key={issue.id} to={`/issues/${issue.identifier ?? issue.id}`}
          state={createIssueDetailLocationState("我的关注", returnHref, "issues")}
          className="block space-y-1 rounded-lg border border-border p-3">
          <p className="text-xs text-muted-foreground">{issue.identifier} · {conclusion.label}</p>
          <p className="break-words font-medium">{issue.title}</p>
          <p className="break-words text-sm text-muted-foreground">{execution.reason}</p>
        </Link>
      ) : work.actions.map(action => <WorkbenchActionCard key={action.id} action={action} userNames={work.userNames} returnHref={returnHref} />)}
      {!count && work.complete && <p className="text-sm text-muted-foreground">{following ? "当前没有你负责或所属席位的任务。" : "当前没有需要你处理的事项。"}</p>}
    </section>
    <Link className="text-sm underline" to="/dashboard">打开桌面工作台</Link>
  </section>;
}
