import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  organizationExtensionKinds, organizationExtensionPurposes, organizationExtensionStates,
  type OrganizationExtensionAction, type OrganizationExtensionContribution,
  type OrganizationExtensionSummary, type OrganizationExtensionResource,
} from "@paperclipai/shared";
import { ArrowLeft, Puzzle, Search } from "lucide-react";
import { Link, useActiveCompanyPrefix, useParams, useSearchParams } from "@/lib/router";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { organizationExtensionsApi } from "@/api/organization-extensions";
import { projectsApi } from "@/api/projects";
import { getAdapterDisplay } from "@/adapters/adapter-display-registry";
import { findUIAdapter } from "@/adapters/registry";
import { skillRoute } from "@/lib/company-skill-routes";
import { authApi } from "@/api/auth";
import { queryKeys } from "@/lib/queryKeys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const selectStyle = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";
const purposeLabels = {
  page: "独立页面", dashboardWidget: "看板组件", deliveryEvidence: "交付证据", deliveryCheck: "必需检查",
};
const kindLabels = {
  plugin: "系统插件", skill: "Skill", connection: "Apps / MCP", adapter: "Adapter", environment: "执行环境", harness: "Harness",
};
const sourceLabels = { ...kindLabels, delivery: "交付配置" };
const scopeLabels = { organization: "组织通用", personal: "个人使用", project: "项目范围", mixed: "多种范围" };
const transportLabels = { mcp_remote: "远程 MCP", local_stdio: "本地 MCP", rest_api: "REST API", chat_sdk: "消息通道", runtime_auth: "运行认证" };
const healthLabels = {
  unknown: "未知", healthy: "正常", degraded: "降级", failed: "失败",
  unchecked: "未检查", ok: "正常", error: "异常", missing_secret: "缺少凭据",
};
const driverLabels: Record<string, string> = { local: "本机", ssh: "SSH", sandbox: "沙箱", plugin: "插件驱动" };
const roleLabels: Record<string, string> = {
  "requirements-analysis": "需求分析", "requirements-review": "需求评审", "system-design": "系统设计",
  coding: "编码", "bug-fix": "缺陷修复", "code-review": "代码评审", "design-review": "设计评审",
  "test-case-review": "用例评审", "test-cases": "测试用例", "functional-test": "功能测试",
};
const stateLabels = { available: "可用", configured: "已绑定", needsAttention: "待处理" };
const runtimeLabels: Record<OrganizationExtensionSummary["runtimeState"], string> = {
  ready: "就绪", installed: "已安装", disabled: "实例已停用", organizationDisabled: "组织已停用",
  error: "启动异常", missing: "未登记", upgrade_pending: "待升级", uninstalled: "已卸载",
  registered: "已登记", active: "已启用", archived: "已归档", draft: "草稿",
  restricted: "新建时不可选", attention: "连接需处理", incompatible: "不兼容",
};
const reasonLabels = {
  surfaceUnavailable: "当前工作台未挂载此看板组件",
  accessRestricted: "当前角色无法打开插件页面",
  pluginUnavailable: "插件当前不可用",
  noPageEntry: "此贡献暂无独立入口",
  contributionMissing: "当前制品未声明该交付贡献",
  deliveryStatusUnavailable: "交付配置暂时无法读取",
};
const grantLabels = {
  granted: "已授权", revoked: "已撤销", missing: "未授权", digestMismatch: "当前制品待授权",
  unknown: "授权暂时无法读取",
};

