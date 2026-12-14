// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { FailedRunDiagnosis } from "./FailedRunDiagnosis";

it("opens the chosen run, starts on explicit request, and shows platform-only conclusions", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry:false } } });
  const element = document.createElement("div");
  const root = createRoot(element);
  const url = "/companies/co/dsp7-seats/seat/runs/run-b/diagnosis";
  const get = vi.spyOn(api, "get").mockResolvedValue(null);
  const post = vi.spyOn(api, "post").mockResolvedValue({runId:"run-b",phase:"complete",collection:"offline",
    analysis:{facts:[{field:"platform.exitCode",value:"2"}],hypotheses:[],missing:["缺少进程记录"],nextSteps:["核对退出回执"]},note:"本次进程退出。",platform:{status:"failed",finishedAt:"2026-11-26T02:54:03Z",exitCode:2}});
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <FailedRunDiagnosis companyId="co" seatId="seat" runId="run-b"/>
    </QueryClientProvider>));
    await act(async () => { const details=element.querySelector("details")!; details.open=true; details.dispatchEvent(new Event("toggle")); });
    await vi.waitFor(() => expect(element.querySelector("button")).toBeTruthy());
    expect(get).toHaveBeenCalledWith(url);
    expect(post).not.toHaveBeenCalled();
    await act(async () => element.querySelector("button")!.click());
    await vi.waitFor(() => expect(element.textContent).toContain("原电脑离线"));
    expect(post).toHaveBeenCalledWith(url,{});
    expect(element.textContent).toContain("退出码 2");
    expect(element.textContent).toContain("platform.exitCode");
    expect(element.textContent).toContain("缺少进程记录");
    await act(async () => Array.from(element.querySelectorAll("button")).find(b => b.textContent === "用已有证据重新分析")!.click());
    expect(post).toHaveBeenLastCalledWith(url,{reuseEvidence:true});
  } finally { await act(async () => root.unmount()); client.clear(); vi.restoreAllMocks(); }
});
