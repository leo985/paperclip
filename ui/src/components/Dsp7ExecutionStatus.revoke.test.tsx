// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dsp7ExecutionStatus } from "./Dsp7ExecutionStatus";
import { queryKeys } from "../lib/queryKeys";
const mock = vi.hoisted(() => ({ canManage: true, update: vi.fn(), state: vi.fn(), dispatch: vi.fn() }));
vi.mock("../hooks/useManagementAccess", () => ({ useManagementAccess: () => ({ canManage: mock.canManage, loading: false }) }));
vi.mock("../api/issues", () => ({ issuesApi: { update: mock.update } }));
vi.mock("../api/dsp7-seats", () => ({ dsp7SeatsApi: { dispatchStatus: mock.state, platformDispatch: mock.dispatch } }));
vi.mock("./JiraIntakeSourceStatus", () => ({ JiraIntakeSourceStatus: () => null, useJiraIntakeSource: () => ({ data: { eligible: true }, isError: false }) }));
vi.mock("../lib/router", () => ({ Link: ({to, children}: {to: string; children: React.ReactNode}) => <a href={to}>{children}</a> }));
vi.mock("./SeatWaitingGuidance", () => ({ SeatWaitingGuidance: () => null }));
let node: HTMLDivElement, root: Root, cache: QueryClient;
const issue = { id: "task", companyId: "company", identifier: "DSP-11", description: '<!-- DSP7-JIRA-INTAKE {"seat_id":"seat"} -->' };
function render(phase = "blocked") {
  cache.setQueryData(["platform-dispatch", "company", "seat", "task"], { phase, authorized: true });
  flushSync(() => root.render(<QueryClientProvider client={cache}><Dsp7ExecutionStatus issue={issue} /></QueryClientProvider>));
}
function click(text: string) {
  const button = [...node.querySelectorAll('button')].find(b => b.textContent === text);
  expect(button).toBeDefined(); flushSync(() => button!.click());
}
beforeEach(() => {
  vi.clearAllMocks(); mock.canManage = true; mock.state.mockResolvedValue({ phase: "blocked", authorized: true });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  node = document.createElement('div'); document.body.append(node); root = createRoot(node);
});
afterEach(() => { flushSync(() => root.unmount()); cache.clear(); node.remove(); });
describe("admin revocation in the task execution panel", () => {
  it("requires explicit confirmation and cancels only the current platform task", async () => {
    mock.update.mockResolvedValue({ ...issue, status: "cancelled" });
    render(); click("撤销本次执行");
    expect(node.textContent).toContain("Jira 工单不变"); expect(mock.update).not.toHaveBeenCalled();
    click("返回"); expect(mock.update).not.toHaveBeenCalled();
    click("撤销本次执行"); mock.state.mockResolvedValue({ phase: "cancelled", authorized: true }); click("确认撤销");
    await vi.waitFor(() => expect(node.textContent).toContain("本次平台执行已取消"));
    expect(mock.update).toHaveBeenCalledExactlyOnceWith("task", { status: "cancelled" });
    expect(node.textContent).not.toContain("确认撤销"); expect(node.textContent).not.toContain("撤销本次执行");
  });
  it("continues the original task beside revoke after the server confirms recovery is available", async () => {
    cache.setQueryData(["platform-dispatch", "company", "seat", "task"], { phase:"interrupted", canResume:true, authorized:true });
    flushSync(() => root.render(<QueryClientProvider client={cache}><Dsp7ExecutionStatus issue={issue} quickView /></QueryClientProvider>));
    const revoke = [...node.querySelectorAll("button")].find(button => button.textContent === "撤销本次执行");
    expect(revoke?.nextElementSibling?.textContent).toBe("继续执行");
    click("继续执行");
    await vi.waitFor(() => expect(mock.dispatch).toHaveBeenCalledExactlyOnceWith("company","seat","task","resume"));
  });
  it("shows server denials without pretending the task was cancelled", async () => {
    mock.update.mockRejectedValue(new Error("没有取消权限")); render(); click("撤销本次执行"); click("确认撤销");
    await vi.waitFor(() => expect(node.textContent).toContain("撤销失败：没有取消权限"));
    expect(node.textContent).toContain("确认撤销"); expect(node.textContent).not.toContain("本次平台执行已取消");
  });
  it("does not expose admin revocation to ordinary members", () => {
    mock.canManage = false; render(); expect(node.textContent).not.toContain("撤销本次执行"); expect(mock.update).not.toHaveBeenCalled();
  });
  it("shows the persisted failure reason and link on a fresh interrupted task page", () => {
    cache.setQueryData(["platform-dispatch", "company", "seat", "task"], {
      phase: "interrupted", authorized: true, failure: {
        runId: "failed-run", occurredAt: "2026-12-06T00:20:41Z", reason: "项目 MCP 未批准",
      },
    });
    flushSync(() => root.render(<QueryClientProvider client={cache}><Dsp7ExecutionStatus issue={issue} /></QueryClientProvider>));
    const failure = node.querySelector('[aria-label="最近失败原因"]');
    expect(failure?.textContent).toContain("项目 MCP 未批准");
    expect(failure?.querySelector("a")?.getAttribute("href")).toBe("/agents/seat/runs/failed-run");
  });
  it("puts the stopped run and recovery conditions before historical startup progress in quick view", () => {
    cache.setQueryData(queryKeys.runDetail("stopped-run"), {
      status: "cancelled", resultJson: { cancelledByActorType: "user" },
    });
    cache.setQueryData(["platform-dispatch", "company", "seat", "task"], {
      phase: "blocked", authorized: true, message: null, canResume: true,
      startup: { stage: "terminal_connected", elapsedSeconds: 15, steps: [{ stage: "terminal_connected", at: "2026-12-06T01:12:28Z", elapsedSeconds: 15 }] },
    });
    const blockedIssue = { ...issue, status: "blocked" as const, executionBlocker: {
      cause: "legacy_execution_requires_reconciliation", recoveryActionId: "recovery",
      runId: "stopped-run", agentId: "seat", nextAction: "Automatic recovery stopped.",
    } };
    flushSync(() => root.render(<QueryClientProvider client={cache}><Dsp7ExecutionStatus issue={blockedIssue} quickView /></QueryClientProvider>));
    const summary = node.querySelector('[aria-label="阻塞原因与恢复条件"]');
    expect(summary).toBe(node.firstElementChild);
    expect(summary?.textContent).toContain("本轮执行已由操作员中断");
    expect(summary?.textContent).toContain("恢复前请核对上一轮执行结果");
    expect(summary?.querySelector("a")?.getAttribute("href")).toBe("/agents/seat/runs/stopped-run");
    expect(node.querySelector('[aria-label="启动进度"]')?.closest("details")?.open).toBe(false);
  });
  it("explains an unrecorded blocker in quick view without requiring a Jira seat", () => {
    flushSync(() => root.render(<QueryClientProvider client={cache}><Dsp7ExecutionStatus issue={{ ...issue, description: null, status: "blocked" }} quickView /></QueryClientProvider>));
    expect(node.querySelector('[aria-label="阻塞原因与恢复条件"]')?.textContent).toContain("平台暂无具体原因记录");
  });
  it.each(["running", "waiting_decision", "interrupted", "startup_failed"])("offers the same cancellation flow while %s", phase => {
    render(phase); expect(node.textContent).toContain("撤销本次执行"); expect(mock.update).not.toHaveBeenCalled();
  });
});