function ActionLink({ action }: { action: OrganizationExtensionAction }) {
  const prefix = useActiveCompanyPrefix();
  if (action.target === "deliveryTemplate") {
    const path = "/delivery-chain" + (action.projectId ? "?projectId=" + encodeURIComponent(action.projectId) : "");
    return <Button variant="outline" size="sm" asChild>
      <Link to={path}>{action.manage ? "配置交付模板" : "查看交付模板"}</Link>
    </Button>;
  }
  if ("skillId" in action) return <DirectoryLink to={skillRoute(action.skillId)}>打开 Skill</DirectoryLink>;
  if ("connectionId" in action) return <DirectoryLink to={`/apps/${encodeURIComponent(action.connectionId)}/permissions`}>打开连接</DirectoryLink>;
  if ("environmentId" in action) return <DirectoryLink to={`/company/settings/instance/environments/${encodeURIComponent(action.environmentId)}/edit`}>管理环境</DirectoryLink>;
  if ("seatId" in action) return <DirectoryLink to={`/seats?${new URLSearchParams({ seat: action.seatId, view: "work" })}`}>打开席位</DirectoryLink>;
  if ("pluginKey" in action) return <DirectoryLink to={`/extensions/plugin/${encodeURIComponent(action.pluginKey)}`}>查看驱动插件</DirectoryLink>;
  if (action.target === "agents") return <DirectoryLink to="/agents/all">查看 Agent</DirectoryLink>;
  if (action.target === "adapterSettings") return <DirectoryLink to="/company/settings/instance/adapters">Adapter 设置</DirectoryLink>;
  if (!("pluginId" in action)) return null;
  if (action.target === "pluginPage" && !prefix) return null;
  const path = action.target === "pluginSettings" ? "/company/settings/instance/plugins/" :
    "/" + prefix + "/plugins/";
  return <Button variant="outline" size="sm" asChild>
    <Link to={path + encodeURIComponent(action.pluginId)}>
      {action.target === "pluginSettings" ? "插件设置" : "打开页面"}
    </Link>
  </Button>;
}

function DirectoryLink({ to, children }: { to: string; children: string }) {
  return <Button variant="outline" size="sm" asChild><Link to={to}>{children}</Link></Button>;
}

function ResourceDetails({ resource }: { resource: OrganizationExtensionResource }) {
  if (resource.kind === "harness") {
    return <section className="grid gap-3">
      {!!resource.roles?.length && <p className="text-sm">能力角色 · {resource.roles.map(role => roleLabels[role]).join("、")}</p>}
      <h2 className="font-semibold">席位登记</h2>
      <p className="text-sm text-muted-foreground">执行就绪由派单时核验。</p>
      {resource.registrations.length ? <ul className="divide-y divide-border rounded-lg border border-border bg-card">
        {resource.registrations.map(row => <li key={row.id} className="grid gap-3 p-4 sm:grid-cols-2">
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="break-words font-medium">{row.seatName}</h3>
              <Badge variant="secondary">{findUIAdapter(row.adapterType)?.label ?? getAdapterDisplay(row.adapterType).label}</Badge>
              <Badge variant="outline">{row.selectedForRouting ? "路由已选用" : "路由未选用"}</Badge>
            </div>
            <p className="text-sm text-muted-foreground">{row.projectName ?? scopeLabels[row.scope]}</p>
            <p className="text-sm">{row.roles.map(role => roleLabels[role]).join("、")}</p>
          </div>
          <div className="flex flex-wrap items-start gap-2 sm:justify-end">
            {row.commit && <Badge variant="outline">提交 <code className="font-mono">{row.commit}</code></Badge>}
            {row.manifestDigest && <Badge variant="outline">内容摘要 <code className="font-mono">{row.manifestDigest}</code></Badge>}
            <ActionLink action={{ target: "seat", seatId: row.seatId }} />
          </div>
        </li>)}
      </ul> : <p className="text-sm text-muted-foreground">当前账号没有可查看的席位登记。</p>}
    </section>;
  }
  const groups: [string, string][] = (() => {
    switch (resource.kind) {
      case "skill": return [["来源", resource.source === "catalog" ? "平台技能目录" : "组织技能"]];
      case "connection": return [["所属应用", resource.application], ["接入方式", transportLabels[resource.transport]], ["最近登记的健康状态", healthLabels[resource.health]]];
      case "adapter": return [["适配器类型", resource.adapterType], ["可见 Agent", String(resource.agentCount)]];
      case "environment": return [["驱动", driverLabels[resource.driver] ?? resource.driver], ["关联的可见 Agent", String(resource.agentCount)]];
    }
  })();
  return <dl className="grid gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-2">
    {groups.map(([label, value]) => <div key={label} className="grid gap-1">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium">{value}</dd>
    </div>)}
  </dl>;
}

