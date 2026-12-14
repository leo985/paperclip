// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { OrganizationExtensions } from "./OrganizationExtensions";
import { organizationExtensionsApi } from "@/api/organization-extensions";
import { projectsApi } from "@/api/projects";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "previous-org", companies: [{ id: "org", issuePrefix: "DSP" }] }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: () => {} }),
}));
vi.mock("@/api/organization-extensions", () => ({
  organizationExtensionsApi: { list: vi.fn(), detail: vi.fn() },
}));
vi.mock("@/api/projects", () => ({ projectsApi: { list: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let cleanup: () => Promise<void>;
afterEach(async () => {
  await cleanup?.();
  vi.resetAllMocks();
});

async function render(url: string) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    cache.clear();
    container.remove();
  };
  await act(async () => root.render(
    <QueryClientProvider client={cache}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/:companyPrefix/extensions" element={<OrganizationExtensions />} />
          <Route path="/:companyPrefix/extensions/:kind/:id" element={<OrganizationExtensions />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  return container;
}

async function waitFor(assert: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert();
  });
}

it("loads the selected project and preserves scope and filters in the detail link", async () => {
  vi.mocked(projectsApi.list).mockResolvedValue([]);
  vi.mocked(organizationExtensionsApi.list).mockResolvedValue({
    items: [{ kind: "plugin", id: "example.report", name: "构建质量报告", runtimeState: "ready",
      contributionCount: 2, configuredCount: 1, states: ["configured", "needsAttention"] }],
    sources: { delivery: "ok" }, nextCursor: null, evaluatedAt: "2026-12-14T09:00:00Z",
  });
  const container = await render("/DSP/extensions?projectId=project-a&purpose=deliveryCheck");
  await waitFor(() => expect(container.textContent).toContain("1 项已绑定 · 2 项可见贡献"));
  expect(organizationExtensionsApi.list).toHaveBeenCalledWith("org", expect.objectContaining({
    projectId: "project-a", purpose: "deliveryCheck",
  }));
  expect(container.querySelector('a[href="/DSP/extensions/plugin/example.report?projectId=project-a&purpose=deliveryCheck"]'))
    .toBeTruthy();
});

it("uses the scoped template action and reports why an unmounted dashboard cannot open", async () => {
  vi.mocked(organizationExtensionsApi.detail).mockResolvedValue({
    sources: { delivery: "ok" },
    item: {
      kind: "plugin", id: "example.report", name: "构建质量报告", runtimeState: "ready", actions: [],
      contributionCount: 2, configuredCount: 0, states: ["needsAttention"],
      contributions: [
        { key: "widget", name: "CI 看板", purpose: "dashboardWidget", reason: "surfaceUnavailable", state: "needsAttention" },
        {
          key: "scan", name: "扫描检查", purpose: "deliveryCheck", state: "needsAttention",
          grant: { state: "revoked", source: "project" },
          bindings: [{ bindingId: "quality", templateScope: "organization", revision: 3, pinState: "matched", connectionState: "none" }],
          action: { target: "deliveryTemplate", projectId: "project-a", manage: true },
        },
      ],
    },
  });
  const container = await render("/DSP/extensions/plugin/example.report?projectId=project-a");
  await waitFor(() => expect(container.textContent).toContain("当前工作台未挂载此看板组件"));
  expect(container.textContent).toContain("已撤销 · 项目授权");
  expect(container.textContent).toContain("组织模板 v3");
  expect(container.querySelector('a[href="/DSP/delivery-chain?projectId=project-a"]')?.textContent).toBe("配置交付模板");
  expect(container.textContent).not.toContain("打开页面");
});

it("filters by resource type and shows a typed Harness action and partial source status", async () => {
  vi.mocked(projectsApi.list).mockResolvedValue([]);
  vi.mocked(organizationExtensionsApi.list).mockResolvedValue({
    items: [{ kind: "harness", id: "seat-a:qa", name: "质量验证 · QA", runtimeState: "registered",
      contributionCount: 0, configuredCount: 0, states: ["configured"], scope: "project" }],
    sources: { delivery: "ok", connection: "unavailable", harness: "ok" }, nextCursor: null,
    evaluatedAt: "2026-12-14T09:00:00Z",
  });
  vi.mocked(organizationExtensionsApi.detail).mockResolvedValue({
    sources: { delivery: "ok", harness: "ok" },
    item: {
      kind: "harness", id: "seat-a:qa", name: "质量验证 · QA", runtimeState: "registered",
      contributionCount: 0, configuredCount: 0, states: ["configured"], scope: "project",
      contributions: [], actions: [{ target: "seat", seatId: "seat-a" }],
      resource: { kind: "harness", domain: "qa", seatName: "QA", roles: ["functional-test"], selectedForRouting: true },
    },
  });
  const container = await render("/DSP/extensions?projectId=project-a&kind=harness");
  await waitFor(() => expect(container.textContent).toContain("暂时无法读取：Apps / MCP"));
  expect(organizationExtensionsApi.list).toHaveBeenCalledWith("org", expect.objectContaining({ kind: "harness" }));
  const row = [...container.querySelectorAll("a")].find(link => link.textContent === "质量验证 · QA");
  await act(async () => row?.click());
  await waitFor(() => expect(container.textContent).toContain("功能测试"));
  expect(container.querySelector('a[href="/DSP/seats?seat=seat-a&view=work"]')?.textContent).toBe("打开席位");
});
