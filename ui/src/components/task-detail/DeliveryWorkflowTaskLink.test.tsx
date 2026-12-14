// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {afterEach,expect,it,vi} from "vitest";
import type { DeliveryWorkflowTaskContext } from "@paperclipai/shared";
import {DeliveryWorkflowTaskLink} from "./DeliveryWorkflowTaskLink";
const mocks=vi.hoisted(()=>({read:vi.fn(),retry:vi.fn()}));
vi.mock("@/api/delivery-workflows",()=>({deliveryWorkflowApi:{forTask:mocks.read,retry:mocks.retry}}));
vi.mock("@/lib/router",()=>({Link:({to,children}:any)=><a href={to}>{children}</a>}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
let cleanup=()=>{};afterEach(()=>cleanup());
async function mount(){const node=document.createElement('div');document.body.append(node);const root=createRoot(node),client=new QueryClient({defaultOptions:{queries:{retry:false}}});cleanup=()=>{root.unmount();client.clear();node.remove();};await act(async()=>{root.render(<QueryClientProvider client={client}><DeliveryWorkflowTaskLink companyId="company" taskId="task"/></QueryClientProvider>);});return node;}
it("links an assigned human action to the exact instance node",async()=>{
 mocks.read.mockResolvedValue({workflowId:'flow',demandNo:'ENTRY-1',stage:{taskId:'task',stage:'design',executionMode:'human',state:'review'},href:'/delivery?snapshotId=snapshot&taskId=task#delivery-node-task',actions:[{actionLabel:'提交人工交付'}]});
 const node=await mount();await vi.waitFor(()=>expect(node.textContent).toContain('提交人工交付'));
 expect(node.textContent).toContain('待人工办理');expect(node.querySelector('a')?.href).toContain('#delivery-node-task');
});
it("shows a read-only waiting node and surfaces lookup errors",async()=>{
 mocks.read.mockResolvedValue({workflowId:'flow',demandNo:'ENTRY-1',stage:{taskId:'task',stage:'coding',state:'pending'},href:'/delivery#delivery-node-task',actions:[]});
 const node=await mount();await vi.waitFor(()=>expect(node.textContent).toContain('等待前置条件'));expect(node.querySelector('a')?.textContent).toBe('查看交付链节点与前置');
});

it("enables recovery in the current task when the platform receives the stop proof", async () => {
  const context: DeliveryWorkflowTaskContext = {
    workflowId: "flow", demandNo: "SXSK-01934", state: "active", canRecover: true, actions: [],
    stage: {
      stage: "design", state: "interrupted", jiraKey: "ATSES-521584", taskId: "task", runId: "previous",
      seatId: "seat", ownerUserId: "owner", dispatchId: "dispatch", inputDigest: "digest", capabilityId: null,
      registryRevision: null, receipt: null, receiptDigest: null, review: null, message: null,
      resumeCount: 2, recoveryStatus: "awaiting_stop",
    },
    href: "/delivery",
  };
  mocks.read.mockResolvedValue(context);
  mocks.retry.mockResolvedValue({ received: true });
  const cache = new QueryClient();
  const element = document.createElement("div");
  const root = createRoot(element);
  const settle = async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  };
  try {
    await act(async () => root.render(
      <QueryClientProvider client={cache}>
        <DeliveryWorkflowTaskLink companyId="company" taskId="task" />
      </QueryClientProvider>,
    ));
    await settle();
    expect(element.querySelector("button")?.disabled).toBe(true);
    expect(element.textContent).toContain("等待原席位自动上报");
    expect(element.textContent).toContain("已恢复 2/10");

    const ready: DeliveryWorkflowTaskContext = { ...context, stage: { ...context.stage, recoveryStatus: "ready" } };
    mocks.read.mockResolvedValue(ready);
    await act(async () => { cache.setQueryData(["delivery-workflow-task", "company", "task"], ready); });
    await settle();
    const button = element.querySelector("button")!;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("恢复执行");
    await act(async () => button.click());
    await settle();
    expect(mocks.retry).toHaveBeenCalledOnce();
    expect(mocks.retry).toHaveBeenCalledWith("company", "flow", "task");
  } finally {
    await act(async () => root.unmount());
    cache.clear();
  }
});

it("shows reconciliation in place for a blocked queued delivery", async () => {
  mocks.read.mockResolvedValue({
    workflowId: "flow", demandNo: "SXSK-01934", state: "active", canRecover: true, actions: [],
    stage: {
      taskId: "task", stage: "design", state: "queued", recoveryStatus: "reconciliation_required",
      recoveryReconciliationRunId: "previous", message: "旧运行结果待核验。平台已暂停派发。", resumeCount: 3,
    },
    href: "/delivery",
  });
  const node = await mount();
  await vi.waitFor(() => expect(node.textContent).toContain("旧运行结果待核验"));
  expect(node.querySelector("textarea")).toBeTruthy();
  expect(node.querySelector("button")?.disabled).toBe(true);
  expect(node.textContent).toContain("已恢复 3/10");
});