function displayName(item: OrganizationExtensionSummary) {
  return item.kind === "adapter" ? getAdapterDisplay(item.id).label : item.name;
}

function Contribution({ contribution, projectId }: { contribution: OrganizationExtensionContribution; projectId?: string }) {
  const delivery = "grant" in contribution ? contribution : null;
  return <li className="grid gap-3 p-4">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="break-words font-medium">{contribution.name}</h3>
      <Badge variant="secondary">{purposeLabels[contribution.purpose]}</Badge>
      <Badge variant="outline">{stateLabels[contribution.state]}</Badge>
    </div>
    {contribution.reason && <p className="text-sm text-muted-foreground">{reasonLabels[contribution.reason]}</p>}
    {delivery && <div className="grid gap-2 text-sm">
      <p>{grantLabels[delivery.grant.state]}
        {delivery.grant.source && <> · {delivery.grant.source === "project" ? "项目授权" : projectId ? "继承组织授权" : "组织授权"}</>}
      </p>
      {delivery.bindings.length ? <ul className="grid gap-2">
        {delivery.bindings.map(binding => <li key={binding.bindingId} className="break-words text-muted-foreground">
          {binding.bindingId} · {binding.templateScope === "project" ? "项目模板" : "组织模板"} v{binding.revision}
          {binding.pinnedVersion && <> · 固定版本 {binding.pinnedVersion}</>}
          {binding.pinState === "mismatch" && " · 模板固定版本待更新"}
          {binding.pinState === "unavailable" && " · 固定制品不可用"}
          {binding.connectionState === "unavailable" && " · 共享连接不可用"}
          {binding.connectionState === "unknown" && " · 共享连接状态未知"}
        </li>)}
      </ul> : <p className="text-muted-foreground">{delivery.grant.state === "unknown" ? "模板状态未知" : "未绑定到当前模板"}</p>}
    </div>}
    {contribution.action && <div><ActionLink action={contribution.action} /></div>}
  </li>;
}

