// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, useLocation } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { App } from "./App";

const state = vi.hoisted(() => ({ mobile: true }));
vi.mock("./hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ loaded: true, enabled: true }) }));
vi.mock("./context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: state.mobile }) }));
vi.mock("./context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ issuePrefix: "DSP" }], selectedCompany: { issuePrefix: "DSP" } }) }));
vi.mock("./components/CloudAccessGate", () => ({ CloudAccessGate: () => <Outlet /> }));
vi.mock("./components/Layout", () => ({ Layout: () => <Outlet /> }));
vi.mock("./components/OnboardingWizardVariant", () => ({ OnboardingWizardVariant: () => null }));
vi.mock("./pages/MobileWorkbench", () => ({ MobileWorkbench: () => <p>mobile</p> }));
vi.mock("./pages/Workbench", () => ({ Workbench: () => <p>desktop</p> }));
vi.mock("./pages/IssueDetail", () => ({ IssueDetail: () => <p>issue</p> }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname}{search}</output>;
}

it.each([
  [true, "/", "/DSP/m", "mobile"],
  [true, "/DSP", "/DSP/m", "mobile"],
  [false, "/", "/DSP/dashboard", "desktop"],
  [false, "/DSP", "/DSP/dashboard", "desktop"],
  [false, "/m?tab=following", "/DSP/m?tab=following", "mobile"],
  [true, "/DSP/dashboard", "/DSP/dashboard", "desktop"],
  [true, "/DSP/issues/T-1?decisionId=q", "/DSP/issues/T-1?decisionId=q", "issue"],
  [false, "/DSP/issues/T-1?decisionId=q", "/DSP/issues/T-1?decisionId=q", "issue"],
] as const)("routes mobile=%s %s to %s", async (mobile, entry, target, page) => {
  state.mobile = mobile;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[entry]}><App /><Address /></MemoryRouter>));
    await vi.waitFor(() => expect(container.querySelector("p")?.textContent).toBe(page));
    expect(container.querySelector("output")?.textContent).toBe(target);
  } finally {
    await act(async () => root.unmount());
  }
});
