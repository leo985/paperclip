// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { AnalysisTaskStatus } from "@paperclipai/shared";
import { analysisApi } from "@/api/analysis-executions";
import { useTaskCollaborationKind } from "@/lib/task-collaboration-kind";
import { authApi } from "@/api/auth";
import { getRecentTasksStorageKey, readRecentTasks } from "@/lib/recent-tasks";
import { UnifiedTaskDetailPage } from "./UnifiedTaskDetailPage";
vi.mock("@/lib/router", async () => await import("react-router-dom"));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));
const company = vi.hoisted(() => ({ selectedCompanyId: "company" }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => company }));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }),
}));
vi.mock("@/components/task-detail/TaskExecutionDetail", () => ({
  TaskExecutionDetail: () => (
    <div>
      统一详情内容<a href="#task-detail-overview">概况</a>
    </div>
  ),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  company.selectedCompanyId = "company";
  localStorage.clear();
});
function Collaboration() {
  return <p data-kind={useTaskCollaborationKind()}>完整原有对话、附件、属性与高级操作</p>;
}
async function mount(search = "", override = {}, analysis: AnalysisTaskStatus | null = null) {
  vi.spyOn(analysisApi, "statusForTask").mockResolvedValue({ analysis });
  vi.spyOn(authApi, "getSession").mockResolvedValue(null);
  vi.spyOn(issuesApi, "markRead").mockResolvedValue({
    id: "task",
    lastReadAt: new Date(),
  });
  vi.spyOn(issuesApi, "get").mockResolvedValue({
    id: "task",
    companyId: "company",
    identifier: "DSP-1",
    title: "任务标题",
    status: "blocked",
    updatedAt: new Date("2026-11-11T01:00:00Z"),
    ...override,
  } as Issue);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function Location() {
    const location = useLocation();
    return (
      <output>{location.pathname + location.search + location.hash}</output>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter
          initialEntries={[
            {
              pathname: "/issues/DSP-1",
              search: search.split("#")[0],
              hash: search.includes("#") ? "#" + search.split("#")[1] : "",
              state: {
                issueDetailBreadcrumb: {
                  label: "需求分析",
                  href: "/analysis-executions?projectId=p&page=2&snapshotId=s",
                },
              },
            },
          ]}
        >
          <Routes>
            <Route
              path="/issues/:issueId"
              element={
                <>
                  <Location />
                  <UnifiedTaskDetailPage
                    collaboration={<Collaboration />}
                  />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  cleanup = async () => {
    await act(async () => root.unmount());
    cache.clear();
    node.remove();
  };
  return node;
}
it("defaults to unified details, retains return context, and opens original capabilities on the same task", async () => {
  const node = await mount();
  expect(node.textContent).toContain("统一详情内容");
  expect(issuesApi.markRead).toHaveBeenCalledWith("task");
  expect(
    readRecentTasks(getRecentTasksStorageKey("company", null), "company")[0]
      ?.id,
  ).toBe("task");
  expect(node.textContent).not.toContain("完整原有对话");
  expect(
    node.querySelector(
      'a[href="/analysis-executions?projectId=p&page=2&snapshotId=s"]',
    ),
  ).not.toBeNull();
  const original = [...node.querySelectorAll("a")].find(
    (a) => a.textContent === "对话、文件与高级操作",
  )!;
  await act(async () => original.click());
  expect(node.textContent).toContain("完整原有对话、附件、属性与高级操作");
  expect(node.querySelector("output")?.textContent).toBe(
    "/issues/DSP-1?detailView=collaboration",
  );
  await act(async () =>
    [...node.querySelectorAll("a")]
      .find((a) => a.textContent === "任务详情")!
      .click(),
  );
  expect(node.textContent).toContain("统一详情内容");
});
it("preserves historical comment and file deep links", async () => {
  const node = await mount("?tab=activity#comment-123");
  expect(node.textContent).toContain("完整原有对话");
  expect(node.textContent).not.toContain("统一详情内容");
  expect(issuesApi.markRead).not.toHaveBeenCalled();
});
it("opens the same execution surface from the former collaboration URL for an Agent delivery task", async () => {
  const node = await mount("?detailView=collaboration", {
    description: '<!-- DELIVERY-WORKFLOW {"jira_key":"JIRA-1"} -->',
    assigneeAgentId: "seat",
  });
  expect(node.textContent).toContain("统一详情内容");
  expect(node.textContent).not.toContain("完整原有对话");
  expect(node.querySelector('[aria-label="任务详情视图"]')).toBeNull();
});
it("does not mistake a shared detail section anchor for a historic deep link", async () => {
  const node = await mount("#task-detail-overview");
  expect(node.textContent).toContain("统一详情内容");
  expect(node.textContent).not.toContain("完整原有对话");
});
it("does not show task controls for another selected organization", async () => {
  const node = await mount("", { companyId: "other-company" });
  expect(node.querySelector('[role="alert"]')?.textContent).toContain(
    "不属于所选组织",
  );
  expect(node.textContent).not.toContain("统一详情内容");
});

it.each([true, false])("shows the P3 recovery action for the current access level (manager=%s)", async (canManage) => {
  const status = { state: "interrupted", phase: "P3", error: "Process lost -- server may have restarted", canManage };
  const node = await mount("?detailView=collaboration", {}, status);
  await vi.waitFor(() => expect(node.querySelector('[data-kind="analysis"]')).not.toBeNull());
  const summary = node.querySelector('[aria-label="当前分析状态"]');
  expect(summary?.textContent).toContain("P3");
  expect(summary?.textContent).toContain("平台已失去对这次运行的跟踪");
  expect(summary?.querySelector("a")?.textContent).toBe(canManage ? "前往任务详情核验并恢复分析" : "查看中断详情，需组织管理员恢复");
  expect(summary?.querySelector("a")?.getAttribute("href")).toBe("/issues/DSP-1");
});

it("stops polling when a running analysis is published", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const node = await mount("?detailView=collaboration", {}, { state: "running", phase: "P3", error: null, canManage: false });
    vi.mocked(analysisApi.statusForTask).mockResolvedValue({ analysis: { state: "published", phase: "P4", error: null, canManage: false } });
    await act(async () => vi.advanceTimersByTimeAsync(5100));
    expect(node.textContent).toContain("已登记正式发布");
    expect(analysisApi.statusForTask).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(11000));
    expect(analysisApi.statusForTask).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