export function OrganizationExtensions() {
  const { selectedCompanyId, companies } = useCompany();
  const { companyPrefix } = useParams<{ companyPrefix?: string }>();
  const companyId = companyPrefix
    ? companies.find(company => company.issuePrefix.toUpperCase() === companyPrefix.toUpperCase())?.id
    : selectedCompanyId;
  const { setBreadcrumbs } = useBreadcrumbs();
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession, enabled: false });
  const sessionId = session.data?.session.id;
  const { kind: detailKind, id } = useParams<{ kind?: string; id?: string }>();
  const [search, setSearch] = useSearchParams();
  const projectId = search.get("projectId") || undefined;
  const q = search.get("q") || "";
  const [settledSearch, setSettledSearch] = useState(q);
  const searchPending = !id && q !== settledSearch;
  const kind = organizationExtensionKinds.find(value => value === search.get("kind"));
  const purpose = !kind || kind === "plugin" ? organizationExtensionPurposes.find(value => value === search.get("purpose")) : undefined;
  const state = organizationExtensionStates.find(value => value === search.get("state"));
  const cursor = search.get("cursor") || undefined;
  const filters = { projectId, q: settledSearch, kind, purpose, state, cursor };
  const returnTo = "/extensions" + (search.size ? "?" + search.toString() : "");

  useEffect(() => {
    setBreadcrumbs([{ label: "扩展中心", href: id ? returnTo : undefined }]);
  }, [setBreadcrumbs, id, returnTo]);
  useEffect(() => {
    if (!searchPending) return;
    const timeout = window.setTimeout(() => setSettledSearch(q), 250);
    return () => window.clearTimeout(timeout);
  }, [q, searchPending]);

  const projects = useQuery({
    queryKey: ["extension-directory-projects", sessionId, companyId],
    queryFn: () => projectsApi.list(companyId!),
    enabled: !!companyId && !id,
  });
  const list = useQuery({
    queryKey: ["organization-extensions", sessionId, companyId, filters],
    queryFn: ({ signal }) => organizationExtensionsApi.list(companyId!, filters, signal),
    enabled: !!companyId && !id && !searchPending,
    refetchOnMount: "always",
    retry: false,
  });
  const detail = useQuery({
    queryKey: ["organization-extensions", sessionId, companyId, projectId, detailKind, id],
    queryFn: ({ signal }) => organizationExtensionsApi.detail(companyId!, detailKind!, id!, projectId, signal),
    enabled: !!companyId && !!detailKind && !!id,
    refetchOnMount: "always",
    retry: false,
  });

  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (key !== "cursor") next.delete("cursor");
    if (key === "kind" && value && value !== "plugin") next.delete("purpose");
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next, { replace: key === "q" });
  }

  if (!companyId) return <p>请先选择组织。</p>;
  const source = id ? detail.data?.sources : list.data?.sources;
  const failedSources = Object.entries(source ?? {}).flatMap(([key, state]) =>
    state === "unavailable" ? [sourceLabels[key as keyof typeof sourceLabels]] : []);
  const query = id ? detail : list;
  const item = detail.data?.item;

  return <main className="grid gap-5">
    {id ? <div><Button variant="ghost" size="sm" asChild><Link to={returnTo}><ArrowLeft />返回扩展中心</Link></Button></div> :
      <header><h1 className="text-2xl font-semibold">扩展中心</h1></header>}
    {!id && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <label className="grid gap-2 text-sm">项目范围
        <select className={selectStyle} value={projectId ?? ""} onChange={event => setFilter("projectId", event.target.value)}>
          <option value="">组织默认</option>
          {projectId && !projects.data?.some(project => project.id === projectId) &&
            <option value={projectId}>已选项目</option>}
          {projects.data?.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="grid gap-2 text-sm">搜索扩展
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
          <Input className="pl-9" value={q} maxLength={120} onChange={event => setFilter("q", event.target.value)} placeholder="名称、用途或贡献键" />
        </div>
      </label>
      <label className="grid gap-2 text-sm">扩展类型
        <select className={selectStyle} value={kind ?? ""} onChange={event => setFilter("kind", event.target.value)}>
          <option value="">全部扩展</option>
          {organizationExtensionKinds.map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}
        </select>
      </label>
      <label className="grid gap-2 text-sm">贡献类型
        <select className={selectStyle} value={purpose ?? ""} disabled={!!kind && kind !== "plugin"} onChange={event => setFilter("purpose", event.target.value)}>
          <option value="">全部类型</option>
          {organizationExtensionPurposes.map(value => <option key={value} value={value}>{purposeLabels[value]}</option>)}
        </select>
      </label>
      <label className="grid gap-2 text-sm">状态
        <select className={selectStyle} value={state ?? ""} onChange={event => setFilter("state", event.target.value)}>
          <option value="">全部状态</option>
          {organizationExtensionStates.map(value => <option key={value} value={value}>{stateLabels[value]}</option>)}
        </select>
      </label>
    </div>}
    {!id && projects.isError && <p role="alert" className="text-sm text-destructive">项目列表无法读取。<Button variant="ghost" size="sm" onClick={() => void projects.refetch()}>重试</Button></p>}
    {(query.isPending || searchPending) && <p role="status" className="text-sm text-muted-foreground">正在读取扩展…</p>}
    {!searchPending && query.isError && <div role="alert" className="flex items-center gap-3 rounded-md border border-border p-4 text-sm">
      <p>{query.error.message}</p><Button variant="outline" size="sm" onClick={() => void query.refetch()}>重试</Button>
    </div>}
    {!searchPending && !query.isError && failedSources.length > 0 && <div role="status" className="flex items-center gap-3 rounded-md border border-border p-4 text-sm">
      <span>暂时无法读取：{failedSources.join("、")}</span><Button variant="outline" size="sm" onClick={() => void query.refetch()}>重试</Button>
    </div>}
    {!id && !searchPending && !query.isError && list.data && <section aria-label="扩展列表" className="grid gap-3">
      {list.data.items.length ? <ul className="divide-y divide-border rounded-lg border border-border bg-card">
        {list.data.items.map(row => <li key={row.kind + ":" + row.id} className="grid gap-3 p-4 sm:grid-cols-3 sm:items-center">
          <div className="flex min-w-0 items-start gap-3 sm:col-span-2">
            <Puzzle className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="grid gap-1">
              <Link className="break-words font-medium hover:underline" to={`/extensions/${row.kind}/${encodeURIComponent(row.id)}${search.size ? "?" + search.toString() : ""}`}>
                {displayName(row)}
              </Link>
              {row.description && <p className="break-words text-sm text-muted-foreground">{row.description}</p>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{kindLabels[row.kind]}</Badge>
            <Badge variant="outline">{runtimeLabels[row.runtimeState]}</Badge>
            {row.scope && <span className="text-sm text-muted-foreground">{scopeLabels[row.scope]}</span>}
            {row.kind === "harness" && !!row.seatCount && <span className="text-sm text-muted-foreground">
              {row.seatCount} 个可见席位
            </span>}
            {row.states.includes("needsAttention") && <Badge variant="outline">待处理</Badge>}
            {row.kind === "plugin" && <span className="text-sm text-muted-foreground">
              {row.configuredCount} 项已绑定 · {row.contributionCount} 项可见贡献
            </span>}
          </div>
        </li>)}
      </ul> : <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-5">
        <p>{q || kind || purpose || state ? "没有符合筛选条件的扩展。" : "当前范围暂无可查看的扩展。"}</p>
        {(q || kind || purpose || state) && <Button variant="outline" size="sm" onClick={() => setSearch(projectId ? { projectId } : {})}>清除筛选</Button>}
      </div>}
      {(cursor || list.data.nextCursor) && <div className="flex justify-end gap-2">
        {cursor && <Button variant="outline" size="sm" onClick={() => setFilter("cursor", "")}>返回第一页</Button>}
        {list.data.nextCursor && <Button variant="outline" size="sm" onClick={() => setFilter("cursor", list.data!.nextCursor!)}>下一页</Button>}
      </div>}
    </section>}
    {id && item && !query.isError && <>
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center gap-3"><h1 className="break-words text-2xl font-semibold">{displayName(item)}</h1>
          <Badge variant="secondary">{kindLabels[item.kind]}</Badge>
          <Badge variant="outline">{runtimeLabels[item.runtimeState]}</Badge>
          {item.scope && <Badge variant="outline">{scopeLabels[item.scope]}</Badge>}
          {item.version && <span className="font-mono text-sm text-muted-foreground">v{item.version}</span>}
        </div>
        {item.kind === "plugin" && item.runtimeState !== "missing" && <p className="text-sm text-muted-foreground">来源 · 实例已登记插件</p>}
        {item.description && <p className="text-sm text-muted-foreground">{item.description}</p>}
        <div className="flex flex-wrap gap-2">{item.actions.map(action => <ActionLink key={action.target} action={action} />)}</div>
      </header>
      {item.resource && <ResourceDetails resource={item.resource} />}
      {item.kind === "plugin" && <section className="grid gap-3">
        <h2 className="font-semibold">扩展贡献</h2>
        {item.contributions.length ? <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {item.contributions.map(contribution => <Contribution key={contribution.purpose + ":" + contribution.key} contribution={contribution} projectId={projectId} />)}
        </ul> : <p className="text-sm text-muted-foreground">当前范围暂无可查看的贡献。</p>}
      </section>}
    </>}
  </main>;
}
