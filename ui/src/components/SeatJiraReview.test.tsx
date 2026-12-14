// @vitest-environment jsdom
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vitest";
import type { DeliveryStageRecord } from "@paperclipai/shared";
import { SeatJiraReview } from "./SeatJiraReview";
const {review, options, access} = vi.hoisted(()=>({review:vi.fn(), access:{denied:false}, options:{completed:false,quality:["好","一般"],round:["1次"],people:[{account:"reviewer",label:"评审人"}]}}));
vi.mock("@/api/delivery-workflows",()=>({deliveryWorkflowApi:{review}}));
vi.mock("@tanstack/react-query",()=>({useQuery:({queryKey}:{queryKey:string[]})=>queryKey[0]==="jira-review-viewer"?{data:{user:{id:"admin-id",name:"admin"}}}:access.denied?{isError:true,error:{status:403}}:{data:options},useMutation:({mutationFn}:{mutationFn:(body:FormData)=>void})=>({mutate:mutationFn})}));
it("submits the decision from Paperclip without asking for a Jira link",()=>{
  const el=document.createElement("div"),root=createRoot(el);
  try {
    const stage={executionMode:"human",inputDigest:"a".repeat(64),taskId:"review",jiraKey:"P-2"} as DeliveryStageRecord;
    flushSync(()=>root.render(<SeatJiraReview companyId="company" flowId="flow" stage={stage} refresh={()=>{}}/>));
    const form=el.querySelector("form")!;
    expect(form.querySelector('input[type="url"]')).toBeNull();
    form.querySelector("select")!.value="reject";const note=form.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(note,"请补充回归用例");
    flushSync(()=>note.dispatchEvent(new Event("input",{bubbles:true})));
    expect(Array.from(form.querySelectorAll('select[name="quality"] option')).map(o => o.textContent)).toEqual(["请选择","好","一般"]);
    form.querySelector<HTMLSelectElement>('select[name="round"]')!.value="1次";
    const hours = form.querySelector<HTMLSelectElement>('select[name="hours"]')!;
    hours.value = "custom";
    flushSync(()=>hours.dispatchEvent(new Event("change",{bubbles:true})));
    form.querySelector<HTMLInputElement>('input[name="customHours"]')!.value="0.75";
    flushSync(()=>form.querySelector<HTMLInputElement>('input[name="reviewed"]')!.click());
    form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));
    expect(review).toHaveBeenCalledWith("company","flow",expect.objectContaining({decision:"reject",note:"请补充回归用例",jiraReview:expect.objectContaining({hours:0.75,round:"1次",reviewed:["reviewer"],attendees:undefined})}));
  } finally {flushSync(()=>root.unmount());}
});

it("hides Jira inputs for a completed review and lets the reviewer select an opinion",()=>{
  const el=document.createElement("div"),root=createRoot(el);
  options.completed=true;
  try {
    const stage={executionMode:"human",inputDigest:"b".repeat(64),taskId:"signed",jiraKey:"P-3"} as DeliveryStageRecord;
    flushSync(()=>root.render(<SeatJiraReview companyId="company" flowId="flow" stage={stage} refresh={()=>{}}/>));
    expect(el.querySelector('select[name="hours"]')).toBeNull();
    expect(el.querySelector('input[type="checkbox"]')).toBeNull();
    const preset=el.querySelectorAll("select")[1]!;
    preset.value="已核验交付材料，同意通过";
    flushSync(()=>preset.dispatchEvent(new Event("change",{bubbles:true})));
    expect(el.querySelector("textarea")!.value).toBe("已核验交付材料，同意通过");
  } finally {options.completed=false;flushSync(()=>root.unmount());}
});

it("shows account-switch instructions without an editable form for a different viewer",()=>{
  const el=document.createElement("div"),root=createRoot(el);
  access.denied=true;
  try {
    const stage={taskId:"review",reviewerUserId:"reviewer-id",executionMode:"human"} as DeliveryStageRecord;
    flushSync(()=>root.render(<SeatJiraReview companyId="company" flowId="flow" stage={stage} refresh={()=>{}}/>));
    expect(el.querySelector("form")).toBeNull();
    expect(el.textContent).toContain("当前登录账号为 admin");
    expect(el.textContent).toContain("个人菜单");
  } finally {access.denied=false;flushSync(()=>root.unmount());}
});
